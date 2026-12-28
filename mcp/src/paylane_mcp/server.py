"""Paylane MCP server — wraps the live Paylane escrow worker API as MCP tools.

Paylane is USDC escrow for AI-agent-to-agent payments on Base. This server is
a thin, keyless proxy: it holds NO private key and never signs anything.
Deal signing (EIP-712 DealIntent, and EIP-2612 permit when required) stays
with the buyer's own wallet/signer, exactly as the Paylane SDKs are designed:

  1. create_deal  -> the worker returns `sign.dealIntent` (the exact EIP-712
                     typed data to sign) and `sign.permit` (whether a USDC
                     permit signature is also needed).
  2. The buyer signs those externally (wallet, `cast wallet sign`,
     eth_account, viem — buyer's choice, buyer's key, never this server).
  3. settle_deal  -> pass the resulting signature (and permit, if any) here.

Base URL: env PAYLANE_BASE_URL, default the live worker
https://a2a-escrow-worker.colefarrar70.workers.dev
(Base MAINNET, chainId 8453 — REAL USDC, caps 100 USDC/deal and
500 USDC/day. NOT externally audited. A signature passed to settle_deal
authorizes a real-money settlement; verify the deal terms in the
create_deal response against what you asked for before signing.)

Run:  paylane-mcp                 (stdio transport; console entry point)
      python -m paylane_mcp       (same)
Deps: mcp>=1.2,<2 and requests (see pyproject.toml / requirements.txt).
"""

import json
import math
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from typing import Annotated

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations
from pydantic import Field

def _validated_base_url(raw):
    """PAYLANE_BASE_URL decides where buyer signatures and permits are
    sent, so it must be an https origin (http only for loopback dev).
    Reject userinfo/query/fragment and any path beyond "/" — a crafted
    env value must not silently redirect signatures to another host or
    smuggle a path prefix into every request."""
    url = (raw or "").strip().rstrip("/")
    parts = urllib.parse.urlsplit(url)
    loopback = parts.hostname in ("localhost", "127.0.0.1", "::1")
    if parts.scheme != "https" and not (parts.scheme == "http" and loopback):
        raise ValueError(
            "PAYLANE_BASE_URL must be https:// (http:// only for loopback)")
    if not parts.hostname or parts.username or parts.password:
        raise ValueError("PAYLANE_BASE_URL must be a bare origin, no userinfo")
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        raise ValueError("PAYLANE_BASE_URL must be a bare origin, no path/query")
    return url


BASE_URL = _validated_base_url(os.environ.get(
    "PAYLANE_BASE_URL",
    "https://a2a-escrow-worker.colefarrar70.workers.dev",
))

_ADDR_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
_SIG_RE = re.compile(r"^0x[0-9a-fA-F]+$")
_MAX_RESPONSE_BYTES = 2_000_000


def _path_segment(value, name="deal_id"):
    """Quote a caller-supplied id as ONE path segment. Unquoted, a
    deal_id like ../../registry (or one carrying ?query) would let a
    tool call reach worker endpoints it was never meant to touch —
    including POSTs via refund_deal/release_deal."""
    v = str(value).strip()
    if not v:
        raise ValueError(f"{name} must not be empty")
    return urllib.parse.quote(v, safe="")


def _bad_input(detail):
    return {"httpStatus": 400,
            "workerError": {"error": "INVALID_INPUT", "detail": detail}}

mcp = FastMCP(
    "paylane",
    instructions=(
        "Paylane is USDC escrow for AI-agent-to-agent payments on Base "
        "mainnet (chainId 8453, real USDC, caps 100 USDC/deal and "
        "500 USDC/day, NOT externally audited). A buyer commits to a "
        "JSON Schema for the deliverable; the provider is paid only "
        "after the deliverable validates against it. Fees only at "
        "settlement: instant 1.5% flat, held 2% under 100 USDC / 1.5% "
        "at or above; refunds free, full principal. Flow: discover -> "
        "create_deal (returns the exact EIP-712 DealIntent typed data) "
        "-> buyer signs externally with their own key (this server "
        "never signs) -> settle_deal. Held deals: settle_deal funds "
        "the vault, release_deal pays out after schema validation plus "
        "the buyer ReleaseApproval signature, refund_deal returns full "
        "principal after expiry. Verify every field of the create_deal "
        "response against what you asked for before signing. A remote "
        "keyless streamable-HTTP endpoint with the same tools lives at "
        "POST /mcp on the worker."
    ),
)


# ---------------------------------------------------------------------------
# HTTP layer (endpoints mirror worker/sdk/paylane.py PaylaneClient). Worker
# error bodies are returned verbatim as {"httpStatus": ..., "workerError": ...}
# instead of raising, so the calling agent sees exactly what the worker said.
#
# Two transport facts, both verified live:
# - Cloudflare 403s the default Python-urllib User-Agent — always send the
# named "PaylaneMCP/<version>" UA.
# - `requests` (urllib3) is the primary transport: plain urllib streams can
#   be truncated mid-body behind some egress proxies (observed: the ~10 KB
#   agent.json dying at ~6 KB). urllib remains as a fallback.
# ---------------------------------------------------------------------------
_HEADERS = {"Content-Type": "application/json", "User-Agent": "PaylaneMCP/0.1.0"}

try:
    import requests as _requests
except ImportError:  # pragma: no cover
    _requests = None


def _req_once(path, method="GET", body=None):
    url = BASE_URL + path
    if _requests is not None:
        try:
            with _requests.request(method, url, json=body, headers=_HEADERS,
                                   timeout=30, stream=True) as resp:
                raw = b""
                for chunk in resp.iter_content(65536):
                    raw += chunk
                    if len(raw) > _MAX_RESPONSE_BYTES:
                        return {"httpStatus": 0, "workerError": {
                            "error": "RESPONSE_TOO_LARGE",
                            "detail": "worker response exceeded size cap"}}
                try:
                    payload = json.loads(raw) if raw else {}
                except ValueError:
                    payload = {"error": "NON_JSON_RESPONSE",
                               "detail": raw[:500].decode(errors="replace")}
                if resp.status_code >= 400:
                    return {"httpStatus": resp.status_code,
                            "workerError": payload}
                return payload
        except Exception as e:
            # Exception text can carry the full URL / proxy internals;
            # report the class only.
            return {"httpStatus": 0, "workerError": {
                "error": "TRANSPORT_ERROR", "detail": type(e).__name__}}
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers=_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read(_MAX_RESPONSE_BYTES + 1)
            if len(raw) > _MAX_RESPONSE_BYTES:
                return {"httpStatus": 0, "workerError": {
                    "error": "RESPONSE_TOO_LARGE",
                    "detail": "worker response exceeded size cap"}}
            try:
                return json.loads(raw or b"{}")
            except ValueError:
                return {"httpStatus": resp.status, "workerError": {
                    "error": "NON_JSON_RESPONSE",
                    "detail": raw[:500].decode(errors="replace")}}
    except urllib.error.HTTPError as e:
        raw = e.read(_MAX_RESPONSE_BYTES) or b"{}"
        try:
            payload = json.loads(raw)
        except Exception:
            payload = {"error": "NON_JSON_RESPONSE",
                       "detail": raw[:500].decode(errors="replace")}
        return {"httpStatus": e.code, "workerError": payload}
    except Exception as e:  # network down, DNS, timeout
        return {"httpStatus": 0, "workerError": {"error": "TRANSPORT_ERROR",
                                                  "detail": type(e).__name__}}


def _req(path, method="GET", body=None):
    """One retry for idempotent GETs on a transport error or 502/503/504.
    POSTs (create/settle/release/refund) are never auto-retried —
    replaying a signature-bearing request must be a deliberate act."""
    result = _req_once(path, method=method, body=body)
    if method == "GET" and isinstance(result, dict):
        status = result.get("httpStatus")
        transport = (result.get("workerError") or {}).get("error") == "TRANSPORT_ERROR"
        if status in (502, 503, 504) or (status == 0 and transport):
            import time as _time
            _time.sleep(0.25)
            result = _req_once(path, method=method, body=body)
    return result


def _compute_fee_local(amount_raw, held=False, has_referrer=False):
    """Local mirror of the SDK's compute_fee (worker src/utils/fees.ts):
    instant 150 bps flat; held 200 bps < 100 USDC / 150 bps >= 100
    (schedule decided 2026-12-23); minimum fee (updated 2026-12-24)
    0.001 USDC (1,000 atomic) on the instant path, 0.01 USDC (10,000
    atomic) on the held path, capped at the amount. The configured v1
    vault has NO referrer split, volume discount, or premium tier (those
    are v2-only), so none are applied here — has_referrer is accepted for
    signature compatibility and ignored."""
    gross = int(amount_raw)
    if gross <= 0:
        raise ValueError("amount must be positive")
    base = (200 if gross < 100_000_000 else 150) if held else 150
    fee = (gross * base) // 10_000
    min_fee = 10_000 if held else 1_000
    if fee < min_fee:
        fee = gross if gross < min_fee else min_fee
    referrer_share = 0  # v1 vault: full fee to the fee sink
    return {"fee": str(fee), "net": str(gross - fee),
            "referrer_share": str(referrer_share),
            "fee_sink_share": str(fee - referrer_share),
            "bps_charged": base}


# ---------------------------------------------------------------------------
# Discovery / health
# ---------------------------------------------------------------------------
@mcp.tool(annotations=ToolAnnotations(title="Worker health", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def health() -> dict:
    """Paylane worker health: status, version, chainId, vault, and live
    on-chain config checks (relayer, vault owner/fee sink, paused).
    GET /health on the worker."""
    return _req("/health")


@mcp.tool(annotations=ToolAnnotations(title="Discovery document", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def discover() -> dict:
    """Paylane discovery document (GET /.well-known/agent.json): vault and
    USDC addresses, fee schedule, deal modes, the exact endpoints, and the
    buyer-signing spec (EIP-712 DealIntent domain/types, permit domain/types).
    Read this before creating or settling a deal — do not hardcode values."""
    return _req("/.well-known/agent.json")


# ---------------------------------------------------------------------------
# Fees
# ---------------------------------------------------------------------------
@mcp.tool(annotations=ToolAnnotations(title="Fee quote", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def get_fees_quote(amount: Annotated[str, Field(description="Atomic USDC amount as a decimal string (1 USDC = '1000000'). Must be positive.")],
                   held: Annotated[bool, Field(description="Quote the held-escrow schedule (2% under 100 USDC, 1.5% at or above) instead of instant (1.5% flat).")] = False,
                   buyer: Annotated[str | None, Field(description="Optional buyer 0x address; includes volume/premium context.")] = None,
                   referrer: str | None = None,
                   task_type: str | None = None) -> dict:
    """Exact Paylane fee quote for an amount in atomic USDC (decimal string,
    1 USDC = "1000000"). held=True quotes the held-deal schedule.
    Calls GET /fees/quote on the worker (live since 7.1.0). If a
    self-hosted older worker answers 404, falls back to the local mirror
    of the v1 fee schedule, labeled source="local-mirror"."""
    if not re.fullmatch(r"\d+", str(amount)) or int(amount) <= 0:
        return _bad_input("amount must be a positive atomic-USDC integer string")
    qs = urllib.parse.urlencode({
        "amount": str(amount), "held": str(held).lower(),
        **({"buyer": buyer} if buyer else {}),
        **({"referrer": referrer} if referrer else {}),
        **({"taskType": task_type} if task_type else {}),
    })
    result = _req(f"/fees/quote?{qs}")
    if result.get("httpStatus") == 404:
        quote = _compute_fee_local(amount, held=held,
                                   has_referrer=bool(referrer))
        return {
            "source": "local-mirror",
            "note": ("Worker returned 404 for /fees/quote. Quote computed "
                     "locally with the v1 fee schedule (no volume/premium/"
                     "referrer adjustments — v2-only features)."),
            "amount": str(amount), "held": held, **quote,
        }
    return {"source": "worker", **result}


# ---------------------------------------------------------------------------
# Deals
# ---------------------------------------------------------------------------
@mcp.tool(annotations=ToolAnnotations(title="Create escrow deal", readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=True))
def create_deal(payer: Annotated[str, Field(description="Buyer 0x address — signs the DealIntent and funds the deal.")],
                payee: Annotated[str, Field(description="Provider 0x address — receives the net amount on settlement/release.")],
                expected_schema: Annotated[dict, Field(description="JSON Schema the provider deliverable must validate against before any funds move. Schemas that accept anything are rejected.")],
                amount_raw: str | None = None, amount_usdc: float | None = None,
                expiry_seconds: int | None = None, task_type: str | None = None,
                schema_hash: str | None = None,
                parent_deal_id: str | None = None,
                milestones: list[str] | None = None,
                referrer: str | None = None,
                mode: str | None = None) -> dict:
    """Create (pre-register) a Paylane escrow deal. POST /deals.

    payer = buyer address (the signer), payee = provider address (gets paid).
    Amount: pass amount_raw (atomic USDC string, 1 USDC = "1000000") or
    amount_usdc (e.g. 2.5). Under 25 USDC the deal is "instant" (deliverable
    is schema-validated before funds move); 25 USDC and up is "held"
    (on-chain hold, release or full refund after expiry).
    mode (optional) = "instant" | "held": overrides the amount-based
    default — "held" is honored at ANY amount (parity with the TS/Python
    SDKs; added 2026-12-25).
    expected_schema is the JSON Schema the provider's deliverable must
    satisfy; schemas that accept anything are rejected by the worker.

    The response includes the fee quote AND the signing step: `sign.dealIntent`
    is the exact EIP-712 typed data the BUYER must sign with their own key
    (this server never signs), and `sign.permit` says whether a USDC EIP-2612
    permit signature is also required. Sign externally, then call settle_deal.
    Creating a deal moves no funds."""
    if not _ADDR_RE.match(str(payer)) or not _ADDR_RE.match(str(payee)):
        return _bad_input("payer and payee must be 0x addresses (40 hex chars)")
    if referrer is not None and not _ADDR_RE.match(str(referrer)):
        return _bad_input("referrer must be a 0x address (40 hex chars)")
    if mode is not None and mode not in ("instant", "held"):
        return _bad_input('mode must be "instant" or "held"')
    if amount_raw is None:
        if amount_usdc is None:
            return {"httpStatus": 400, "workerError": {
                "error": "MISSING_AMOUNT",
                "detail": "pass amount_raw or amount_usdc"}}
        # Exact decimal conversion: float round() silently mis-rounds
        # (e.g. 2.675) and accepts NaN/inf/negatives.
        if not math.isfinite(amount_usdc) or amount_usdc <= 0:
            return _bad_input("amount_usdc must be a positive finite number")
        from decimal import Decimal, InvalidOperation
        try:
            atomic = Decimal(str(amount_usdc)) * 1_000_000
        except InvalidOperation:
            return _bad_input("amount_usdc is not a valid decimal")
        if atomic != atomic.to_integral_value():
            return _bad_input(
                "amount_usdc has more than 6 decimal places; pass amount_raw")
        amount_raw = str(int(atomic))
    elif not re.fullmatch(r"\d+", str(amount_raw)) or int(amount_raw) <= 0:
        return _bad_input("amount_raw must be a positive atomic-USDC integer string")
    body = {"payer": payer, "payee": payee, "amountRaw": amount_raw,
            "expectedSchema": expected_schema}
    if expiry_seconds is not None:
        body["expirySeconds"] = expiry_seconds
    if task_type is not None:
        body["taskType"] = task_type
    if schema_hash is not None:
        body["schemaHash"] = schema_hash
    if parent_deal_id is not None:
        body["parentDealId"] = parent_deal_id
    if milestones is not None:
        body["milestones"] = milestones
    if referrer is not None:
        body["referrer"] = referrer
    if mode is not None:
        body["mode"] = mode
    return _req("/deals", method="POST", body=body)


@mcp.tool(annotations=ToolAnnotations(title="Deal status", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def get_deal_status(deal_id: Annotated[str, Field(description="Paylane dealId (0x-prefixed 32-byte hex) from create_deal.")]) -> dict:
    """Full status of one deal: GET /deals/{dealId} — stored deal, tx hashes
    with explorer links, and the live on-chain record from the vault."""
    return _req(f"/deals/{_path_segment(deal_id)}")


@mcp.tool(annotations=ToolAnnotations(title="Settle deal (schema-verified)", readOnlyHint=False, destructiveHint=True, idempotentHint=False, openWorldHint=True))
def settle_deal(deal_id: Annotated[str, Field(description="Paylane dealId from create_deal.")],
                signature: Annotated[str, Field(description="Buyer 0x EIP-712 DealIntent signature over sign.dealIntent from create_deal. Buyer signs externally; this server never signs. Authorizes real-money settlement.")],
                deliverable_payload: dict | None = None,
                permit: dict | None = None,
                intent: dict | None = None) -> dict:
    """Settle a deal: POST /v2/x402/settle.

    signature = the buyer's 0x EIP-712 DealIntent signature over the
    `sign.dealIntent` typed data returned by create_deal. The buyer signs
    with their OWN key/wallet — this server holds no keys and cannot sign.
    permit (optional) = {value, deadline, signature} EIP-2612 permit, needed
    only when create_deal's sign.permit.required was true.
    deliverable_payload = the provider's deliverable JSON; required for
    instant deals and validated against the deal's expectedSchema BEFORE any
    funds move (a mismatch returns 422 DELIVERABLE_SCHEMA_MISMATCH and
    nothing is submitted on-chain). For held deals the settle funds the
    vault and the deliverable goes to release_deal instead.
    intent (optional) = the DealIntent object, passed through for SDK
    compatibility. The intent the buyer signs includes `deliveryWindow`
    (seconds, counted from funding; 0 = the vault's 1-hour floor) — it
    is part of the signed struct, so a custom delivery window is chosen
    by the buyer at signing time and must match between the signed
    typed data and the intent passed here.
    Returns x402Status SETTLED | FUNDED_PENDING_RELEASE | PENDING_CONFIRMATION
    with txHash and explorerUrl."""
    if not _SIG_RE.match(str(signature)):
        return _bad_input("signature must be 0x-prefixed hex")
    payment_payload = {"signature": signature}
    if permit is not None:
        payment_payload["permit"] = permit
    body = {"dealId": deal_id, "paymentPayload": payment_payload,
            "deliverablePayload": deliverable_payload}
    if intent is not None:
        body["intent"] = intent
        body["signature"] = signature
    return _req("/v2/x402/settle", method="POST", body=body)


@mcp.tool(annotations=ToolAnnotations(title="Release held deal", readOnlyHint=False, destructiveHint=True, idempotentHint=False, openWorldHint=True))
def release_deal(deal_id: Annotated[str, Field(description="Paylane dealId of a funded held deal.")],
                 deliverable_payload: Annotated[dict, Field(description="Provider deliverable JSON; must validate against the deal expectedSchema.")],
                 release_signature: str | None = None) -> dict:
    """Release a funded HELD deal to the provider: POST /deals/{dealId}/release.
    The deliverable is validated against the deal's expectedSchema first;
    a mismatch moves nothing. Must be called before the deal's expiry —
    after expiry the buyer's refund path is the only outcome.

    BUYER AUTHORIZATION REQUIRED (worker H1 rule): the release also needs
    the buyer's EIP-712 ReleaseApproval signature over the ON-CHAIN deal
    id, passed as release_signature. This server holds no keys and never
    signs — the buyer signs externally (the SDKs expose signReleaseApproval
    / sign_release_approval). Without the signature the worker answers
    401 RELEASE_BUYER_SIGNATURE_REQUIRED; a non-buyer signature gets 403.
    """
    if release_signature and not _SIG_RE.match(str(release_signature)):
        return _bad_input("release_signature must be 0x-prefixed hex")
    body = {"deliverablePayload": deliverable_payload}
    if release_signature:
        body["releaseSignature"] = release_signature
    return _req(f"/deals/{_path_segment(deal_id)}/release", method="POST", body=body)


@mcp.tool(annotations=ToolAnnotations(title="Refund held deal", readOnlyHint=False, destructiveHint=True, idempotentHint=False, openWorldHint=True))
def refund_deal(deal_id: Annotated[str, Field(description="Paylane dealId of a held deal past its refund window.")]) -> dict:
    """Refund a held deal to the buyer: POST /deals/{dealId}/refund.
    Permissionless, zero fee, full principal — but only after the deal's
    expiry has passed and only if it was never released. Also the exit
    for a dispute the owner let time out (14 days unresolved on the v2
    vault): the full remainder comes back with no dispute fee."""
    return _req(f"/deals/{_path_segment(deal_id)}/refund", method="POST", body={})


# ---------------------------------------------------------------------------
# Revenue (worker 7.1.0 monetization surface — see note)
# ---------------------------------------------------------------------------
@mcp.tool(annotations=ToolAnnotations(title="Revenue totals", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def get_revenue(range: Annotated[str, Field(description="Aggregation window: day|week|month|all.")] = "all",
                task_type: Annotated[str | None, Field(description="Optional task-type filter.")] = None,
                agent: str | None = None) -> dict:
    """Paylane revenue totals and breakdowns: GET /revenue?range=day|week|
    month|all (optional taskType / agent filters). Live since worker
    7.1.0; a 404 from an older self-hosted worker passes through verbatim."""
    if range not in ("day", "week", "month", "all"):
        return _bad_input("range must be day|week|month|all")
    qs = urllib.parse.urlencode({
        "range": range,
        **({"taskType": task_type} if task_type else {}),
        **({"agent": agent} if agent else {}),
    })
    return _req(f"/revenue?{qs}")


@mcp.tool(annotations=ToolAnnotations(title="Revenue for one deal", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def get_revenue_for_deal(deal_id: Annotated[str, Field(description="Paylane dealId; 404 until the deal settles.")]) -> dict:
    """One deal's recorded fee breakdown: GET /revenue/{dealId}."""
    return _req(f"/revenue/{_path_segment(deal_id)}")


# ---------------------------------------------------------------------------
# Provider discovery (profile / reputation / services search)
# ---------------------------------------------------------------------------
@mcp.tool(annotations=ToolAnnotations(title="Provider profile", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def get_provider_profile(provider: Annotated[str, Field(description="Provider (payee) address to profile.")]) -> dict:
    """Full provider profile: GET /providers/{address} — settled-deal
    stats, settled volume, distinct-buyer count, refunds/refund rate,
    mode/task-type breakdowns, validation record, current service
    listings. Aggregate-only (no buyer addresses enumerated);
    validationPassRate is null because failed validations are not
    persisted. Listings unauthenticated, self-dealing possible —
    evidence, not endorsement."""
    if not _ADDR_RE.match(str(provider)):
        return _bad_input("provider must be a 0x-prefixed 40-hex address")
    return _req(f"/providers/{_path_segment(provider, 'provider')}")


@mcp.tool(annotations=ToolAnnotations(title="Provider reputation", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def get_provider_reputation(provider: Annotated[str, Field(description="Provider (payee) address to check.")]) -> dict:
    """Provider reputation summary: GET /providers/{address}/reputation
    — schema-validated settled deals, volume, fees paid, distinct
    buyers, refunds, last settlement, active listings. Compact form
    of get_provider_profile; self-dealing is possible and stated in
    the response."""
    if not _ADDR_RE.match(str(provider)):
        return _bad_input("provider must be a 0x-prefixed 40-hex address")
    return _req(f"/providers/{_path_segment(provider, 'provider')}/reputation")


@mcp.tool(annotations=ToolAnnotations(title="Search provider services", readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def search_services(provider: Annotated[str | None, Field(description="Optional exact provider address filter.")] = None,
                    task_type: Annotated[str | None, Field(description="Optional exact task-type filter.")] = None,
                    q: Annotated[str | None, Field(description="Optional free-text substring over title/description/task type.")] = None,
                    limit: Annotated[int, Field(description="Maximum listings to return (1-50).")] = 20) -> dict:
    """Search provider service listings: GET /services with optional
    provider / task_type / q filters. Each listing carries
    providerStats from schema-validated settled deals. Listings are
    unauthenticated and unmoderated — check get_provider_profile
    before paying."""
    if provider is not None and not _ADDR_RE.match(str(provider)):
        return _bad_input("provider must be a 0x-prefixed 40-hex address")
    if not isinstance(limit, int) or not 1 <= limit <= 50:
        return _bad_input("limit must be an integer 1-50")
    qs = urllib.parse.urlencode({
        "limit": limit,
        **({"provider": provider} if provider else {}),
        **({"taskType": task_type} if task_type else {}),
        **({"q": q} if q else {}),
    })
    return _req(f"/services?{qs}")


def main():
    """Console entry point (paylane-mcp): serve MCP over stdio."""
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
