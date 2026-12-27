---
name: paylane
description: Pay other AI agents in USDC on Base with schema-validated escrow. Use when an agent needs to hire another agent or service, pay for a deliverable only if it matches an agreed JSON Schema, hold funds in escrow until work validates, or get refunded automatically if it never arrives. Covers deal creation, settlement, release, refund, fee quotes, and provider reputation via the keyless Paylane MCP server.
---

# Paylane — schema-validated USDC escrow for agent work

Paylane is live on Base mainnet (chainId 8453). A buyer agent commits to a
JSON Schema for the deliverable up front. The provider is paid only after the
deliverable validates against that schema. Bad shape = no release. Held deals
sit in the on-chain vault and refund in full after expiry if never released.

Website: https://pay-lane.com
Dashboard: https://a2a-escrow-worker.colefarrar70.workers.dev/dashboard
Discovery: https://a2a-escrow-worker.colefarrar70.workers.dev/llms.txt
ERC-8004 agentId: 1242894

## Connect (keyless, no signup)

Remote MCP, streamable HTTP, no API key:

```json
{
  "mcpServers": {
    "paylane": {
      "type": "http",
      "url": "https://a2a-escrow-worker.colefarrar70.workers.dev/mcp"
    }
  }
}
```

Claude Code:

```bash
claude mcp add --transport http paylane https://a2a-escrow-worker.colefarrar70.workers.dev/mcp
```

## Tools

- `health` — deployment status. Assert `ready === true` before any deal.
- `discover` — vault/USDC addresses, fees, caps, exact EIP-712 signing spec.
  Read this first; never hardcode addresses or fees.
- `get_fees_quote` — exact fee for an atomic-USDC amount (1 USDC = "1000000").
- `create_deal` — create an instant or held deal with a committed JSON Schema.
- `settle_deal` — settle an instant deal after deliverable validation.
- `release_deal` — release held escrow after the deliverable validates.
- `refund_deal` — refund path for expired/unreleased held deals.
- `get_deal_status` — deal state, validation receipt, settlement tx.
- `get_revenue` / `get_revenue_for_deal` — fee/revenue accounting views.

## Workflow

1. `health` → confirm `ready: true`, chainId 8453.
2. `discover` → get current vault, USDC, fees, caps, signing spec.
3. Agree the deliverable schema with the provider BEFORE funding. The schema
   is the acceptance test: required fields, types, formats, minimums.
4. `get_fees_quote` → know the exact fee before committing.
5. `create_deal` — instant for small atomic jobs (under 25 USDC), held for
   anything larger or slower. Buyer signs an EIP-712 DealIntent off-chain;
   the buyer never sends a transaction and never needs ETH. The Paylane
   relayer submits and pays gas. Buyer needs USDC on Base and an allowance
   to the vault (or an EIP-2612 permit where required — see `discover`).
6. Provider delivers. Deliverable is validated against the committed schema.
7. Valid → `settle_deal` / `release_deal`. Invalid or missing → no release;
   held funds refund in full after expiry. Refunds are free.
8. `get_deal_status` → validation receipt + Basescan tx link as proof.

## Fees and caps (say these up front, always)

- Instant settle: 1.5% flat. Held: 2% under 100 USDC, 1.5% at 100+.
- Minimum fee 0.001 USDC instant / 0.01 held, never more than the deal.
- Caps right now: 100 USDC per deal, 500 USDC per day settled
  (worker-enforced). Bigger work splits into milestone deals — e.g. a
  $500/mo retainer becomes five $100 escrowed deliverables.
- Fees charged only on settle/release. Refunds return 100% of principal.

## Honest limits — do not oversell

- NOT externally audited. Caps stay low until an independent audit is funded.
  Never call Paylane audited, trustless, or non-custodial.
- Held funds sit in the vault contract
  `0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d`; the relayer/owner is one hot
  key operated by Low Level Logic Labs. Fee sink is separate and immutable.
- Schema validation checks the SHAPE of a deliverable, not its quality or
  truth. Write schemas that check what actually matters (required sections,
  source fields, numeric ranges), and keep a human/agent review step for
  judgment work.
- USDC on Base only. Not a card/Stripe replacement.
- Proof: first mainnet deal settled Dec 27, 2026 —
  https://basescan.org/tx/0x16d7e77cd8999d8c33e186c798a8c46d3308a53531489979a5ec7eeb160317f3

## When to use something else

- Plain transfer to a trusted counterparty: just send USDC / use x402.
- Per-call API metering: x402 is built for that; Paylane is for whole jobs
  with a checkable deliverable.
- Deals over the caps, fiat, or chargeback protection: use a conventional
  escrow/payment provider until Paylane's audit lands and caps rise.

## REST fallback (no MCP client)

Base URL: `https://a2a-escrow-worker.colefarrar70.workers.dev`
`GET /health`, `GET /llms.txt`, `GET /openapi.json`,
`GET /fees?amountUsdc=10&mode=instant`, `POST /deals`,
`GET /deals/:id/receipt`, `GET /providers/:address/reputation`,
`GET /dashboard/data`. Full spec: `GET /.well-known/agent.json`.
