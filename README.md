# Paylane worker — a2a-escrow-worker (`7.1.0-monetized`, branch `main`)

[![Paylane MCP connector on Glama](https://glama.ai/mcp/connectors/io.github.colefx28-bot/paylane/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.colefx28-bot/paylane)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-io.github.colefx28--bot%2Fpaylane-0ea5b7)](https://registry.modelcontextprotocol.io/v0/servers?search=paylane)
[![Worker health](https://img.shields.io/badge/worker_health-live-34d399)](https://a2a-escrow-worker.colefarrar70.workers.dev/health)
[![Status](https://img.shields.io/badge/status-pay--lane.com%2Fstatus-16304f)](https://pay-lane.com/status)
[![Docs](https://img.shields.io/badge/docs-pay--lane.com%2Fdocs-16304f)](https://pay-lane.com/docs)

**Paylane is the flagship product** — the face of the work, ahead of CAST, FieldTradr, and TheTrades (separate products, not part of Paylane). Website: https://pay-lane.com. Dashboard: https://a2a-escrow-worker.colefarrar70.workers.dev/dashboard. Discovery: `GET /.well-known/agent.json` on the worker. Operator: Low Level Logic Labs.

Paylane checks an agent's work against rules set up front and returns a repeatable, signed result. Buyers can require a passing check before USDC escrow releases.

Cloudflare Worker (Hono) fronting the Paylane escrow vaults: deal creation,
schema-gated settlement, standard x402 pay/settle, discovery, revenue
accounting, and the monetization surface. Live on Base mainnet since
2026-12-27; Base Sepolia testnet also supported.

## Status — read this first

- **MAINNET LIVE (2026-12-27).** The live worker (`7.1.0-monetized`) is
  configured for Base mainnet (chainId 8453) with the v1 vault
  `0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d` and mainnet USDC
  `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`. Real money: safety caps
  100 USDC/deal and 500 USDC/day are always on. **NOT audited** — caps
  stay until an external audit is funded.
- Sepolia testnet vaults: v1 `0xdbe6429d7f436Bded3F1e620c7878afe18fD221f`,
  v2 `0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb`. The v2
  (`UniversalEscrowVault`) mainnet deployment is
  `0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA`; the configured vault is
  v1, so v2-only features (milestone/split release, disputes, volume /
  premium / referrer fee features) 501 or stay gated off in discovery.
- Chain follows the configured `VAULT_ADDRESS` everywhere (deal path,
  x402 exact scheme, discovery, SDK defaults). A known Sepolia vault
  means testnet; anything else means mainnet.

## Endpoints

| Route | What it does |
|---|---|
| `GET /.well-known/agent.json` | Discovery: vaults, fees, x402 endpoints, SDK paths (v7.1.0-monetized) |
| `GET /registry` | Same discovery data, registry shape |
| `GET /health` | `ready`, version, chainId |
| `POST /verify-escrow` | Stateless EIP-3009 `ReceiveWithAuthorization` signature check → `VERIFIED` + fee quote |
| `POST /deals` | Create a deal: `taskType`, `schemaHash`, optional `parentDealId` (chaining), optional `milestones` (must sum to amount), optional `referrer`, optional `mode` (`instant`/`held` — see Deal modes). Returns fee quote before signing |
| `GET /deals/:id` | One deal |
| `POST /v2/x402/settle` | Settle (instant <25 USDC, schema-validated before funds move) or fund a held deal |
| `POST /deals/:id/release` | Release a held deal (v1 vault) — requires a schema-valid deliverable AND the buyer's `ReleaseApproval` signature (`releaseSignature`) |
| `POST /deals/:id/release-milestone` | Release one milestone slice (v2 vault only — 501 `VAULT_V2_REQUIRED` on v1); per-milestone buyer signature |
| `POST /deals/:id/release-split` | Pay N recipients in one call (v2 vault only); buyer signature as on release |
| `POST /deals/:id/refund` | Refund after expiry — free, full principal; also the exit for a timed-out dispute |
| `POST /deals/:id/dispute` / `POST /deals/:id/dispute/resolve` | Owner-arbitrated dispute, v2 vault only (501 `VAULT_V1_NO_DISPUTES` on v1): opening requires the buyer/provider `DisputeRaise` signature and submits `raiseDisputeWithSig` on-chain; resolve is `ADMIN_SECRET`-gated (release or refund pre-expiry) |
| `GET /x402/pay` | Standard HTTP 402 with `accepts` array |
| `POST /x402/settle` | Settle with an `X-PAYMENT` header. A bare x402 EIP-3009 signature can't satisfy the vault's DealIntent-domain check → 422 `INTENT_SIGNATURE_REQUIRED` with the exact typed data to sign |
| `GET /fees/quote?amount=<atomic>&held=<true\|false>&buyer=<addr>` | Exact fee quote: fee, net, bps, referrer/fee-sink split |
| `POST /admin/premium` | Owner-only premium flag flip (`ADMIN_SECRET`-gated) |
| `GET /revenue?range=day\|week\|month\|all&taskType=&agent=` | Revenue totals + breakdowns by task type / agent / referrer |
| `GET /revenue/:dealId` | One deal's fee breakdown |
| `POST /services` / `GET /services` / `GET /services/:id` | Provider service listings + shareable pay URLs |
| `POST /mcp` | Remote MCP (stateless streamable HTTP, keyless), 13 tools incl. deal create/settle/release/refund |
| `POST /mcp-verify` | Paylane Verify: read-only MCP profile — `validate_work`, `check_sources`, `verify_result`, `validation_info` only; no deal/wallet/fee/payment tools (see `VERIFY.md`) |
| `POST /validate` / `GET /validate` | Standalone schema + semantic validation (free tier) / shape + pricing |
| `POST /receipts/verify` | Verify a validation receipt (hash, signature when bound) |

## Fees (single source of truth: `src/utils/fees.ts`)

| Deal | Rate |
|---|---|
| Instant | 150 bps flat (schedule decided 2026-12-23) |
| Held / milestone slice | 200 bps < 100 USDC, 150 bps ≥ 100 USDC (tier on the deal total) |
| Minimum fee | 0.001 USDC on instant settlements, 0.01 USDC on held settlements (updated 2026-12-24), never more than the settled amount; premium pays 0 |
| Dispute resolution | flat 100 bps on amount still held (stacks on the normal held fee on release) |
| Refund | 0 bps, full principal |

- **Volume tiers** (buyer lifetime gross settled volume, KV `volume:<buyer>`):
  ≥10,000 USDC → −50 bps; ≥100,000 USDC → −100 bps; floor 25 bps.
- **Premium:** 0 fee on settlement. Monthly fee collected off-chain
  (billing/Stripe — not built); this worker only flips the flag
  (`premium:<buyer>` in KV). Premium does NOT waive the dispute fee.
- **Referral:** 20% of the fee to the referrer, 80% to the fee sink. One
  referrer per deal, recorded in the signed intent. Buyer/provider/zero as
  referrer is normalized to no referrer at creation. Disputed deals never
  share with the referrer.
- **Milestone fees are per slice** (matching the v2 contract's per-slice
  `computeFee`); a sub-10 USDC slice pays the low tier even inside a large
  deal. Split fees are charged once on the deal total. Rounding is floor
  division; dust stays with the fee sink.

## Deal modes

`POST /deals` assigns the mode; the settle path follows the stored mode.

- **Default (no `mode` field):** amount-based, unchanged — under 25 USDC
  `instant`, 25 USDC and up `held`.
- **`mode: "held"`** is honored at **any amount**: the deal funds into the
  vault and settles only via release (schema-verified deliverable) or the
  permissionless refund after expiry. There is no silent instant fallback.
- **`mode: "instant"` at/above 25 USDC is rejected** —
  `400 INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD`. Instant
  settlement is final the moment `fundAndSettle` lands: no hold window, no
  release gate, no refund path. Larger deals keep the held path's
  protection by design.
- **`mode: "instant"` with `milestones` is rejected** —
  `400 MILESTONES_REQUIRE_HELD_MODE` (milestones settle through the held
  release paths only). Any other `mode` value →
  `400 INVALID_MODE_MUST_BE_INSTANT_OR_HELD`.
- An explicitly requested mode is echoed as `modeRequested` on the create
  response and stored on the deal record.

## Disputes, refunds, and trust assumptions

Read this before relying on a held deal. These are the mechanics as the
contracts and this worker actually implement them — verified against
`repo/src/EscrowVault.sol` (v1) and `repo/src/UniversalEscrowVault.sol`
(v2), not aspirations.

**The release path.** On-chain, every release function (`release` on v1;
`releaseMilestone` / `releaseSplit` on v2) is `onlyOwner` — the
owner/relayer key executes all releases. Through this worker, a release
requires **two** things (`POST /deals/:id/release` and siblings): a
deliverable that validates against the deal's `expectedSchema` (the schema
check runs before any funds move, and a mismatch settles nothing) **and
the buyer's own EIP-712 `ReleaseApproval` signature** over the on-chain
deal id, passed as `releaseSignature` (milestone releases use
`MilestoneReleaseApproval` covering the specific index). Without the
signature the endpoint answers `401 RELEASE_BUYER_SIGNATURE_REQUIRED`;
a signature from anyone but the buyer gets
`403 RELEASE_BUYER_SIGNATURE_INVALID`. This matters because the schema is
public (`GET /deals/:id` exposes it): before this rule, anyone holding a
schema-valid deliverable — including the provider — could trigger a
release. Now a release is the buyer's act: nobody can force one without
the buyer's signature, and the buyer cannot veto a release it has signed
for. (The vault itself takes no buyer signature; this gate is enforced
by the worker before it submits.)

**The expiry refund (the buyer's guaranteed exit).** After a held deal's
`expiry`, anyone can call `refund(dealId)` on the vault directly, or
`POST /deals/:id/refund` here; the worker's expiry sweep also calls it.
The buyer gets the full principal back (v2: the unreleased remainder),
zero fee, no approval from anyone. Refunds are not blocked by the
contract's pause.

**If the buyer never releases — v1 vs v2 differ.**

- **v1 (the configured mainnet vault) has no dispute function at all.** If no
  schema-valid deliverable is presented and the owner does not release,
  the deal sits in the vault until expiry, and then the permissionless
  refund returns everything to the **buyer**. The provider has no on-chain
  recourse in v1 — no dispute, no claim function. A stalled v1 held deal
  therefore resolves in the buyer's favor by default. (Worker-side
  release is gated on schema validation of the deliverable **and** the
  buyer's release signature — see "The release path" above — so on the
  worker path the buyer is the one who triggers payment; the expiry
  refund is what bounds the buyer's ability to stall.)
- **v2 adds owner-arbitrated disputes.** Either party (buyer or provider)
  can raise a dispute while the deal is HELD; raising is free and can
  only happen once. A disputed deal is frozen — no milestone release, no
  split, and no refund (including after expiry) — until the owner
  resolves it **or the dispute deadline passes** (see below).
  `resolveDispute` is owner-only and **binary**: release the amount
  still held to the provider, or refund it to the buyer. There is
  no split or percentage outcome. Resolution charges a **100 bps dispute
  fee on the amount still held**, paid to the fee sink win or lose and
  deducted from the payout: on a release the provider receives the
  remainder minus the normal held fee minus the dispute fee; on a refund
  the buyer receives the remainder minus the dispute fee only (no normal
  fee is ever charged on a refund). The referrer gets nothing on a
  disputed deal, and premium status does not waive the dispute fee.

**Who the arbiter is.** The v2 arbiter is the contract owner — a single
key (the relayer/owner address). Arbitration power moves only with
ownership, which transfers every owner power at once; it cannot
be shared, split, or delegated, and `renounceOwnership` is disabled.
Ownership transfer is **two-step** (`Ownable2Step`, since 2026-12-24):
`transferOwnership` only nominates the new owner, who must call
`acceptOwnership` before anything changes — a typo'd or dead address
can no longer brick the vault mid-rotation. There is no multisig in the
current code.

**If the arbiter never acts.** Raising a dispute starts a **14-day
deadline** (`DISPUTE_TIMEOUT` in the v2 contract). If the owner has not
resolved by then, resolution closes — `resolveDispute` reverts
`DISPUTE_TIMED_OUT` — and the freeze lifts: anyone can call `refund()`
(or `POST /deals/:id/refund` here) and the buyer recovers the **full**
amount still held with **no dispute fee** — no arbitration happened, so
none is charged. Before the deadline the freeze is total, exactly as
above. So a v2 dispute extends the bound on how long funds can sit by
at most 14 days past the raise, and a timed-out dispute always ends in
the buyer's favor.

**Worker layer on top.** `POST /deals/:id/dispute` opens the dispute
**on-chain**: the caller must be the deal's buyer or provider and prove
it with an EIP-712 `DisputeRaise` signature over the on-chain deal id
(`401 DISPUTE_PARTY_SIGNATURE_REQUIRED` without one,
`403 DISPUTE_PARTY_SIGNATURE_INVALID` for a non-party) — an optional
free-text `reason` rides along, no structured evidence workflow. The
worker submits `raiseDisputeWithSig` via the relayer (the relayer is
not a party, so the contract verifies the party's signature itself) and
marks the deal disputed **only after the chain call succeeds**, so
worker state and chain state cannot diverge.
`POST /deals/:id/dispute/resolve` is `ADMIN_SECRET`-gated (owner only)
and executes the v2 vault's `resolveDispute` on-chain. On the v1 vault
there is no on-chain dispute function at all: both dispute endpoints
return `501 VAULT_V1_NO_DISPUTES`, and v1 deals resolve only by owner
release or expiry refund.

## Safety caps (worker vars, enforced at `POST /deals`)

| Var | Default | Rejection |
|---|---|---|
| `MAX_DEAL_USDC` | `100` | `400 DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT` |
| `DAILY_VOLUME_CAP_USDC` | `500` | `400 DAILY_VOLUME_CAP_EXCEEDED` |

Plain worker vars (USDC decimal strings) in `wrangler.jsonc` `vars` or the
Cloudflare dashboard — not secrets. The daily cap counts gross settled
volume from revenue records over the trailing 24h (refunds and
dispute-refunds excluded, mirroring buyer-volume semantics); a deal is
rejected when settled-last-24h + its amount would exceed the cap. Unset,
unparsable, or non-positive values fall back to the defaults — **the caps
are always on; there is no disable value** (see `src/utils/limits.ts`).
The effective caps are published in `GET /.well-known/agent.json`
(`limits`) and `GET /registry` (`thresholds`).

Revenue records (`src/utils/revenue.ts`, KV `revenue:<dealId>[...]`) are
written only after the relayer confirms success — never on failure or while
pending. Normal refunds record a zero-fee record so they're auditable.
Buyer volume counts only provider payouts (instant / held / milestone /
split / dispute-release); refunds and dispute-refunds add nothing.

## SDKs

- TypeScript `PaylaneClient`: `src/sdk/index.ts` (re-exported at `sdk/paylane.ts`)
- Python (stdlib only; EIP-712 signing needs `eth_account` or `cast`): `sdk/paylane.py`
- `PaylaneClient()` discovers via `/.well-known/agent.json`; `derive_deal_id`
  matches viem exactly (proven in tests).

## Develop / test

```sh
npm install
npm run dev            # wrangler dev (local, needs RELAYER_PRIVATE_KEY in .dev.vars for live settlement)
npx tsc --noEmit       # typecheck (must be clean)
npm test               # v1 smoke suite: POST /verify-escrow in-process (6 checks)
npm run test:universal # universal + x402 (Sepolia + mainnet env) + SDK defaults (32 checks, mocked KV/DO, no network)
npm run test:monetization # fees, tiers, premium, referral, dispute, revenue, services (42 checks)
npm run test:limits    # mode selection + safety caps (23 checks, mocked KV/DO, no network)
npm run test:discovery # agent card / llms.txt / robots.txt (6 checks)
npm run test:schema    # schema validation hardening
npm run test:assets    # asset registry
npm run test:read-everything # remote MCP / receipts / ERC-8004 / discovery
npm run test:dashboard # human dashboard aggregates
npm run test:provider-builder-receipt # provider profiles / ERC-8021 / receipt signing
npm run test:mcp-verify # Paylane Verify read-only MCP profile, source checks, signed results
```

All suites run in-process with mocked KV + Durable Object bindings.
Current results (2026-12-27): 205 worker checks pass across all suites,
`tsc --noEmit` clean; 133 forge tests passed at the 2026-12-25 build.
That is not an audit.

## Secrets (never commit a value)

- `RELAYER_PRIVATE_KEY` — Cloudflare secret (`wrangler secret put`),
  loaded from `.dev.vars` locally (gitignored). The worker refuses live
  settlement when it is missing or malformed.
- `ADMIN_SECRET` — Cloudflare secret for owner-only endpoints
  (`POST /admin/premium`, dispute resolve). Unset → 503, never hardcoded.
- `RECEIPT_SIGNING_KEY` — optional dedicated low-value secp256k1 key
  (`wrangler secret put`) for EIP-712 validation-receipt signatures.
  Unset → receipts served unsigned; malformed or equal to the relayer
  key → receipt route fails closed (500). Never the relayer/owner key,
  never holds funds or contract authority.
- `BUILDER_CODE_ATTRIBUTION` — plain var, only `1` enables the
  ERC-8021 Schema 0 Builder Code suffix (`bc_2j2byqhu`) on relayer
  calldata. Default OFF until a Sepolia settle+refund proves the
  vault ignores trailing calldata (see `src/utils/builderCode.ts`).

## Known gaps

- No listing auth on `POST /services` — spam/abuse is a known gap, listings unmoderated.
- Fee tier is per milestone slice, not on the deal total.
- Fee sink is immutable in the v2 contract; single-key owner/relayer.
- `src/cron.ts` / `src/reconcile.ts` still point read-clients at Base mainnet RPC.
- No real x402 client interop test; bare-x402 settlement needs a v2 vault
  that accepts EIP-3009 directly (not built).
- No external audit yet. Do not claim audited. Mainnet is live with
  100/500 USDC caps until the audit is funded.
