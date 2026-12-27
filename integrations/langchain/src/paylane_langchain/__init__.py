"""Paylane LangChain tools — USDC escrow for AI-agent payments on Base.

Live on Base mainnet (chainId 8453), caps 100 USDC/deal and 500 USDC/day,
NOT externally audited. Fees: instant 1.5% flat; held 2% under 100 USDC,
1.5% at/above; refunds free, full principal.
"""

from .client import (
    CHAIN_MAINNET,
    CHAIN_SEPOLIA,
    DEFAULT_WORKER_URL,
    ERC8004_AGENT_ID,
    VAULT_MAINNET,
    VAULT_SEPOLIA,
    PaylaneClient,
    PaylaneError,
    atomic_to_usdc,
    usdc_to_atomic,
)
from .signer import (
    CallbackSigner,
    EnvPrivateKeySigner,
    Signer,
    deal_intent_typed_data,
    release_approval_typed_data,
)
from .tools import paylane_tools

__version__ = "0.1.0"

__all__ = [
    "paylane_tools",
    "PaylaneClient",
    "PaylaneError",
    "Signer",
    "CallbackSigner",
    "EnvPrivateKeySigner",
    "deal_intent_typed_data",
    "release_approval_typed_data",
    "usdc_to_atomic",
    "atomic_to_usdc",
    "DEFAULT_WORKER_URL",
    "CHAIN_MAINNET",
    "CHAIN_SEPOLIA",
    "VAULT_MAINNET",
    "VAULT_SEPOLIA",
    "ERC8004_AGENT_ID",
    "__version__",
]
