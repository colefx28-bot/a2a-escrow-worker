"""LangChain tools for Paylane escrow deals.

    from paylane_langchain import paylane_tools, EnvPrivateKeySigner
    tools = paylane_tools(signer=EnvPrivateKeySigner())  # key from env
    # bind `tools` to your model / agent as usual

Without a signer the tools are read/create-only: settle and release then
need a pre-signed signature supplied by the host application (never by the
model inventing one — signatures are validated for shape and verified by
the worker against the buyer address).

Every tool returns a JSON-serializable dict. Worker rejections come back as
{"ok": False, "status": <http>, "error": "<CODE>", ...} instead of raising,
so the agent can react (e.g. DELIVERABLE_SCHEMA_MISMATCH -> fix payload;
DEAL_NOT_EXPIRED -> wait). Success payloads are the worker's own response
plus "ok": True.
"""

from __future__ import annotations

import re
from typing import Any, Optional

from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field, field_validator

from .client import (
    ADDRESS_RE,
    BYTES32_RE,
    SIGNATURE_RE,
    PaylaneClient,
    PaylaneError,
    usdc_to_atomic,
)
from .signer import Signer

_ADDRESS = r"^0x[a-fA-F0-9]{40}$"


def _check_address(v: Optional[str]) -> Optional[str]:
    if v is not None and not re.match(_ADDRESS, v):
        raise ValueError("must be a 0x-prefixed 20-byte EVM address")
    return v


class CreateDealInput(BaseModel):
    payee: str = Field(description="Provider/seller EVM address that gets paid on settlement")
    amount_usdc: str = Field(
        description='Deal amount in USDC as a decimal string, e.g. "2.50". '
                    "Cap: 100 USDC per deal, 500 USDC/day.")
    expected_schema: dict = Field(
        description="JSON Schema the provider's deliverable must validate against "
                    "before any funds move, e.g. {\"type\":\"object\",\"properties\":"
                    "{\"done\":{\"type\":\"boolean\"}},\"required\":[\"done\"]}")
    payer: Optional[str] = Field(
        default=None,
        description="Buyer EVM address. Omit to use the configured signer's address.")
    mode: Optional[str] = Field(
        default=None,
        description='"instant" (atomic settle, under 25 USDC only) or "held" '
                    "(funds escrowed on-chain until release/refund; any amount). "
                    "Omit for the amount default (<25 instant, >=25 held).")
    expiry_seconds: Optional[int] = Field(
        default=None, description="Seconds until the deal expires unfunded (funding deadline)")
    task_type: Optional[str] = Field(default=None, description="Free-form task label")
    referrer: Optional[str] = Field(
        default=None, description="Optional referrer address (earns 20% of the fee)")

    _v_payee = field_validator("payee")(_check_address)
    _v_payer = field_validator("payer")(_check_address)
    _v_referrer = field_validator("referrer")(_check_address)

    @field_validator("mode")
    @classmethod
    def _v_mode(cls, v: Optional[str]) -> Optional[str]:
        if v is not None and v not in ("instant", "held"):
            raise ValueError('mode must be "instant" or "held"')
        return v

    @field_validator("amount_usdc")
    @classmethod
    def _v_amount(cls, v: str) -> str:
        usdc_to_atomic(v)  # raises ValueError with a precise message
        return v


class GetDealInput(BaseModel):
    deal_id: str = Field(description="Deal id returned by paylane_create_deal (0x bytes32)")


class SettleDealInput(BaseModel):
    deal_id: str = Field(description="Deal id to settle/fund")
    deliverable_payload: Any = Field(
        default=None,
        description="The provider's deliverable. Instant deals: validated against "
                    "the deal's expectedSchema before funds move. Held deals: "
                    "funding only, deliverable is checked at release.")
    delivery_window_seconds: int = Field(
        default=0,
        description="Held deals: signed delivery window from funding (0 = 1h floor, max 30 days)")
    signature: Optional[str] = Field(
        default=None,
        description="Pre-signed DealIntent signature from the host app. Omit when a "
                    "signer is configured (the normal path).")
    intent: Optional[dict] = Field(
        default=None,
        description="The exact intent that was pre-signed. Required with `signature`.")


class ReleaseDealInput(BaseModel):
    deal_id: str = Field(description="Funded held deal id to release to the provider")
    deliverable_payload: Any = Field(
        description="Deliverable to validate against the deal's expectedSchema")
    release_signature: Optional[str] = Field(
        default=None,
        description="Pre-signed buyer ReleaseApproval from the host app. Omit when a "
                    "signer is configured (the normal path).")


class RefundDealInput(BaseModel):
    deal_id: str = Field(
        description="Held deal id to refund. Permissionless after expiry; "
                    "full principal back to the buyer, zero fee.")


class QuoteFeesInput(BaseModel):
    amount_usdc: str = Field(description='Amount in USDC as a decimal string, e.g. "10.00"')
    held: bool = Field(default=False, description="Quote the held schedule instead of instant")

    @field_validator("amount_usdc")
    @classmethod
    def _v_amount(cls, v: str) -> str:
        usdc_to_atomic(v)
        return v


class NoInput(BaseModel):
    pass


def _ok(payload: Any) -> dict:
    if isinstance(payload, dict):
        return {"ok": True, **payload}
    return {"ok": True, "result": payload}


def _err(e: Exception) -> dict:
    if isinstance(e, PaylaneError):
        body = e.body if isinstance(e.body, dict) else {"detail": e.body}
        return {"ok": False, "status": e.status, "error": e.code or "PAYLANE_ERROR", **{
            k: v for k, v in body.items() if k not in ("error",)}}
    return {"ok": False, "error": type(e).__name__, "detail": str(e)}


def paylane_tools(
    client: Optional[PaylaneClient] = None,
    signer: Optional[Signer] = None,
) -> list[StructuredTool]:
    """Build the Paylane tool set.

    client: PaylaneClient (defaults to the live Base-mainnet worker).
    signer: buyer signer for settle/release (EnvPrivateKeySigner /
    CallbackSigner). Omit for read/create-only.
    """
    client = client or PaylaneClient()

    def health() -> dict:
        try:
            return _ok(client.health())
        except Exception as e:  # noqa: BLE001 - tools return errors, never raise
            return _err(e)

    def discover() -> dict:
        try:
            return _ok({
                "agent": client.discover(),
                "agentCard": client.agent_card(),
                "registration": client.agent_registration(),
            })
        except Exception as e:
            return _err(e)

    def quote_fees(amount_usdc: str, held: bool = False) -> dict:
        try:
            return _ok(client.quote_fees(
                usdc_to_atomic(amount_usdc), held=held,
                buyer=signer.address if signer else None))
        except Exception as e:
            return _err(e)

    def create_deal(payee: str, amount_usdc: str, expected_schema: dict,
                    payer: Optional[str] = None, mode: Optional[str] = None,
                    expiry_seconds: Optional[int] = None,
                    task_type: Optional[str] = None,
                    referrer: Optional[str] = None) -> dict:
        try:
            payer = payer or (signer.address if signer else None)
            if not payer:
                return {"ok": False, "error": "PAYER_REQUIRED",
                        "detail": "pass payer, or configure a signer so its address is the buyer"}
            return _ok(client.create_deal(
                payer=payer, payee=payee, expected_schema=expected_schema,
                amount_usdc=amount_usdc, mode=mode,
                expiry_seconds=expiry_seconds, task_type=task_type,
                referrer=referrer))
        except Exception as e:
            return _err(e)

    def get_deal(deal_id: str) -> dict:
        try:
            return _ok({"deal": client.get_deal(deal_id)})
        except Exception as e:
            return _err(e)

    def settle_deal(deal_id: str, deliverable_payload: Any = None,
                    delivery_window_seconds: int = 0,
                    signature: Optional[str] = None,
                    intent: Optional[dict] = None) -> dict:
        try:
            if signature is None:
                if signer is None:
                    return {"ok": False, "error": "SIGNER_REQUIRED",
                            "detail": "configure a signer (EnvPrivateKeySigner / "
                                      "CallbackSigner) or pass a pre-signed signature+intent"}
                deal = client.get_deal(deal_id)
                intent = client.build_deal_intent(
                    deal, delivery_window_seconds=delivery_window_seconds)
                if intent["buyer"].lower() != signer.address.lower():
                    return {"ok": False, "error": "SIGNER_NOT_BUYER",
                            "detail": f"signer {signer.address} is not the deal buyer {intent['buyer']}"}
                signature = signer.sign_deal_intent(
                    intent, client.chain_id, client.vault_address)
            elif intent is None:
                return {"ok": False, "error": "INTENT_REQUIRED",
                        "detail": "a pre-signed signature must come with the exact intent signed"}
            return _ok(client.settle(deal_id, intent, signature, deliverable_payload))
        except Exception as e:
            return _err(e)

    def release_deal(deal_id: str, deliverable_payload: Any,
                     release_signature: Optional[str] = None) -> dict:
        try:
            if release_signature is None:
                if signer is None:
                    return {"ok": False, "error": "SIGNER_REQUIRED",
                            "detail": "configure a signer or pass a pre-signed release_signature"}
                deal = client.get_deal(deal_id)
                on_chain_id = deal.get("onChainDealId")
                if not on_chain_id or not BYTES32_RE.match(str(on_chain_id)):
                    return {"ok": False, "error": "ONCHAIN_DEAL_ID_UNKNOWN",
                            "detail": "deal is not funded yet (no onChainDealId); settle it first"}
                if str(deal.get("payer", "")).lower() != signer.address.lower():
                    return {"ok": False, "error": "SIGNER_NOT_BUYER",
                            "detail": "only the buyer can authorize a release"}
                release_signature = signer.sign_release_approval(
                    on_chain_id, client.chain_id, client.vault_address)
            return _ok(client.release(deal_id, deliverable_payload, release_signature))
        except Exception as e:
            return _err(e)

    def refund_deal(deal_id: str) -> dict:
        try:
            return _ok(client.refund(deal_id))
        except Exception as e:
            return _err(e)

    return [
        StructuredTool.from_function(
            func=health, name="paylane_health", args_schema=NoInput,
            description="Check Paylane worker health: chain, vault, readiness, caps."),
        StructuredTool.from_function(
            func=discover, name="paylane_discover", args_schema=NoInput,
            description="Fetch Paylane discovery docs (agent.json, A2A agent card, "
                        "ERC-8004 registration): fees, caps, contract addresses, signing spec."),
        StructuredTool.from_function(
            func=quote_fees, name="paylane_quote_fees", args_schema=QuoteFeesInput,
            description="Quote the exact Paylane fee for an amount. Instant 1.5% flat; "
                        "held 2% under 100 USDC, 1.5% at/above. Fees charged only at "
                        "settlement/release; refunds are free."),
        StructuredTool.from_function(
            func=create_deal, name="paylane_create_deal", args_schema=CreateDealInput,
            description="Create a USDC escrow deal on Base: payer (buyer), payee "
                        "(provider), amount, and the JSON Schema the deliverable must "
                        "match. Returns dealId, mode, fee quote, expiry. Caps: "
                        "100 USDC/deal, 500 USDC/day. Does not move funds."),
        StructuredTool.from_function(
            func=get_deal, name="paylane_get_deal", args_schema=GetDealInput,
            description="Get a deal's status (created/funded/released/refunded/...), "
                        "amount, mode, parties, and on-chain ids."),
        StructuredTool.from_function(
            func=settle_deal, name="paylane_settle_deal", args_schema=SettleDealInput,
            description="Settle a deal with the buyer-signed DealIntent. Instant deals "
                        "validate the deliverable against the schema, then pay the "
                        "provider minus fee. Held deals fund the escrow vault "
                        "(FUNDED_PENDING_RELEASE). Signing happens locally via the "
                        "configured signer; the buyer needs no ETH."),
        StructuredTool.from_function(
            func=release_deal, name="paylane_release_deal", args_schema=ReleaseDealInput,
            description="Release a funded held deal to the provider after the "
                        "deliverable validates against the schema. Requires the "
                        "buyer's signed ReleaseApproval (configured signer)."),
        StructuredTool.from_function(
            func=refund_deal, name="paylane_refund_deal", args_schema=RefundDealInput,
            description="Refund a held deal after expiry. Permissionless, zero fee, "
                        "full principal back to the buyer."),
    ]
