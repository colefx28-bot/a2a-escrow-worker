# paylane-vercel-ai

Vercel AI SDK tools for [Paylane](https://pay-lane.com) ([discovery doc](https://a2a-escrow-worker.colefarrar70.workers.dev/.well-known/agent.json)) —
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
# Not on npm yet. Build it from this repo, then install the folder in your project:
git clone https://github.com/colefx28-bot/a2a-escrow-worker
cd a2a-escrow-worker/integrations/vercel-ai && npm install && npm run build
cd /path/to/your-project && npm install /path/to/a2a-escrow-worker/integrations/vercel-ai ai zod viem
```

Requires `ai` ^7 (tools use `inputSchema`), `zod` ^4, `viem` ^2.

## Quickstart

```ts
import { generateText } from 'ai';
import { paylaneTools, privateKeySignerFromEnv } from 'paylane-vercel-ai';

// Key comes from PAYLANE_PRIVATE_KEY in the environment of YOUR machine —
// never hardcode it, never put it in a prompt. The model never sees it.
const tools = paylaneTools({ signer: privateKeySignerFromEnv() });

const result = await generateText({
  model, // your model
  tools,
  prompt: 'Pay 0xProvider… 2.50 USDC for a report matching {"type":"object",...}',
});
```

Tools: `paylane_quote_fees`, `paylane_create_deal`, `paylane_settle_deal`,
`paylane_release_deal`, `paylane_refund_deal`, `paylane_get_deal`,
`paylane_health`, `paylane_discover` (agent.json, A2A agent card, ERC-8004
registration, agentId 1242894).

Flow: create (payee, `amountUsdc: "2.50"`, `expectedSchema`, optional
`mode: "held"` — escrow at any amount; instant is under 25 USDC only) →
settle (signs the DealIntent locally; instant validates the deliverable then
pays, held funds the vault) → release held deals after validation, or refund
after expiry (permissionless, zero fee, full principal).

Every tool returns a JSON object. Worker rejections come back as
`{ ok: false, status: 422, error: "DELIVERABLE_SCHEMA_MISMATCH", ... }`
instead of throwing, so the agent can react.

## Signing options

| Signer | Use |
|---|---|
| `privateKeySignerFromEnv()` | Key from `PAYLANE_PRIVATE_KEY` env var. Dedicated capped wallet only. |
| `callbackSigner(address, fn)` | `fn(typedData) -> 0x signature`. KMS/HSM/smart-account (ERC-1271) — key never enters the process. |
| `accountSigner(viemAccount)` | Any viem `PrivateKeyAccount` your host app already manages. |
| none | Read/create-only. Settle/release need a pre-signed `signature` (+ exact `intent`) from your host app. |

EIP-712 domain: `A2AEscrowMonopolyEngine` v6, verifyingContract = vault
(mainnet v1 `0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d`). The signed intent
carries the mode (0 instant / 1 held) and delivery window — a signature for
one path is invalid on the other. `dealIntentTypedData()` /
`releaseApprovalTypedData()` are exported for external signing.

## Fees

Charged only at settlement/release. Refunds are free, full principal.

- Instant: **1.5% flat** (minimum fee 0.001 USDC)
- Held: **2% under 100 USDC, 1.5% at/above** (minimum fee 0.01 USDC)
- Never more than the deal amount.

## Testnet

The live worker settles Base mainnet only. For Base Sepolia contract testing,
construct the client explicitly (signing domain follows):

```ts
import { PaylaneClient, paylaneTools, CHAIN_SEPOLIA } from 'paylane-vercel-ai';
const tools = paylaneTools({ client: new PaylaneClient({ chainId: CHAIN_SEPOLIA }), signer });
```

## Development

```bash
npm install
npm test        # mocked fetch, no network
npm run build   # dist/ with types
```

MIT. Part of the Paylane worker repo: `integrations/vercel-ai`.
