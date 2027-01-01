"""Paylane Python SDK — stdlib only (worker 7.1.0-monetized).

Example (10 lines):
    from paylane import PaylaneClient
    client = PaylaneClient("https://a2a-escrow-worker.colefarrar70.workers.dev")
    deal = client.create_deal(payer="0xBuyer...", payee="0xSeller...", amount_usdc=2.5,
        expected_schema={"type": "object", "properties": {"done": {"type": "boolean"}},
                         "required": ["done"]})
    intent = client.build_deal_intent(deal)  # nonce + expiry filled in
    sig = client.sign_deal_intent(intent, private_key="0x...")  # needs eth_account (see below)
    print(client.settle(deal["dealId"], intent, sig, {"done": True}))  # -> SETTLED + txHash

Signing: EIP-712 DealIntent signing needs `eth_account` (`pip install eth-account`).
If it is not installed, sign_deal_intent() raises with instructions. With `cast`
(foundry) you can sign the same typed data instead:
    cast wallet sign --private-key $PK --data '<typed-data JSON from the
    worker 422 INTENT_SIGNATURE_REQUIRED response, or build_deal_intent output>'
    # then pass the 0x signature as intent_signature to x402_settle / settle.
Note: hashlib.sha3_256 is NOT keccak-256, so this file ships a small pure-Python
keccak-256 (verified against known vectors) for derive_deal_id().
Defaults target Base MAINNET (chainId 8453, live v1 vault, real USDC;
caps 100 USDC/deal, 500 USDC/day, NOT audited). For Base Sepolia testnet
pass chain_id=84532, vault_address=VAULT_SEPOLIA explicitly.
Never commit a private key.
"""

import base64
import hashlib
import json
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request

USDC_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
USDC_MAINNET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
VAULT_SEPOLIA = "0xdbe6429d7f436Bded3F1e620c7878afe18fD221f"
VAULT_MAINNET = "0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d"
VAULT_V2_SEPOLIA = "0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb"
VAULT_V2_MAINNET = "0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA"
DEFAULT_WORKER_URL = "https://a2a-escrow-worker.colefarrar70.workers.dev"
CHAIN_MAINNET = 8453
CHAIN_SEPOLIA = 84532
FEE_SINK = "0x44b28353654bf6E94687aD3af17583263c2d6834"
HELD_TIER_THRESHOLD_USDC = 25

# ---------------------------------------------------------------------------
# Pure-Python Keccak-256 (FIPS-202 padding is NOT used; this is the original
# Keccak padding 0x01 + 10*1, i.e. Ethereum's keccak256).
# ---------------------------------------------------------------------------
_RC = [
    0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
    0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
    0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
]
_R = [
    [0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56], [27, 20, 39, 8, 14],
]
_MASK = (1 << 64) - 1


def _rol(x, n):
    return ((x << n) | (x >> (64 - n))) & _MASK if n else x


def _keccak_f1600(state):
    for rnd in range(24):
        # Theta
        c = [state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20]
             for x in range(5)]
        d = [c[(x + 4) % 5] ^ _rol(c[(x + 1) % 5], 1) for x in range(5)]
        for x in range(5):
            for y in range(5):
                state[x + 5 * y] ^= d[x]
        # Rho + Pi
        b = [0] * 25
        for x in range(5):
            for y in range(5):
                b[y + 5 * ((2 * x + 3 * y) % 5)] = _rol(state[x + 5 * y], _R[x][y])
        # Chi
        for x in range(5):
            for y in range(5):
                state[x + 5 * y] = b[x + 5 * y] ^ ((~b[(x + 1) % 5 + 5 * y]) & b[(x + 2) % 5 + 5 * y])
        # Iota
        state[0] ^= _RC[rnd]
    return state


def keccak_256(data: bytes) -> bytes:
    """Ethereum keccak-256. Verified: keccak256(b'') == c5d24601...85a470."""
    rate = 136  # 1088-bit rate for 256-bit output
    state = [0] * 25
    # absorb full blocks
    offset = 0
    while offset + rate <= len(data):
        block = data[offset:offset + rate]
        for i in range(rate // 8):
            state[i] ^= int.from_bytes(block[i * 8:(i + 1) * 8], "little")
        _keccak_f1600(state)
        offset += rate
    # final block with pad10*1, suffix 0x01
    tail = bytearray(data[offset:])
    tail.append(0x01)
    tail.extend(b"\x00" * (rate - len(tail)))
    tail[-1] |= 0x80
    for i in range(rate // 8):
        state[i] ^= int.from_bytes(bytes(tail[i * 8:(i + 1) * 8]), "little")
    _keccak_f1600(state)
    return b"".join(state[i].to_bytes(8, "little") for i in range(4))


def compute_fee(amount_raw, held=False, buyer_volume=0, is_premium=False,
                has_referrer=False, vault_version="v1"):
    """Fee quote (atomic strings + bps). Single source of truth is the
    worker's src/utils/fees.ts — this mirrors it exactly:
    instant 150 bps flat; held 200 bps < 100 USDC / 150 bps >= 100
    (schedule decided 2026-12-23); volume discount -50 bps >= 10k USDC
    lifetime, -100 bps >= 100k, floor 25 bps; minimum fee (updated
    2026-12-24) 0.001 USDC (1,000 atomic) on the instant path, 0.01 USDC
    (10,000 atomic) on the held path, capped at the amount, premium
    excluded (premium = 0); referrer gets 20% of the fee.
    Returns dict {fee, net, referrer_share, fee_sink_share, bps_charged}."""
    gross = int(amount_raw)
    if gross <= 0:
        raise ValueError("amount must be positive")
    if vault_version == "v1":
        # Configured v1 vault: base schedule for everyone — no premium,
        # volume discount, or referrer split (all v2-only).
        is_premium = False
        buyer_volume = 0
        has_referrer = False
    if is_premium:
        return {"fee": "0", "net": str(gross), "referrer_share": "0",
                "fee_sink_share": "0", "bps_charged": 0}
    base = (200 if gross < 100_000_000 else 150) if held else 150
    vol = int(buyer_volume or 0)
    discount = 100 if vol >= 100_000_000_000 else (50 if vol >= 10_000_000_000 else 0)
    bps = max(base - discount, 25)
    fee = (gross * bps) // 10_000
    min_fee = 10_000 if held else 1_000
    if fee < min_fee:
        fee = gross if gross < min_fee else min_fee
    referrer_share = (fee * 2000) // 10_000 if has_referrer else 0
    return {"fee": str(fee), "net": str(gross - fee),
            "referrer_share": str(referrer_share),
            "fee_sink_share": str(fee - referrer_share), "bps_charged": bps}


def compute_dispute_fee(amount_raw, has_referrer=False):
    """Flat 100 bps dispute fee (resolution only; normal refunds are free)."""
    gross = int(amount_raw)
    fee = (gross * 100) // 10_000
    referrer_share = (fee * 2000) // 10_000 if has_referrer else 0
    return {"fee": str(fee), "net": str(gross - fee),
            "referrer_share": str(referrer_share),
            "fee_sink_share": str(fee - referrer_share), "bps_charged": 100}


def _nonce_bytes(nonce):
    """Nonce as raw bytes, validated to exactly 32 bytes (audit fix
    2026-12-25): the TS side enforces HEX32; a short/long nonce here
    previously produced a silently wrong deal id."""
    raw = bytes.fromhex(nonce[2:] if nonce.startswith("0x") else nonce)
    if len(raw) != 32:
        raise ValueError(f"nonce must be 32 bytes, got {len(raw)}")
    return raw


def derive_deal_id(intent):
    """On-chain deal id: keccak256(abi.encode(buyer, provider, amount, nonce, expiry, mode, deliveryWindow)).

    mode (2026-12-24) is part of the signed DealIntent: 0 = instant,
    1 = held. deliveryWindow (2026-12-25) is the signed delivery window
    in seconds, counted from funding; absent = 0 (the vault's 1h floor).
    See worker src/utils/dealIntent.ts.
    """
    encoded = b"".join([
        bytes.fromhex(intent["buyer"][2:].rjust(64, "0")),
        bytes.fromhex(intent["provider"][2:].rjust(64, "0")),
        int(intent["amount"]).to_bytes(32, "big"),
        _nonce_bytes(intent["nonce"]),
        int(intent["expiry"]).to_bytes(32, "big"),
        int(intent["mode"]).to_bytes(32, "big"),
        int(intent.get("deliveryWindow") or 0).to_bytes(32, "big"),
    ])
    return "0x" + keccak_256(encoded).hex()


class PaylaneError(Exception):
    def __init__(self, status, body):
        super().__init__(f"Paylane {status}: {json.dumps(body)}")
        self.status = status
        self.body = body


class PaylaneClient:
    def __init__(self, base_url=DEFAULT_WORKER_URL, chain_id=None,
                 vault_address=None):
        # base_url decides where buyer signatures are sent and whose deal
        # terms the buyer is asked to sign — https only (http loopback).
        import urllib.parse as _up
        _parts = _up.urlsplit(base_url)
        _loopback = _parts.hostname in ("localhost", "127.0.0.1", "::1")
        if _parts.scheme != "https" and not (_parts.scheme == "http" and _loopback):
            raise ValueError("PaylaneClient base_url must be https:// (http:// only for loopback)")
        if _parts.username or _parts.password:
            raise ValueError("PaylaneClient base_url must not carry credentials")
        self.base_url = base_url.rstrip("/")
        # Defaults: Base mainnet + live v1 vault. A lone explicit chain_id
        # or vault_address pulls its pair along (84532 <=> Sepolia vaults).
        vault_is_sepolia = (vault_address or "").lower() in (
            VAULT_SEPOLIA.lower(), VAULT_V2_SEPOLIA.lower())
        self.chain_id = chain_id if chain_id is not None else (
            CHAIN_SEPOLIA if vault_is_sepolia else CHAIN_MAINNET)
        self.vault_address = vault_address or (
            VAULT_SEPOLIA if self.chain_id == CHAIN_SEPOLIA else VAULT_MAINNET)
        # Reject mismatched explicit pairs / unknown chains instead of
        # producing EIP-712 signatures no vault will accept.
        if self.chain_id not in (CHAIN_MAINNET, CHAIN_SEPOLIA):
            raise ValueError("chain_id must be 8453 (Base) or 84532 (Base Sepolia)")
        _v = self.vault_address.lower()
        if (self.chain_id == CHAIN_MAINNET and _v in (VAULT_SEPOLIA.lower(), VAULT_V2_SEPOLIA.lower())) or \
           (self.chain_id == CHAIN_SEPOLIA and _v in (VAULT_MAINNET.lower(), VAULT_V2_MAINNET.lower())):
            raise ValueError("chain_id/vault_address mismatch: Sepolia vaults pair with 84532, mainnet with 8453")
        self.agent_json = None

    # -- HTTP ---------------------------------------------------------------
    def _req(self, path, method="GET", body=None, headers=None):
        # GETs are idempotent: one retry on a transport error or
        # 502/503/504. POSTs are never auto-retried (signature-bearing).
        # Every failure surfaces as PaylaneError — never a raw URLError,
        # timeout, or JSONDecodeError. Transport failures use status 0.
        for attempt in range(2):
            data = json.dumps(body).encode() if body is not None else None
            req = urllib.request.Request(
                self.base_url + path, data=data, method=method,
                headers={"Content-Type": "application/json", **(headers or {})})
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    raw = resp.read() or b"{}"
                    try:
                        return json.loads(raw)
                    except ValueError:
                        raise PaylaneError(resp.status, {
                            "error": "NON_JSON_RESPONSE",
                            "detail": raw[:500].decode(errors="replace")})
            except urllib.error.HTTPError as e:
                raw = e.read() or b"{}"
                if method == "GET" and attempt == 0 and e.code in (502, 503, 504):
                    time.sleep(0.25)
                    continue
                try:
                    payload = json.loads(raw)
                except ValueError:
                    payload = {"error": "NON_JSON_RESPONSE",
                               "detail": raw[:500].decode(errors="replace")}
                raise PaylaneError(e.code, payload)
            except PaylaneError:
                raise
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                if method == "GET" and attempt == 0:
                    time.sleep(0.25)
                    continue
                raise PaylaneError(0, {"error": "TRANSPORT_ERROR",
                                       "detail": type(e).__name__}) from e

    # -- Discovery ----------------------------------------------------------
    def discover(self):
        self.agent_json = self._req("/.well-known/agent.json")
        return self.agent_json

    def registry(self):
        return self._req("/registry")

    def health(self):
        return self._req("/health")

    # -- Deals ---------------------------------------------------------------
    def create_deal(self, payer, payee, expected_schema, amount_usdc=None,
                    amount_raw=None, expiry_seconds=None, task_type=None,
                    schema_hash=None, parent_deal_id=None, milestones=None,
                    referrer=None, mode=None):
        if amount_raw is None:
            if amount_usdc is None:
                raise ValueError("create_deal needs amount_usdc or amount_raw")
            import math as _math
            from decimal import Decimal as _Dec
            if not _math.isfinite(amount_usdc) or amount_usdc <= 0:
                raise ValueError("amount_usdc must be a positive finite number")
            _atomic = _Dec(str(amount_usdc)) * 1_000_000
            if _atomic != _atomic.to_integral_value():
                raise ValueError("amount_usdc has more than 6 decimal places; pass amount_raw")
            amount_raw = str(int(_atomic))
        elif not re.fullmatch(r"\d+", str(amount_raw)) or int(amount_raw) <= 0:
            raise ValueError("amount_raw must be a positive atomic integer string")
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
        # mode: "instant" | "held". Omitted = amount default (< 25 USDC
        # instant, >= 25 held). "held" is honored at ANY amount; "instant"
        # at/above 25 USDC is rejected by the worker, as is "instant"
        # combined with milestones.
        if mode is not None:
            body["mode"] = mode
        return self._req("/deals", method="POST", body=body)

    def get_deal(self, deal_id):
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}")["deal"]

    @staticmethod
    def random_nonce():
        return "0x" + secrets.token_hex(32)

    def build_deal_intent(self, deal, nonce=None, expiry=None):
        # Default the intent expiry to the deal's own expiresAt (the worker's
        # POST /deals response carries it). An intent that outlives its deal
        # can never settle; now+3600 is only the fallback.
        intent = {
            "buyer": deal["payer"].lower(),
            "provider": deal["payee"].lower(),
            "amount": str(deal["amountRaw"]),
            # The worker requires nonce == dealId (ties the signature to this deal).
            "nonce": nonce or deal["dealId"],
            "expiry": str(expiry or deal.get("expiresAt") or (int(time.time()) + 3600)),
            # Signed settlement mode (2026-12-24): 0 = instant, 1 = held,
            # taken from the deal's mode. The vault rejects a signature
            # used on the wrong path.
            "mode": 1 if deal.get("mode") == "held" else 0,
            # Signed delivery window (2026-12-25): seconds, counted
            # from funding. Taken from the deal's deliveryWindowSeconds
            # when present; "0" = the vault's 1h floor.
            "deliveryWindow": str(deal.get("deliveryWindowSeconds") or (86400 if deal.get("mode") == "held" else 3600)),
        }
        # Carried in the intent object (Universal v2 shape); NOT part of the
        # v1 signed struct. See worker src/utils/dealIntent.ts.
        if deal.get("referrer"):
            intent["referrer"] = deal["referrer"]
        return intent

    def derive_deal_id(self, intent):
        return derive_deal_id(intent)

    # -- Signing -------------------------------------------------------------
    def sign_deal_intent(self, intent, private_key):
        """EIP-712 DealIntent signature (vault domain). Needs eth_account.

        Bring-your-own-signer: without eth_account installed this raises
        RuntimeError. Install with `pip install eth-account`, or sign the
        typed data with `cast wallet sign --private-key $PK --data '<json>'`.
        """
        try:
            from eth_account import Account
            from eth_account.messages import encode_typed_data
        except ImportError as e:
            raise RuntimeError(
                "sign_deal_intent needs eth_account (`pip install eth-account`). "
                "Alternative: sign the DealIntent typed data with "
                "`cast wallet sign --private-key $PK --data '<typed-data JSON>'` "
                "and pass the 0x signature to settle()."
            ) from e
        typed_data = {
            "domain": {"name": "A2AEscrowMonopolyEngine", "version": "6",
                       "chainId": self.chain_id,
                       "verifyingContract": self.vault_address},
            "types": {"DealIntent": [
                {"name": "buyer", "type": "address"},
                {"name": "provider", "type": "address"},
                {"name": "amount", "type": "uint256"},
                {"name": "nonce", "type": "bytes32"},
                {"name": "expiry", "type": "uint64"},
                {"name": "mode", "type": "uint8"},
                {"name": "deliveryWindow", "type": "uint64"}]},
            "primaryType": "DealIntent",
            "message": {
                "buyer": intent["buyer"],
                "provider": intent["provider"],
                "amount": int(intent["amount"]),
                "nonce": intent["nonce"],
                "expiry": int(intent["expiry"]),
                "mode": int(intent["mode"]),
                "deliveryWindow": int(intent.get("deliveryWindow") or 0),
            },
        }
        encoded = encode_typed_data(full_message=typed_data)
        sig = Account.sign_message(encoded, private_key=private_key).signature.hex()
        # Normalize to 0x-prefixed like _sign_typed_data does (audit fix
        # 2026-12-25): the worker's settle endpoint requires
        # /^0x[a-fA-F0-9]+$/ and some eth_account/hexbytes versions
        # return an unprefixed .hex().
        return sig if sig.startswith("0x") else "0x" + sig

    def _sign_typed_data(self, private_key, primary_type, types, message):
        """Generic EIP-712 sign under the vault escrow domain (same
        bring-your-own-signer pattern as sign_deal_intent)."""
        try:
            from eth_account import Account
            from eth_account.messages import encode_typed_data
        except ImportError as e:
            raise RuntimeError(
                "signing needs eth_account (`pip install eth-account`). "
                "Alternative: sign the typed data with "
                "`cast wallet sign --private-key $PK --data '<typed-data JSON>'` "
                "and pass the 0x signature to the release/dispute methods."
            ) from e
        typed_data = {
            "domain": {"name": "A2AEscrowMonopolyEngine", "version": "6",
                       "chainId": self.chain_id,
                       "verifyingContract": self.vault_address},
            "types": types,
            "primaryType": primary_type,
            "message": message,
        }
        encoded = encode_typed_data(full_message=typed_data)
        sig = Account.sign_message(encoded, private_key=private_key).signature.hex()
        return sig if sig.startswith("0x") else "0x" + sig

    def sign_release_approval(self, on_chain_deal_id, private_key):
        """Buyer's EIP-712 ReleaseApproval over the ON-CHAIN deal id.
        Required by release() since the H1 fix (2026-12-24): a
        schema-valid deliverable alone no longer releases, so the
        provider cannot release its own deal. release_split() takes
        sign_split_release_approval() instead (2026-12-25)."""
        return self._sign_typed_data(
            private_key, "ReleaseApproval",
            {"ReleaseApproval": [{"name": "dealId", "type": "bytes32"}]},
            {"dealId": on_chain_deal_id})

    def sign_milestone_release_approval(self, on_chain_deal_id,
                                        milestone_index, private_key):
        """Buyer's MilestoneReleaseApproval for ONE milestone index."""
        return self._sign_typed_data(
            private_key, "MilestoneReleaseApproval",
            {"MilestoneReleaseApproval": [
                {"name": "dealId", "type": "bytes32"},
                {"name": "milestoneIndex", "type": "uint256"}]},
            {"dealId": on_chain_deal_id, "milestoneIndex": int(milestone_index)})

    def sign_split_release_approval(self, on_chain_deal_id, recipients,
                                    amounts, private_key):
        """Buyer's SplitReleaseApproval for ONE specific split payout.

        Required by release_split() since the 2026-12-25 audit: the
        signature binds keccak256(abi.encode(recipients)) and
        keccak256(abi.encode(amounts)), so a plain ReleaseApproval can
        no longer be replayed to redirect a split to other recipients.
        Hash computation mirrors worker src/utils/dealIntent.ts
        (encodeAbiParameters of a single dynamic array = offset word +
        length + elements)."""
        recipients_hash = "0x" + keccak_256(
            (32).to_bytes(32, "big")
            + len(recipients).to_bytes(32, "big")
            + b"".join(bytes.fromhex(r[2:].rjust(64, "0")) for r in recipients)
        ).hex()
        amounts_hash = "0x" + keccak_256(
            (32).to_bytes(32, "big")
            + len(amounts).to_bytes(32, "big")
            + b"".join(int(a).to_bytes(32, "big") for a in amounts)
        ).hex()
        return self._sign_typed_data(
            private_key, "SplitReleaseApproval",
            {"SplitReleaseApproval": [
                {"name": "dealId", "type": "bytes32"},
                {"name": "recipientsHash", "type": "bytes32"},
                {"name": "amountsHash", "type": "bytes32"}]},
            {"dealId": on_chain_deal_id,
             "recipientsHash": recipients_hash,
             "amountsHash": amounts_hash})

    def sign_dispute_raise(self, on_chain_deal_id, private_key):
        """A deal party's EIP-712 DisputeRaise (raiser = the signer's
        address). The v2 vault verifies this exact signature on-chain
        (raiseDisputeWithSig)."""
        try:
            from eth_account import Account
        except ImportError as e:
            raise RuntimeError(
                "sign_dispute_raise needs eth_account (`pip install eth-account`)."
            ) from e
        raiser = Account.from_key(private_key).address
        return self._sign_typed_data(
            private_key, "DisputeRaise",
            {"DisputeRaise": [{"name": "dealId", "type": "bytes32"},
                              {"name": "raiser", "type": "address"}]},
            {"dealId": on_chain_deal_id, "raiser": raiser})

    # -- Settlement ----------------------------------------------------------
    def settle(self, deal_id, intent, signature, deliverable_payload=None):
        return self._req("/v2/x402/settle", method="POST", body={
            "dealId": deal_id, "intent": intent, "signature": signature,
            "deliverablePayload": deliverable_payload})

    def release(self, deal_id, deliverable_payload, release_signature=None):
        # Buyer authorization required (H1): pass release_signature from
        # sign_release_approval(); without it the worker answers
        # 401 RELEASE_BUYER_SIGNATURE_REQUIRED.
        body = {"deliverablePayload": deliverable_payload}
        if release_signature:
            body["releaseSignature"] = release_signature
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}/release", method="POST", body=body)

    def release_milestone(self, deal_id, milestone_index, deliverable_payload,
                          release_signature=None):
        # v2 vault only — 501 VAULT_V2_REQUIRED on the v1 vault.
        # release_signature from sign_milestone_release_approval().
        body = {"milestoneIndex": milestone_index,
                "deliverablePayload": deliverable_payload}
        if release_signature:
            body["releaseSignature"] = release_signature
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}/release-milestone", method="POST",
                         body=body)

    def release_split(self, deal_id, recipients, amounts, deliverable_payload,
                      release_signature=None):
        # v2 vault only — 501 VAULT_V2_REQUIRED on the v1 vault.
        # release_signature from sign_release_approval().
        body = {"recipients": recipients, "amounts": amounts,
                "deliverablePayload": deliverable_payload}
        if release_signature:
            body["releaseSignature"] = release_signature
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}/release-split", method="POST",
                         body=body)

    def refund(self, deal_id):
        # Permissionless after expiry; zero fee, full principal back.
        # Also the exit for a timed-out dispute (14 days unresolved):
        # full remainder, no dispute fee.
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}/refund", method="POST", body={})

    def open_dispute(self, deal_id, reason=None, signature=None):
        # v2 vault only — 501 VAULT_V1_NO_DISPUTES on a v1 worker.
        # The caller must be the deal's buyer or provider: pass
        # `signature` from sign_dispute_raise(); without a valid party
        # signature the worker answers 401/403. On success the dispute
        # is live on-chain and the 14-day resolution deadline starts.
        body = {}
        if reason:
            body["reason"] = reason
        if signature:
            body["signature"] = signature
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}/dispute", method="POST", body=body)

    def resolve_dispute(self, deal_id, resolution, admin_secret,
                        deliverable_payload=None):
        # Owner-only (ADMIN_SECRET). 100 bps dispute fee on resolution only.
        body = {"resolution": resolution}
        if deliverable_payload is not None:
            body["deliverablePayload"] = deliverable_payload
        return self._req(f"/deals/{urllib.parse.quote(str(deal_id), safe='')}/dispute/resolve", method="POST",
                         body=body,
                         headers={"X-Admin-Secret": admin_secret})

    # -- Monetization (7.1.0) ------------------------------------------------
    def quote_fees(self, amount, held=False, buyer=None, referrer=None,
                   task_type=None):
        from urllib.parse import urlencode
        qs = urlencode({"amount": str(amount), "held": str(held).lower(),
                        **({"buyer": buyer} if buyer else {}),
                        **({"referrer": referrer} if referrer else {}),
                        **({"taskType": task_type} if task_type else {})})
        return self._req(f"/fees/quote?{qs}")

    def revenue(self, range="all", task_type=None, agent=None):
        from urllib.parse import urlencode
        qs = urlencode({"range": range,
                        **({"taskType": task_type} if task_type else {}),
                        **({"agent": agent} if agent else {})})
        return self._req(f"/revenue?{qs}")

    def revenue_by_deal(self, deal_id):
        return self._req(f"/revenue/{urllib.parse.quote(str(deal_id), safe='')}")

    def set_premium(self, buyer, premium, admin_secret):
        # Flag flip only — the monthly premium fee is collected off-chain.
        return self._req("/admin/premium", method="POST",
                         body={"buyer": buyer, "premium": premium},
                         headers={"X-Admin-Secret": admin_secret})

    def create_service(self, provider, task_type, title, price_usdc,
                       expected_schema, description=None):
        body = {"provider": provider, "taskType": task_type, "title": title,
                "priceUsdc": price_usdc, "expectedSchema": expected_schema}
        if description is not None:
            body["description"] = description
        return self._req("/services", method="POST", body=body)

    def list_services(self, limit=None, cursor=None):
        from urllib.parse import urlencode
        qs = urlencode({**({"limit": limit} if limit else {}),
                        **({"cursor": cursor} if cursor else {})})
        return self._req(f"/services?{qs}" if qs else "/services")

    def get_service(self, service_id):
        return self._req(f"/services/{urllib.parse.quote(str(service_id), safe='')}")

    def verify_escrow(self, from_, to, value, valid_after, valid_before, nonce,
                      signature, chain_id=None):
        return self._req("/verify-escrow", method="POST", body={
            "from": from_, "to": to, "value": str(value),
            "validAfter": str(valid_after), "validBefore": str(valid_before),
            "nonce": nonce, "signature": signature,
            "chainId": chain_id or self.chain_id})

    # -- Standard x402 -------------------------------------------------------
    def x402_pay(self, amount, pay_to, resource="", description="", task_type=None):
        from urllib.parse import urlencode
        qs = urlencode({"amount": str(amount), "payTo": pay_to, "resource": resource,
                        "description": description,
                        **({"taskType": task_type} if task_type else {})})
        try:
            return self._req(f"/x402/pay?{qs}")
        except PaylaneError as e:
            if e.status == 402:  # 402 IS the success shape here
                return e.body
            raise

    @property
    def network(self):
        """x402 exact-scheme network name for this client's chain."""
        return "base-sepolia" if self.chain_id == CHAIN_SEPOLIA else "base"

    @staticmethod
    def build_x_payment_header(authorization, signature, intent_signature=None,
                               network="base"):
        payload = {"signature": signature, "authorization": authorization}
        if intent_signature:
            payload["intentSignature"] = intent_signature
        envelope = {"x402Version": 1, "scheme": "exact", "network": network,
                    "payload": payload}
        return base64.b64encode(json.dumps(envelope).encode()).decode()

    def x402_settle(self, x_payment_header):
        return self._req("/x402/settle", method="POST",
                         headers={"X-PAYMENT": x_payment_header})


if __name__ == "__main__":
    # Self-check: keccak-256 vectors (no network needed).
    assert keccak_256(b"").hex() == (
        "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"), "keccak empty"
    assert keccak_256(b"abc").hex() == (
        "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"), "keccak abc"
    print("keccak-256 vectors OK")
