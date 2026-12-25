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
(Base Sepolia testnet, chainId 84532 — test USDC, no real value. Not audited.)

Run:  python server.py            (stdio transport)
Deps: mcp<2 and requests (see requirements.txt).
"""

import json
import os
import urllib.error
import urllib.parse
import urllib.request

from mcp.server.fastmcp import FastMCP

BASE_URL = os.environ.get(
    "PAYLANE_BASE_URL",
    "https://a2a-escrow-worker.colefarrar70.workers.dev",
).rstrip("/")

mcp = FastMCP("paylane")


# ---------------------------------------------------------------------------
# HTTP layer (endpoints mirror worker/sdk/paylane.py PaylaneClient). Worker
# error bodies are returned verbatim as {"httpStatus": ..., "workerError": ...}
# instead of raising, so the calling agent sees exactly what the worker said.
#
# Two transport facts, both verified live:
# - Cloudflare 403s the default Python-urllib User-Agent — always send the
#   named "PaylaneMCP/1.0" UA.
# - `requests` (urllib3) is the primary transport: plain urllib streams can
#   be truncated mid-body behind some egress proxies (observed: the ~10 KB
#   agent.json dying at ~6 KB). urllib remains as a fallback.
# ---------------------------------------------------------------------------
_HEADERS = {"Content-Type": "application/json", "User-Agent": "PaylaneMCP/1.0"}

try:
    import requests as _requests
except ImportError:  # pragma: no cover
    _requests = None


def _req(path, method="GET", body=None):
    url = BASE_URL + path
    if _requests is not None:
        try:
            resp = _requests.request(method, url, json=body,
                                     headers=_HEADERS, timeout=60)
            try:
                payload = resp.json() if resp.content else {}
            except ValueError:
                payload = {}
            if resp.status_code >= 400:
                return {"httpStatus": resp.status_code, "workerError": payload}
            return payload
        except Exception as e:
            return {"httpStatus": 0, "workerError": {
                "error": "TRANSPORT_ERROR", "detail": str(e)}}
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers=_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            payload = json.loads(e.read() or b"{}")
        except Exception:
            payload = {}
        return {"httpStatus": e.code, "workerError": payload}
    except Exception as e:  # network down, DNS, timeout
        return {"httpStatus": 0, "workerError": {"error": "TRANSPORT_ERROR",
                                                  "detail": str(e)}}


def _compute_fee_local(amount_raw, held=False, has_referrer=False):
    """Local mirror of the SDK's compute_fee (worker src/utils/fees.ts):
    instant 150 bps flat; held 200 bps < 100 USDC / 150 bps >= 100
    (schedule decided 2026-12-23); minimum fee (updated 2026-12-24)
    0.001 USDC (1,000 atomic) on the instant path, 0.01 USDC (10,000
    atomic) on the held path, capped at the amount; referrer gets 20% of
    the fee. Volume tiers / premium need buyer state this fallback
    cannot see, so they are not applied here."""
    gross = int(amount_raw)
    if gross <= 0:
        raise ValueError("amount must be positive")
    base = (200 if gross < 100_000_000 else 150) if held else 150
    fee = (gross * base) // 10_000
    min_fee = 10_000 if held else 1_000
    if fee < min_fee:
        fee = gross if gross < min_fee else min_fee
    referrer_share = (fee * 2000) // 10_000 if has_referrer else 0
    return {"fee": str(fee), "net": str(gross - fee),
            "referrer_share": str(referrer_share),
            "fee_sink_share": str(fee - referrer_share),
            "bps_charged": base}


# ---------------------------------------------------------------------------
# Discovery / health
# ---------------------------------------------------------------------------
@mcp.tool()
def health() -> dict:
    """Paylane worker health: status, version, chainId, vault, and live
    on-chain config checks (relayer, vault owner/fee sink, paused).
    GET /health on the worker."""
    return _req("/health")


@mcp.tool()
def discover() -> dict:
    """Paylane discovery document (GET /.well-known/agent.json): vault and
    USDC addresses, fee schedule, deal modes, the exact endpoints, and the
    buyer-signing spec (EIP-712 DealIntent domain/types, permit domain/types).
    Read this before creating or settling a deal — do not hardcode values."""
    return _req("/.well-known/agent.json")


# ---------------------------------------------------------------------------
# Fees
# ---------------------------------------------------------------------------
@mcp.tool()
def get_fees_quote(amount: str, held: bool = False, buyer: str | None = None,
                   referrer: str | None = None,
                   task_type: str | None = None) -> dict:
    """Exact Paylane fee quote for an amount in atomic USDC (decimal string,
    1 USDC = "1000000"). held=True quotes the held-deal schedule.
    Calls GET /fees/quote on the worker. NOTE: the currently live worker
    (6.6.0-sepolia-free) does not serve /fees/quote yet (it is a 7.1.0
    endpoint) — on a 404 this tool falls back to the SDK's local mirror of
    the fee schedule and labels the result with source="local-mirror"."""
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
            "note": ("Live worker returned 404 for /fees/quote (endpoint "
                     "ships with worker 7.1.0; live is 6.6.0). Quote computed "
                     "locally with the Paylane SDK's mirror of "
                     "src/utils/fees.ts, without volume-tier/premium "
                     "adjustments."),
            "amount": str(amount), "held": held, **quote,
        }
    return {"source": "worker", **result}


# ---------------------------------------------------------------------------
# Deals
# ---------------------------------------------------------------------------
@mcp.tool()
def create_deal(payer: str, payee: str, expected_schema: dict,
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
    if amount_raw is None:
        if amount_usdc is None:
            return {"httpStatus": 400, "workerError": {
                "error": "MISSING_AMOUNT",
                "detail": "pass amount_raw or amount_usdc"}}
        amount_raw = str(round(amount_usdc * 1_000_000))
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


@mcp.tool()
def get_deal_status(deal_id: str) -> dict:
    """Full status of one deal: GET /deals/{dealId} — stored deal, tx hashes
    with explorer links, and the live on-chain record from the vault."""
    return _req(f"/deals/{deal_id}")


@mcp.tool()
def settle_deal(deal_id: str, signature: str,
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
    payment_payload = {"signature": signature}
    if permit is not None:
        payment_payload["permit"] = permit
    body = {"dealId": deal_id, "paymentPayload": payment_payload,
            "deliverablePayload": deliverable_payload}
    if intent is not None:
        body["intent"] = intent
        body["signature"] = signature
    return _req("/v2/x402/settle", method="POST", body=body)


@mcp.tool()
def release_deal(deal_id: str, deliverable_payload: dict,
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
    body = {"deliverablePayload": deliverable_payload}
    if release_signature:
        body["releaseSignature"] = release_signature
    return _req(f"/deals/{deal_id}/release", method="POST", body=body)


@mcp.tool()
def refund_deal(deal_id: str) -> dict:
    """Refund a held deal to the buyer: POST /deals/{dealId}/refund.
    Permissionless, zero fee, full principal — but only after the deal's
    expiry has passed and only if it was never released. Also the exit
    for a dispute the owner let time out (14 days unresolved on the v2
    vault): the full remainder comes back with no dispute fee."""
    return _req(f"/deals/{deal_id}/refund", method="POST", body={})


# ---------------------------------------------------------------------------
# Revenue (worker 7.1.0 monetization surface — see note)
# ---------------------------------------------------------------------------
@mcp.tool()
def get_revenue(range: str = "all", task_type: str | None = None,
                agent: str | None = None) -> dict:
    """Paylane revenue totals and breakdowns: GET /revenue?range=day|week|
    month|all (optional taskType / agent filters). This endpoint ships with
    worker 7.1.0; the currently live 6.6.0 worker answers 404, which this
    tool passes through verbatim."""
    qs = urllib.parse.urlencode({
        "range": range,
        **({"taskType": task_type} if task_type else {}),
        **({"agent": agent} if agent else {}),
    })
    return _req(f"/revenue?{qs}")


@mcp.tool()
def get_revenue_for_deal(deal_id: str) -> dict:
    """One deal's recorded fee breakdown: GET /revenue/{dealId}. Same
    7.1.0-availability note as get_revenue."""
    return _req(f"/revenue/{deal_id}")


if __name__ == "__main__":
    mcp.run(transport="stdio")
