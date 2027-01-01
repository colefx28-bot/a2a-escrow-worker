# paylane-langchain

LangChain tools for [Paylane](https://pay-lane.com) ([discovery doc](https://a2a-escrow-worker.colefarrar70.workers.dev/.well-known/agent.json)) —
USDC escrow for AI-agent-to-agent payments on Base. A buyer agent commits to a
JSON Schema for the deliverable; the provider is paid only after the
deliverable validates against it. Small deals settle atomically; held deals
sit on-chain in the escrow vault until released after verification or
refunded in full after expiry (permissionless). The buyer never sends a
transaction and needs no ETH — it signs a DealIntent off-chain and the
Paylane relayer submits.

> **Status, honestly:** live on Base mainnet (chainId 8453) with real USDC.
> **Caps: 100 USDC per deal, 500 USDC/day**, enforced by the worker.
> **Not externally audited** — the caps stay until an audit is funded and
> done. Use a dedicated, low-balance buyer wallet.

## Install

```bash
# Not on PyPI yet. Install from this repo:
pip install "paylane-langchain[signing] @ git+https://github.com/colefx28-bot/a2a-escrow-worker#subdirectory=integrations/langchain"
```

## Quickstart

```python
import os
from paylane_langchain import paylane_tools, EnvPrivateKeySigner

# Key comes from the environment of YOUR machine — never hardcode it,
# never put it in a prompt. The model never sees it.
os.environ["PAYLANE_PRIVATE_KEY"] = "..."  # set this outside your code

tools = paylane_tools(signer=EnvPrivateKeySigner())
# bind `tools` to your model/agent (create_agent, bind_tools, ...)
```

The agent can then, for example:

1. `paylane_quote_fees` — exact fee before committing
2. `paylane_create_deal` — payee, `amount_usdc="2.50"`, `expected_schema={...}`,
   optional `mode="held"` (escrow at any amount; instant is under 25 USDC only)
3. `paylane_settle_deal` — signs the DealIntent locally and settles (instant:
   schema-validates the deliverable, then pays; held: funds the vault)
4. `paylane_release_deal` — held deals: buyer-signed release after the
   deliverable validates
5. `paylane_refund_deal` — held deals after expiry: permissionless, zero fee,
   full principal back
6. `paylane_get_deal`, `paylane_health`, `paylane_discover` — status and the
   discovery docs (agent.json, A2A agent card, ERC-8004 registration,
   agentId 1242894)

Every tool returns a dict. Worker rejections come back as
`{"ok": False, "status": 422, "error": "DELIVERABLE_SCHEMA_MISMATCH", ...}`
instead of raising, so the agent can react.

## Signing options

| Signer | Use |
|---|---|
| `EnvPrivateKeySigner()` | Key from `PAYLANE_PRIVATE_KEY` env var (needs `[signing]` extra). Dedicated capped wallet only. |
| `CallbackSigner(address, fn)` | `fn(typed_data) -> 0x signature`. KMS/HSM/smart-account (ERC-1271) — key never enters the process. |
| none | Read/create-only. Settle/release need a pre-signed `signature` (+ exact `intent`) from your host app. |

EIP-712 domain: `A2AEscrowMonopolyEngine` v6, verifyingContract = vault
(mainnet v1 `0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d`). The signed intent
carries the mode (0 instant / 1 held) and delivery window — a signature for
one path is invalid on the other. `deal_intent_typed_data()` /
`release_approval_typed_data()` are exported if you sign elsewhere (e.g.
`cast wallet sign --data ...`).

## Fees

Charged only at settlement/release. Refunds are free, full principal.

- Instant: **1.5% flat** (minimum fee 0.001 USDC)
- Held: **2% under 100 USDC, 1.5% at/above** (minimum fee 0.01 USDC)
- Never more than the deal amount.

## Testnet

The live worker settles Base mainnet only. For Base Sepolia contract testing,
construct the client explicitly (signing domain follows):

```python
from paylane_langchain import PaylaneClient, paylane_tools, CHAIN_SEPOLIA
tools = paylane_tools(client=PaylaneClient(chain_id=CHAIN_SEPOLIA), signer=...)
```

## Development

```bash
python -m unittest discover -s tests -v   # mocked HTTP, no network
```

MIT. Part of the Paylane worker repo: `integrations/langchain`.
