# Paylane on Zapier (prep)

Zapier Platform CLI app for [Paylane](https://pay-lane.com) — USDC
escrow for AI-agent payments on Base. The buyer commits to a JSON Schema
for the deliverable; the provider is paid only after the deliverable
validates against it.

**Status: prep, not registered/published.** The app code, actions, and
tests are here; registering it under a Zapier developer account and
pushing a version is an owner step (below). Nothing in this folder
claims a live Zapier listing.

**Service status:** production worker live on Base mainnet (chain 8453),
caps **100 USDC/deal, 500 USDC/day**, **not externally audited**. Fees:
instant 1.5% flat (instant mode is for deals under 25 USDC); held 2%
under 100 USDC / 1.5% at/above;
refunds free, full principal.

## Auth: none

The Paylane API is **keyless** — there is no API key to collect, and
private keys never enter Zapier. `authentication.js` is a field-less
custom auth whose test only checks `GET /health` (`ready === true`).

Consequence, stated plainly: **Create Deal** returns the deal ID and the
EIP-712 typed data the buyer must sign to fund/settle. Signing happens
in your agent/host app (see the LangChain / Vercel AI wrappers in
[`../`](../)), not in Zapier. This app creates deals and reads
state/receipts; it cannot move money by itself.

## Actions

| Type | Key | API | Notes |
|---|---|---|---|
| Create | `create_deal` | `POST /deals` | Payer, payee, amount (USDC), expected schema (JSON), mode, expiry. |
| Search | `get_receipt` | `GET /deals/:id/receipt` | Validation receipt; errors `RECEIPT_NOT_AVAILABLE` (409) until settled/released. |
| Search | `get_deal` | `GET /deals/:id` | Current deal state. |

**No triggers.** Paylane has no webhook surface yet, so there is no
honest "deal settled" trigger — poll **Get Deal / Get Receipt** from a
Schedule by Zapier trigger. A real trigger ships when the worker can
push settlement events, not before.

Typical Zap: *Schedule → Get Receipt → (filter: receipt exists) → post
to Slack / write to a sheet* as the audit trail for agent work.

## Sandbox (Sepolia)

No hosted testnet endpoint exists — production settles mainnet only.
Point `PAYLANE_BASE_URL` at a worker you run against the Base Sepolia
vaults for test money: https://pay-lane.com/#sandbox

## Development

```bash
npm test   # node --test, stubbed z.request, no network, no zapier deps needed
```

`index.js` requires `zapier-platform-core` (declared in
`package.json`); the client/actions/tests do not, so they run without
installing it.

## Registering (owner steps — not done yet)

1. Create a Zapier developer account; install the CLI:
   `npm install -g zapier-platform-cli`
2. `cd integrations/zapier && npm install && zapier login`
3. `zapier register "Paylane"` (creates the app + `.zapierapprc`,
   which is account-specific — do not commit it; it is gitignored at
   the integrations level… verify before committing).
4. `zapier test && zapier push`
5. Invite-only first; public listing needs Zapier's app review
   (branding, a working auth/test flow, and sample data) — the
   field-less auth and signing-off-platform model should be explained
   in the submission exactly as above.

MIT licensed wrapper; core worker/contracts are proprietary.
