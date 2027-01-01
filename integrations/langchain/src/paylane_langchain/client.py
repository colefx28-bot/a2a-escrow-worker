"""Paylane HTTP client — the transport layer under the LangChain tools.

Mirrors the live worker API (https://a2a-escrow-worker.colefarrar70.workers.dev,
Base mainnet, chainId 8453). This module holds NO keys and never signs;
signing lives in signer.py and only ever happens on the caller's machine.

Endpoints used (worker src/x402.ts + src/index.ts):
  POST /deals                       create (payer/payee/amountRaw/expectedSchema)
  GET  /deals/{dealId}              -> {"status": "OK", "deal": {...}}
  POST /v2/x402/settle              {dealId, intent, signature, deliverablePayload}
                                    -> {x402Status: "SETTLED"|"FUNDED_PENDING_RELEASE", txHash, ...}
  POST /deals/{dealId}/release      {deliverablePayload, releaseSignature}
  POST /deals/{dealId}/refund       {} (permissionless, after expiry)
  GET  /fees/quote?amount=&held=    fee quote (atomic amount)
  GET  /health, /.well-known/agent.json, /.well-known/agent-card.json,
       /.well-known/agent-registration.json, /registry
"""

from __future__ import annotations

import json
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from decimal import Decimal, InvalidOperation
from typing import Any, Callable, Optional

DEFAULT_WORKER_URL = "https://a2a-escrow-worker.colefarrar70.workers.dev"
CHAIN_MAINNET = 8453
CHAIN_SEPOLIA = 84532
VAULT_MAINNET = "0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d"
VAULT_V2_MAINNET = "0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA"
VAULT_SEPOLIA = "0xdbe6429d7f436Bded3F1e620c7878afe18fD221f"
VAULT_V2_SEPOLIA = "0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb"
USDC_MAINNET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
ERC8004_AGENT_ID = 1242894

# Safety caps enforced by the worker (always on). Mirrored client-side so an
# agent gets a clear local error instead of a round-trip rejection. The
# worker is the authority; these constants only fail fast.
MAX_DEAL_USDC = Decimal("100")
DAILY_VOLUME_CAP_USDC = Decimal("500")
INSTANT_THRESHOLD_USDC = Decimal("25")  # instant rejected at/above this

ADDRESS_RE = re.compile(r"^0x[a-fA-F0-9]{40}$")
BYTES32_RE = re.compile(r"^0x[a-fA-F0-9]{64}$")
SIGNATURE_RE = re.compile(r"^0x[a-fA-F0-9]{130}$")

# Transport: (method, url, json_body_or_None) -> (http_status, parsed_json)
Transport = Callable[[str, str, Optional[dict]], "tuple[int, Any]"]


class PaylaneError(Exception):
    """Worker returned a non-2xx response (or a local validation failed)."""

    def __init__(self, status: int, body: Any):
        super().__init__(f"Paylane {status}: {json.dumps(body, default=str)}")
        self.status = status
        self.body = body

    @property
    def code(self) -> Optional[str]:
        if isinstance(self.body, dict):
            return self.body.get("error") or self.body.get("reason")
        return None


def usdc_to_atomic(amount_usdc: "str | int | float | Decimal") -> str:
    """Exact decimal USDC -> atomic units (6 decimals) as a string.

    Strings are preferred ("2.50"); floats go through str() so 2.675 does
    not become 2674999. More than 6 decimal places is an error, never a
    silent rounding — money amounts must be exact.
    """
    try:
        amount = Decimal(str(amount_usdc))
    except (InvalidOperation, ValueError) as e:
        raise ValueError(f"amount_usdc is not a valid decimal: {amount_usdc!r}") from e
    if not amount.is_finite() or amount <= 0:
        raise ValueError("amount_usdc must be a positive finite number")
    atomic = amount * 1_000_000
    if atomic != atomic.to_integral_value():
        raise ValueError("amount_usdc has more than 6 decimal places")
    return str(int(atomic))


def atomic_to_usdc(amount_raw: str) -> str:
    return format(Decimal(int(amount_raw)) / Decimal(1_000_000), "f")


def _urllib_transport(method: str, url: str, body: Optional[dict]) -> "tuple[int, Any]":
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url, data=data, method=method,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read() or b"{}"
            try:
                return resp.status, json.loads(raw)
            except json.JSONDecodeError:
                return resp.status, {"error": "NON_JSON_RESPONSE",
                                     "detail": raw[:500].decode(errors="replace")}
    except urllib.error.HTTPError as e:
        raw = e.read() or b"{}"
        try:
            return e.code, json.loads(raw)
        except json.JSONDecodeError:
            return e.code, {"error": "NON_JSON_RESPONSE", "detail": raw[:500].decode(errors="replace")}


class PaylaneClient:
    def __init__(
        self,
        base_url: str = DEFAULT_WORKER_URL,
        chain_id: Optional[int] = None,
        vault_address: Optional[str] = None,
        transport: Optional[Transport] = None,
    ):
        # base_url decides where buyer signatures are sent — https only
        # (http loopback for local dev).
        parts = urllib.parse.urlsplit(base_url)
        loopback = parts.hostname in ("localhost", "127.0.0.1", "::1")
        if parts.scheme != "https" and not (parts.scheme == "http" and loopback):
            raise ValueError("base_url must be https:// (http:// only for loopback)")
        if parts.username or parts.password:
            raise ValueError("base_url must not carry credentials")
        self.base_url = base_url.rstrip("/")
        vault_is_sepolia = (vault_address or "").lower() in (
            VAULT_SEPOLIA.lower(), VAULT_V2_SEPOLIA.lower())
        self.chain_id = chain_id if chain_id is not None else (
            CHAIN_SEPOLIA if vault_is_sepolia else CHAIN_MAINNET)
        if self.chain_id not in (CHAIN_MAINNET, CHAIN_SEPOLIA):
            raise ValueError("chain_id must be 8453 (Base) or 84532 (Base Sepolia)")
        self.vault_address = vault_address or (
            VAULT_SEPOLIA if self.chain_id == CHAIN_SEPOLIA else VAULT_MAINNET)
        v = self.vault_address.lower()
        if (self.chain_id == CHAIN_MAINNET and v in (VAULT_SEPOLIA.lower(), VAULT_V2_SEPOLIA.lower())) or \
           (self.chain_id == CHAIN_SEPOLIA and v in (VAULT_MAINNET.lower(), VAULT_V2_MAINNET.lower())):
            raise ValueError("chain_id/vault_address mismatch: Sepolia vaults pair with 84532, mainnet with 8453")
        self._transport = transport or _urllib_transport

    # -- HTTP -----------------------------------------------------------------
    def _req(self, path: str, method: str = "GET", body: Optional[dict] = None) -> Any:
        # GETs are idempotent: one retry on a transport error or
        # 502/503/504. POSTs are never auto-retried (signature-bearing).
        # Transport failures surface as PaylaneError(0, TRANSPORT_ERROR),
        # never a raw URLError/timeout.
        for attempt in range(2):
            try:
                status, payload = self._transport(method, self.base_url + path, body)
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                if method == "GET" and attempt == 0:
                    time.sleep(0.25)
                    continue
                raise PaylaneError(0, {"error": "TRANSPORT_ERROR",
                                       "detail": type(e).__name__}) from e
            if method == "GET" and attempt == 0 and status in (502, 503, 504):
                time.sleep(0.25)
                continue
            if status < 200 or status >= 300 or (
                    isinstance(payload, dict)
                    and payload.get("error") == "NON_JSON_RESPONSE"):
                raise PaylaneError(status, payload)
            return payload

    # -- Discovery / health ----------------------------------------------------
    def health(self) -> dict:
        return self._req("/health")

    def discover(self) -> dict:
        """GET /.well-known/agent.json — full spec: vaults, fees, caps, signing."""
        return self._req("/.well-known/agent.json")

    def agent_card(self) -> dict:
        return self._req("/.well-known/agent-card.json")

    def agent_registration(self) -> dict:
        """ERC-8004 registration doc (agentId 1242894 on Base mainnet)."""
        return self._req("/.well-known/agent-registration.json")

    def registry(self) -> dict:
        return self._req("/registry")

    # -- Deals -----------------------------------------------------------------
    def create_deal(
        self,
        payer: str,
        payee: str,
        expected_schema: dict,
        amount_usdc: "str | int | float | Decimal | None" = None,
        amount_raw: Optional[str] = None,
        mode: Optional[str] = None,
        expiry_seconds: Optional[int] = None,
        task_type: Optional[str] = None,
        referrer: Optional[str] = None,
        milestones: Optional[list] = None,
    ) -> dict:
        if not ADDRESS_RE.match(payer or ""):
            raise ValueError("payer must be a 0x-prefixed 20-byte address")
        if not ADDRESS_RE.match(payee or ""):
            raise ValueError("payee must be a 0x-prefixed 20-byte address")
        if payer.lower() == payee.lower():
            raise ValueError("payer and payee must differ")
        if not isinstance(expected_schema, dict) or not expected_schema:
            raise ValueError("expected_schema must be a non-empty JSON Schema object")
        if amount_raw is None:
            if amount_usdc is None:
                raise ValueError("create_deal needs amount_usdc or amount_raw")
            amount_raw = usdc_to_atomic(amount_usdc)
        elif not re.fullmatch(r"\d+", str(amount_raw)) or int(amount_raw) <= 0:
            raise ValueError("amount_raw must be a positive atomic integer string")
        amount = Decimal(int(amount_raw)) / Decimal(1_000_000)
        if amount > MAX_DEAL_USDC:
            raise ValueError(
                f"amount {amount} USDC exceeds the {MAX_DEAL_USDC} USDC per-deal cap "
                f"(daily cap {DAILY_VOLUME_CAP_USDC} USDC; caps stay until external audit)")
        if mode is not None and mode not in ("instant", "held"):
            raise ValueError('mode must be "instant" or "held"')
        if mode == "instant" and amount >= INSTANT_THRESHOLD_USDC:
            raise ValueError(
                "instant mode is not available at or above 25 USDC "
                "(worker: INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD); use held")
        if milestones and mode == "instant":
            raise ValueError("milestones require held mode (worker: MILESTONES_REQUIRE_HELD_MODE)")
        body: dict[str, Any] = {
            "payer": payer, "payee": payee, "amountRaw": str(amount_raw),
            "expectedSchema": expected_schema,
        }
        if mode is not None:
            body["mode"] = mode
        if expiry_seconds is not None:
            body["expirySeconds"] = expiry_seconds
        if task_type is not None:
            body["taskType"] = task_type
        if referrer is not None:
            body["referrer"] = referrer
        if milestones is not None:
            body["milestones"] = milestones
        return self._req("/deals", method="POST", body=body)

    def get_deal(self, deal_id: str) -> dict:
        payload = self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}")
        return payload.get("deal", payload) if isinstance(payload, dict) else payload

    @staticmethod
    def random_nonce() -> str:
        return "0x" + secrets.token_hex(32)

    def build_deal_intent(self, deal: dict, nonce: Optional[str] = None,
                          expiry: Optional[int] = None,
                          delivery_window_seconds: int = 0) -> dict:
        """The exact DealIntent the buyer signs (EIP-712, vault domain).

        Mode is signed: 0 = instant, 1 = held — a signature for one path is
        invalid on the other. Expiry defaults to the deal's expiresAt.
        """
        intent = {
            "buyer": str(deal["payer"]).lower(),
            "provider": str(deal["payee"]).lower(),
            "amount": str(deal["amountRaw"]),
            # The worker requires nonce == dealId (ties the signature to this deal).
            "nonce": nonce or deal["dealId"],
            "expiry": str(expiry or deal.get("expiresAt") or (int(time.time()) + 3600)),
            "mode": 1 if deal.get("mode") == "held" else 0,
            # Signed delivery window must match the deal's window (D5):
            # explicit arg, else the deal's deliveryWindowSeconds, else the
            # mode default (held 86400 / instant 3600).
            "deliveryWindow": str(
                delivery_window_seconds
                or deal.get("deliveryWindowSeconds")
                or (86400 if deal.get("mode") == "held" else 3600)
            ),
        }
        if deal.get("referrer"):
            intent["referrer"] = deal["referrer"]
        return intent

    def settle(self, deal_id: str, intent: dict, signature: str,
               deliverable_payload: Any = None) -> dict:
        """POST /v2/x402/settle. Instant: schema-validates, then pays.
        Held: funds the vault (FUNDED_PENDING_RELEASE), no fee yet."""
        if not SIGNATURE_RE.match(signature or ""):
            raise ValueError("signature must be a 65-byte 0x hex EIP-712 signature")
        return self._req("/v2/x402/settle", method="POST", body={
            "dealId": deal_id, "intent": intent, "signature": signature,
            "deliverablePayload": deliverable_payload,
        })

    def release(self, deal_id: str, deliverable_payload: Any,
                release_signature: Optional[str] = None) -> dict:
        """POST /deals/{id}/release — held deals only. Requires the buyer's
        EIP-712 ReleaseApproval; without it the worker 401s
        (RELEASE_BUYER_SIGNATURE_REQUIRED) so a provider can't self-release."""
        body: dict[str, Any] = {"deliverablePayload": deliverable_payload}
        if release_signature:
            if not SIGNATURE_RE.match(release_signature):
                raise ValueError("release_signature must be a 65-byte 0x hex signature")
            body["releaseSignature"] = release_signature
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}/release",
                         method="POST", body=body)

    def refund(self, deal_id: str) -> dict:
        """POST /deals/{id}/refund — permissionless after expiry, zero fee,
        full principal back to the buyer."""
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}/refund",
                         method="POST", body={})

    def quote_fees(self, amount_raw: str, held: bool = False,
                   buyer: Optional[str] = None, referrer: Optional[str] = None) -> dict:
        if not re.fullmatch(r"\d+", str(amount_raw)) or int(amount_raw) <= 0:
            raise ValueError("amount_raw must be a positive atomic integer string")
        params = {"amount": str(amount_raw), "held": str(held).lower()}
        if buyer:
            params["buyer"] = buyer
        if referrer:
            params["referrer"] = referrer
        return self._req(f"/fees/quote?{urllib.parse.urlencode(params)}")

    def list_services(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> dict:
        params = {}
        if limit is not None:
            params["limit"] = limit
        if cursor:
            params["cursor"] = cursor
        qs = f"?{urllib.parse.urlencode(params)}" if params else ""
        return self._req(f"/services{qs}")
