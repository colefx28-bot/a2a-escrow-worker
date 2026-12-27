"""Buyer signing for Paylane deals — runs ONLY on the caller's machine.

The buyer never sends a transaction and needs no ETH: it signs an EIP-712
DealIntent (and, for held releases, a ReleaseApproval) off-chain, and the
Paylane relayer submits. That signature is a payment authorization, so the
key behind it is treated accordingly:

  * NEVER hardcode a private key in code, prompts, or tool arguments. The
    LLM must never see the key — tools take a signer object constructed by
    the host application, outside the model's reach.
  * EnvPrivateKeySigner reads the key from an environment variable on the
    user's own machine (default PAYLANE_PRIVATE_KEY). Use a dedicated,
    low-balance buyer wallet: caps are 100 USDC/deal, 500 USDC/day.
  * CallbackSigner delegates to any external signer (HSM, KMS, smart
    account / ERC-1271 wallet, hardware wallet bridge): it receives the
    full EIP-712 typed-data dict and must return a 65-byte 0x signature.
  * No signer configured = read/create-only tools; settle/release then
    require a pre-signed signature passed explicitly by the host app.
"""

from __future__ import annotations

import os
from typing import Callable, Optional, Protocol, runtime_checkable

DOMAIN_NAME = "A2AEscrowMonopolyEngine"
DOMAIN_VERSION = "6"

DEAL_INTENT_TYPES = {
    "DealIntent": [
        {"name": "buyer", "type": "address"},
        {"name": "provider", "type": "address"},
        {"name": "amount", "type": "uint256"},
        {"name": "nonce", "type": "bytes32"},
        {"name": "expiry", "type": "uint64"},
        {"name": "mode", "type": "uint8"},
        {"name": "deliveryWindow", "type": "uint64"},
    ]
}

RELEASE_APPROVAL_TYPES = {
    "ReleaseApproval": [{"name": "dealId", "type": "bytes32"}]
}


def escrow_domain(chain_id: int, vault_address: str) -> dict:
    return {
        "name": DOMAIN_NAME,
        "version": DOMAIN_VERSION,
        "chainId": chain_id,
        "verifyingContract": vault_address,
    }


def deal_intent_typed_data(intent: dict, chain_id: int, vault_address: str) -> dict:
    """Full EIP-712 typed data for a DealIntent (eth_account / cast shape)."""
    return {
        "domain": escrow_domain(chain_id, vault_address),
        "types": DEAL_INTENT_TYPES,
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


def release_approval_typed_data(on_chain_deal_id: str, chain_id: int,
                                vault_address: str) -> dict:
    return {
        "domain": escrow_domain(chain_id, vault_address),
        "types": RELEASE_APPROVAL_TYPES,
        "primaryType": "ReleaseApproval",
        "message": {"dealId": on_chain_deal_id},
    }


@runtime_checkable
class Signer(Protocol):
    """Anything that can authorize Paylane payments for one buyer address."""

    @property
    def address(self) -> str: ...

    def sign_deal_intent(self, intent: dict, chain_id: int, vault_address: str) -> str: ...

    def sign_release_approval(self, on_chain_deal_id: str, chain_id: int,
                              vault_address: str) -> str: ...


def _normalize_sig(sig: str) -> str:
    sig = sig if sig.startswith("0x") else "0x" + sig
    if len(sig) != 132:
        raise ValueError("signer returned a signature that is not 65 bytes")
    return sig


class CallbackSigner:
    """Delegate signing to a host-provided callback.

    callback(typed_data: dict) -> 0x signature. Use for KMS/HSM/smart
    accounts: the key never enters this process at all.
    """

    def __init__(self, address: str, callback: Callable[[dict], str]):
        self._address = address
        self._callback = callback

    @property
    def address(self) -> str:
        return self._address

    def sign_deal_intent(self, intent: dict, chain_id: int, vault_address: str) -> str:
        return _normalize_sig(self._callback(
            deal_intent_typed_data(intent, chain_id, vault_address)))

    def sign_release_approval(self, on_chain_deal_id: str, chain_id: int,
                              vault_address: str) -> str:
        return _normalize_sig(self._callback(
            release_approval_typed_data(on_chain_deal_id, chain_id, vault_address)))


class EnvPrivateKeySigner:
    """Sign with a private key read from an environment variable.

    The key is read once at construction, kept in memory only, and never
    logged or returned. Requires eth-account (`pip install
    'paylane-langchain[signing]'`). For anything beyond a capped,
    dedicated buyer wallet, prefer CallbackSigner with a KMS/HSM.
    """

    def __init__(self, env_var: str = "PAYLANE_PRIVATE_KEY",
                 private_key: Optional[str] = None):
        # private_key is accepted for tests / secret-manager injection by
        # the HOST app — never pass it from model output or a prompt.
        key = private_key if private_key is not None else os.environ.get(env_var)
        if not key:
            raise ValueError(
                f"no private key: set {env_var} in the environment of the "
                "machine running the agent (never hardcode it, never put it "
                "in a prompt)")
        try:
            from eth_account import Account
        except ImportError as e:
            raise RuntimeError(
                "EnvPrivateKeySigner needs eth-account: "
                "pip install 'paylane-langchain[signing]'") from e
        self._account = Account.from_key(key)

    @property
    def address(self) -> str:
        return self._account.address

    def _sign(self, typed_data: dict) -> str:
        from eth_account.messages import encode_typed_data
        encoded = encode_typed_data(full_message=typed_data)
        return _normalize_sig(self._account.sign_message(encoded).signature.hex())

    def sign_deal_intent(self, intent: dict, chain_id: int, vault_address: str) -> str:
        return self._sign(deal_intent_typed_data(intent, chain_id, vault_address))

    def sign_release_approval(self, on_chain_deal_id: str, chain_id: int,
                              vault_address: str) -> str:
        return self._sign(release_approval_typed_data(
            on_chain_deal_id, chain_id, vault_address))
