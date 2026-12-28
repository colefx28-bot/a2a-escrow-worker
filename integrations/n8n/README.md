# n8n-nodes-paylane

n8n community node for [Paylane](https://pay-lane.com) — USDC escrow for
AI-agent payments on Base. The buyer commits to a JSON Schema for the
deliverable; the provider is paid only after the deliverable validates
against it. No valid output, no release; no delivery means a free,
permissionless full-principal refund.

**Status:** production worker is live on Base mainnet (chain 8453).
Caps **100 USDC/deal, 500 USDC/day**, worker-enforced. **Not externally
audited** — caps stay until an audit is funded and done. Fees: instant
1.5% flat (instant mode is for deals under 25 USDC); held 2% under
100 USDC, 1.5% at/above; refunds free, full principal.

## Install

In n8n: **Settings → Community Nodes → Install** `n8n-nodes-paylane`
(self-hosted n8n; community nodes are not available on n8n Cloud unless
verified). Or manually:

```bash
cd ~/.n8n/nodes && npm install n8n-nodes-paylane
```

> Not yet published to npm — see "Publishing" below. Until then, build
> from this repo and install the tarball / link the folder.

## Auth: none

The Paylane API is keyless, so this node has **no credentials**. That is
deliberate: creating a deal returns the exact EIP-712 typed data for the
buyer to sign wherever they hold their key. This node never sees a
private key, so it can create deals and read state/receipts, but it
cannot settle or release — those steps need the buyer's signature from
your agent/host app (see the LangChain / Vercel AI wrappers in
[`../`](../) for full signing flows).

## Operations

| Operation | API | Notes |
|---|---|---|
| Create Deal | `POST /deals` | Payer, payee, amount (USDC), expected JSON Schema, mode, expiry. Returns `dealId` + signing payloads. |
| Get Receipt | `GET /deals/:id/receipt` | Validation receipt (schema/deliverable hashes, settlement tx). 409 `RECEIPT_NOT_AVAILABLE` until settled/released. |
| Get Deal | `GET /deals/:id` | Current deal state. |
| Quote Fees | `GET /fees/quote` | Exact fee + provider net before you commit. |
| Health | `GET /health` | Assert `ready === true`, not just HTTP 200. |

Typical flow: **Quote Fees → Create Deal → (buyer signs + settles in
your agent) → poll Get Deal / Get Receipt** to trigger downstream steps
on a schema-validated settlement.

## Sandbox (Sepolia)

There is **no hosted Paylane testnet endpoint** — production settles
mainnet only. For test money, run your own worker against the Base
Sepolia vaults and set this node's **Base URL** to it. Setup:
https://pay-lane.com/#sandbox

## Development

```bash
npm install
npm test        # client unit tests, mocked HTTP, no network
npm run build   # tsc → dist/ (+ icon)
```

## Publishing (owner steps — not done yet)

Name `n8n-nodes-paylane` checked unclaimed on npm 2026-12-27 (registry
404) — recheck at publish time.

1. Create/verify an npm account (2FA).
2. `cd integrations/n8n && npm install && npm test && npm run build`
3. `npm publish --access public` (`prepublishOnly` rebuilds + tests).
4. Optionally submit for n8n verification (required for n8n Cloud):
   https://docs.n8n.io/integrations/creating-nodes/deploy/submit-community-nodes/

MIT licensed. Core worker/contracts are proprietary; this wrapper is MIT.
