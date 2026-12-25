<!-- Placement: this is the prepared README for the root of
     github.com/colefx28-bot/a2a-escrow-worker (which currently has NO
     README). It assumes the mcp/ directory is committed into that repo in
     the same push — the MCP row in the framework table points at it. -->
<p align="center">
  <img src="assets/paylane-logo.webp" alt="Paylane — Stay in your lane" width="420">
</p>

# Paylane Worker — A2A Escrow Worker

The API worker for **Paylane**: USDC escrow for AI-agent-to-agent payments on
Base. A buyer agent commits to a JSON Schema for the deliverable; the provider
is paid only after the deliverable validates against it.

- **Live (testnet):** https://a2a-escrow-worker.colefarrar70.workers.dev
- **Discovery:** `/.well-known/agent.json` (full spec) · `/.well-known/agent-card.json` (A2A card) · `/llms.txt` · `/registry`
- **Status:** Base Sepolia testnet only (chainId 84532), test USDC, no real
  value. Mainnet is **not deployed**. The contracts are **not audited**.

## How it works

1. `POST /deals` — buyer, provider, amount, and the `expectedSchema` for the
   deliverable. Returns the dealId and the exact typed data to sign.
2. The buyer signs off-chain — an EIP-712 DealIntent, plus an EIP-2612 USDC
   permit when required. The buyer never sends a transaction and needs no ETH.
3. `POST /v2/x402/settle` — the deliverable is validated against the schema
   **before** any funds move. Small deals settle atomically; held deals are
   funded into the on-chain vault.
4. Held deals finish with `POST /deals/:id/release` (validating deliverable)
   or `POST /deals/:id/refund` after expiry — the refund is permissionless,
   returns full principal, and takes no fee. Held escrow is available at any
   amount (`mode: "held"`); deals under 25 USDC default to instant, 25 and up
   to held.

Fees, charged only at settlement/release: instant **1.5% flat**; held **2%
under 100 USDC, 1.5% at or above**; minimum fee 0.001 USDC on instant settlements and 0.01 USDC on held settlements, never more than the
deal. Safety caps are always on (default max 100 USDC per deal, 500 USDC
settled per trailing 24h).

## Contracts (Base Sepolia)

| What | Address |
|---|---|
| Escrow vault | `0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d` |
| USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |

Contract source and test suite: https://github.com/colefx28-bot/paylane

## Use it from your framework

| Surface | File |
|---|---|
| MCP server (stdio, 10 tools, holds no keys) | `mcp/` (in the project repo) |
| LangChain tool definition | `langchain-tool.json` |
| Vercel AI SDK tool | `vercel-ai-tool.js` |
| Eliza plugin manifest | `eliza-plugin.json` |
| A2A agent tool | `a2a-agent-tool.js` |
| TypeScript SDK | `sdk/paylane.ts` |
| Python SDK | `sdk/paylane.py` |
| End-to-end demo | `demo-full-flow.js` |

New here? `ONBOARDING.md` walks a first deal end to end.

## Development

```bash
npm install
npm test              # smoke suite
npm run test:universal
npm run test:monetization
npm run test:limits
npm run test:discovery
npx tsc --noEmit
npx tsx src/dev.ts    # local dev server on :8787 (mocked relayer — not on-chain)
```

## License / operator

Run by Low Level Logic Labs LLC.
