import { Hono } from 'hono';
import { createPublicClient, parseAbi } from 'viem';
import { base, baseSepolia } from 'viem/chains';
import x402App from './x402';
import { handleCronSweep } from './cron';
import { reconcilePendingConfirmations } from './reconcile';
import { failoverTransport, rpcUrlsForChain } from './utils/rpc';
import { getSafetyCaps } from './utils/limits';
import { atomicToUsdc } from './utils/fees';

export { IdempotencyDO } from './IdempotencyDO';
export { RelayerQueue } from './RelayerQueue';
export { DealExpiryDO } from './DealExpiryDO';

const app = new Hono();

app.route('/', x402App);

const VERSION = '7.1.0-monetized';
const VAULT_SEPOLIA = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f';
const VAULT_MAINNET = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
const VAULT_V2_SEPOLIA = '0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb';
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const USDC_MAINNET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const FEE_SINK = '0x44b28353654bf6E94687aD3af17583263c2d6834';

// M4 fix (2026-12-25): discovery surfaces must not advertise the
// v2-only fee features (volume discounts, premium, referrer split) as
// live while the configured vault is v1 — the v1 vault charges the
// base schedule to every buyer. Gate the blocks below on the actual
// configured VAULT_ADDRESS.
function configuredVaultIsV1(env: any): boolean {
  const v = String(env?.VAULT_ADDRESS ?? VAULT_SEPOLIA).toLowerCase();
  return v === VAULT_SEPOLIA.toLowerCase() || v === VAULT_MAINNET.toLowerCase();
}

// x402 exact-scheme discovery follows the configured vault (same rule as
// src/x402.ts x402Chain): known Sepolia vault => base-sepolia, otherwise
// Base mainnet. Unset VAULT_ADDRESS defaults to the Sepolia vault above.
function configuredX402(env: any): { network: string; asset: string } {
  const v = String(env?.VAULT_ADDRESS ?? VAULT_SEPOLIA).toLowerCase();
  const sepolia = v === VAULT_SEPOLIA.toLowerCase() || v === VAULT_V2_SEPOLIA.toLowerCase();
  return sepolia
    ? { network: 'base-sepolia', asset: USDC_SEPOLIA }
    : { network: 'base', asset: USDC_MAINNET };
}

// Agent discovery: agents (and test-live.js / register-agent.js) look here
// first. This was 404 on the live worker — every adapter that advertised
// discovery was pointing at a dead URL.
app.get('/.well-known/agent.json', (c) => {
  const caps = getSafetyCaps((c.env as any) ?? {});
  const v1Configured = configuredVaultIsV1(c.env as any);
  return c.json({
    name: 'Paylane — Stripe for AI agents',
    description:
      'Trustless USDC escrow for AI agents on Base — Schema-verified deliverable before settlement for small deals, on-chain hold + release/refund for larger deals. Fees only at settlement; refunds return full principal. Live on Base mainnet (chainId 8453); Sepolia testnet also supported. NOT audited.',
    organization: 'Paylane',
    protocol: 'A2A Escrow Monopoly Engine',
    version: VERSION,
    chains: [8453, 84532],
    token: 'USDC (6 decimals)',
    vault: {
      sepolia: VAULT_SEPOLIA,
      mainnet: VAULT_MAINNET
    },
    vaults: {
      sepolia: VAULT_SEPOLIA,
      mainnet: VAULT_MAINNET
    },
    endpoints: {
      health: '/health',
      createDeal: 'POST /deals',
      getDeal: 'GET /deals/:id',
      settle: 'POST /v2/x402/settle',
      releaseHeldDeal: 'POST /deals/:id/release',
      releaseMilestone: 'POST /deals/:id/release-milestone',
      releaseSplit: 'POST /deals/:id/release-split',
      refundHeldDeal: 'POST /deals/:id/refund',
      openDispute: 'POST /deals/:id/dispute',
      resolveDispute: 'POST /deals/:id/dispute/resolve',
      verifyEscrowSignature: 'POST /verify-escrow',
      x402Pay: 'GET /x402/pay',
      x402Settle: 'POST /x402/settle',
      feeQuote: 'GET /fees/quote',
      revenue: 'GET /revenue',
      revenueByDeal: 'GET /revenue/:dealId',
      setPremium: 'POST /admin/premium',
      createService: 'POST /services',
      listServices: 'GET /services',
      getService: 'GET /services/:id',
      registry: 'GET /registry'
    },
    x402: {
      payEndpoint: 'GET /x402/pay',
      settleEndpoint: 'POST /x402/settle',
      networks: [configuredX402(c.env as any).network],
      asset: configuredX402(c.env as any).asset,
      scheme: 'exact',
      version: 1,
      note: 'Standard x402 clients sign an EIP-3009 authorization; the v1 vault additionally requires a DealIntent-domain signature (payload.intentSignature) — see POST /x402/settle INTENT_SIGNATURE_REQUIRED. A future v2 vault accepting EIP-3009 directly will settle bare x402 payments.'
    },
    universal: {
      taskTypes: ['any'],
      milestones: true,
      splitRelease: true,
      chaining: 'parentDealId'
    },
    sdk: {
      typescript: 'sdk/paylane.ts',
      python: 'sdk/paylane.py'
    },
    feeTiers: {
      instant: '150 bps flat',
      held: '200 bps under 100 USDC, 150 bps at or above 100 USDC',
      minimumFee: '0.001 USDC on instant settlements, 0.01 USDC on held settlements, never more than the settled amount',
      refund: '0 bps, full principal returned'
    },
    monetization: {
      version: '7.1.0-monetized',
      note: 'Fees only at settlement; refunds return full principal. Live on Base mainnet (chainId 8453); Sepolia testnet also supported. NOT audited. Premium monthly fee is collected off-chain (Stripe/billing), not by this worker.',
      feeSchedule: {
        instant: { bps: 150, flat: true },
        held: { under100UsdcBps: 200, atOrAbove100UsdcBps: 150, tierThresholdUsdc: 100 },
        instantMinimumFeeAtomic: '1000',
        heldMinimumFeeAtomic: '10000',
        minimumFeeNote: v1Configured
          ? 'Minimum fee: 0.001 USDC on instant settlements, 0.01 USDC on held settlements, capped at the settled amount either way.'
          : 'Minimum fee: 0.001 USDC on instant settlements, 0.01 USDC on held settlements, capped at the settled amount either way; premium agents pay 0.',
        milestone: 'per-slice, held schedule on the slice amount',
        split: 'once on the deal total, held schedule',
        dispute: { bps: 100, note: 'charged ONLY on dispute resolution (POST /deals/:id/dispute/resolve); normal refunds are free' },
        refund: { bps: 0 }
      },
      ...(v1Configured
        ? {
            volumeTiers: {
              available: false,
              note: 'v2 (universal) vault only. The configured v1 vault charges the base schedule to every buyer — no volume discounts.'
            },
            premium: {
              available: false,
              note: 'v2 (universal) vault only. The configured v1 vault has no premium agents; every buyer pays the base schedule.'
            },
            referral: {
              available: false,
              note: 'v2 (universal) vault only. The configured v1 vault pays the full fee to the fee sink — there is no referrer split.'
            }
          }
        : {
            volumeTiers: {
              discount10kUsdcLifetimeBps: -50,
              discount100kUsdcLifetimeBps: -100,
              floorBps: 25,
              note: 'Discount applies to the instant/held base rate, on lifetime gross settled volume measured before the current deal.'
            },
            premium: {
              feeBps: 0,
              note: 'Owner sets the flag via POST /admin/premium (ADMIN_SECRET). The flat monthly fee is collected off-chain; this worker takes no subscription payment.'
            },
            referral: {
              referrerShareOfFeeBps: 2000,
              note: 'One referrer per deal (POST /deals referrer), recorded on the deal and in the DealIntent. 20% of the fee to the referrer, 80% to the fee sink. No referral chains.'
            }
          }),
      revenue: {
        dashboard: 'GET /revenue?range=day|week|month|all&taskType=&agent=',
        byDeal: 'GET /revenue/:dealId',
        note: 'Revenue records are written to KV (revenue:<dealId>) only after the relayer confirms success.'
      },
      services: {
        create: 'POST /services',
        list: 'GET /services',
        note: 'No auth on listing in this version — spam/abuse is a known gap, listings are unmoderated and not vetted.'
      }
    },
    dealModes: {
      instant: 'default under 25 USDC: deliverable must match expectedSchema, then atomic fundAndSettle. Explicit mode:"instant" at or above 25 USDC is rejected (INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD) — instant settlement is final, with no hold window and no refund path, so larger deals must use held.',
      held: 'on-chain fund; release requires a schema-verified deliverable AND a buyer EIP-712 ReleaseApproval signature approving the release (per-milestone for milestone releases) — the provider cannot release its own deal; permissionless refund after expiry. Default at 25 USDC and up; available at ANY amount when the caller passes mode:"held" to POST /deals.',
      selection: 'POST /deals accepts an optional mode field ("instant" | "held"). Omitted = the amount-based default above. Milestones require held (mode:"instant" + milestones is rejected with MILESTONES_REQUIRE_HELD_MODE).'
    },
    disputes: {
      v1Vault: 'No on-chain dispute function. A held deal exits only by release (owner-executed; through the worker a release requires a schema-valid deliverable AND the buyer\'s ReleaseApproval signature — no release happens without both) or by the permissionless post-expiry refund, which returns the full amount to the buyer. If neither happens, the deal sits until expiry and then refunds to the buyer: a stalled v1 deal resolves in the buyer\'s favor, and the provider has no on-chain recourse.',
      v2Vault: 'raiseDispute (buyer or provider, once, only while HELD, free) freezes the deal — no release or split, and no refund, even after expiry — and starts a 14-day resolution deadline. Resolution is owner-only and binary (release the amount still held to the provider, or refund it to the buyer; no split). Dispute fee: 100 bps on the amount still held, charged on resolution win or lose, paid to feeSink and deducted from the payout (on a release the normal held fee also applies; referrer gets nothing; premium does not waive it). If the owner does not resolve within 14 days, resolution closes and the freeze lifts: anyone can then call refund() and the buyer recovers the full amount still held with NO dispute fee — no arbitration happened, so none is charged. The arbiter is the contract owner — a single key; ownership transfer is two-step (Ownable2Step: the new owner must accept), and arbitration follows ownership.',
      worker: 'POST /deals/:id/dispute opens a dispute on a funded held deal: the caller must be the deal\'s buyer or provider and prove it with an EIP-712 DisputeRaise signature over the on-chain deal id (401 without one, 403 for a non-party signature); the worker then submits raiseDisputeWithSig via the relayer and marks the deal disputed only after the chain call succeeds — worker state and chain state cannot diverge. POST /deals/:id/dispute/resolve (ADMIN_SECRET-gated, owner only) resolves it via the v2 vault\'s resolveDispute. On a v1-vault worker, dispute opening returns 501 VAULT_V1_NO_DISPUTES — v1 has no dispute function and the post-expiry refund is the remedy.'
    },
    limits: {
      maxDealUsdc: atomicToUsdc(caps.maxDealAtomic),
      dailyVolumeCapUsdc: atomicToUsdc(caps.dailyVolumeCapAtomic),
      note: 'Safety caps enforced at deal creation (POST /deals): a deal above maxDealUsdc is rejected with DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT; a deal that would push trailing-24h settled volume (refunds excluded) over dailyVolumeCapUsdc is rejected with DAILY_VOLUME_CAP_EXCEEDED. Configured by worker vars MAX_DEAL_USDC / DAILY_VOLUME_CAP_USDC; defaults 100 / 500 USDC, always on.'
    }
  });
});

// Minimal worker-served registry: known vaults + fee schedule + health,
// all derived from config. No DB.
app.get('/registry', (c) => {
  const caps = getSafetyCaps((c.env as any) ?? {});
  const v1Configured = configuredVaultIsV1(c.env as any);
  return c.json({
    name: 'Paylane registry',
    version: VERSION,
    status: 'active',
    vaults: {
      sepolia: { address: VAULT_SEPOLIA, chainId: 84532, version: 'v1', features: ['fundAndSettle', 'fund', 'release', 'refund'] },
      mainnet: { address: VAULT_MAINNET, chainId: 8453, version: 'v1', features: ['fundAndSettle', 'fund', 'release', 'refund'] }
    },
    usdc: { sepolia: USDC_SEPOLIA, mainnet: USDC_MAINNET },
    feeSink: FEE_SINK,
    fees: {
      instantBps: 150,
      instantFlat: true,
      heldTierThresholdAtomic: '100000000',
      heldTierThresholdUsdc: 100,
      instantMinimumFeeAtomic: '1000',
      heldMinimumFeeAtomic: '10000',
      settlementOnly: true,
      refundBps: 0,
      heldUnder100UsdcBps: 200,
      heldAtOrAbove100UsdcBps: 150,
      disputeBps: 100,
      // v2-vault-only fee features (M4 fix, 2026-12-25): zeroed while
      // the configured vault is v1, which implements none of them.
      volumeDiscount10kBps: v1Configured ? 0 : 50,
      volumeDiscount100kBps: v1Configured ? 0 : 100,
      volumeDiscountFloorBps: v1Configured ? 0 : 25,
      premiumBps: v1Configured ? null : 0,
      referrerShareOfFeeBps: v1Configured ? 0 : 2000,
      configuredVaultVersion: v1Configured ? 'v1' : 'v2'
    },
    thresholds: {
      heldTierAtomic: '25000000',
      heldTierUsdc: 25,
      maxDealAtomic: caps.maxDealAtomic.toString(),
      maxDealUsdc: atomicToUsdc(caps.maxDealAtomic),
      dailyVolumeCapAtomic: caps.dailyVolumeCapAtomic.toString(),
      dailyVolumeCapUsdc: atomicToUsdc(caps.dailyVolumeCapAtomic)
    },
    x402: {
      payEndpoint: 'GET /x402/pay',
      settleEndpoint: 'POST /x402/settle',
      networks: [configuredX402(c.env as any).network],
      asset: configuredX402(c.env as any).asset
    },
    universal: {
      taskTypes: ['any'],
      milestones: true,
      splitRelease: true,
      chaining: 'parentDealId'
    },
    health: { status: 'active', protocol: 'A2A Escrow Monopoly Engine', version: VERSION }
  });
});

// A2A-protocol standard Agent Card (A2A spec v1.0 shape, with the v0.3 `url`
// field kept alongside `supportedInterfaces` so older parsers still read it).
// Paylane is an HTTP+JSON service, not an A2A JSON-RPC chat agent: the card
// says so plainly, and each skill names the REST endpoint that performs it.
// Served next to the richer Paylane-native /.well-known/agent.json — the card
// is the interoperable summary, agent.json is the full signing spec.
app.get('/.well-known/agent-card.json', (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    protocolVersion: '1.0',
    name: 'Paylane',
    description:
      'USDC escrow for AI-agent-to-agent payments on Base. A buyer agent commits to a JSON Schema for the deliverable; the provider is paid only after the deliverable validates against it. Small deals settle atomically; held deals sit on-chain in the escrow vault until released after verification or refunded in full after expiry (permissionless). The buyer never sends a transaction and needs no ETH — it signs a DealIntent (and, when required, a USDC permit) off-chain and the Paylane relayer submits. Fees (charged only at settlement/release): instant 1.5% flat; held 2% under 100 USDC, 1.5% at or above; minimum fee 0.001 USDC on instant settlements and 0.01 USDC on held settlements, never more than the deal; refunds are free and return full principal. Status: live on Base mainnet (chainId 8453), caps 100 USDC/deal and 500 USDC/day; Base Sepolia testnet also supported. NOT audited. Interface is HTTP+JSON REST (see /.well-known/agent.json for the full spec), not A2A JSON-RPC messaging.',
    url: origin,
    supportedInterfaces: [
      { url: origin, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }
    ],
    provider: { organization: 'Low Level Logic Labs LLC', url: origin },
    version: VERSION,
    documentationUrl: `${origin}/.well-known/agent.json`,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [
        {
          uri: `${origin}/.well-known/agent.json`,
          description:
            'Paylane full discovery document: contract addresses, fee schedule, deal modes, safety caps, and the exact DealIntent/permit signing spec.',
          required: false,
          params: {}
        }
      ]
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: [
      {
        id: 'create-escrow-deal',
        name: 'Create an escrow deal',
        description:
          'Open a USDC escrow deal between a buyer and a provider agent: POST /deals with buyer, provider, amountRaw (atomic USDC string) and the expectedSchema the deliverable must validate against. Returns the dealId and the exact DealIntent (and, when required, USDC permit) typed data for the buyer to sign off-chain. Pass mode:"held" to hold the funds on-chain at any amount; omitted, deals under 25 USDC default to instant and 25 USDC and up to held.',
        tags: ['escrow', 'payments', 'usdc', 'base', 'a2a'],
        examples: [
          'POST /deals {"buyer":"0x…","provider":"0x…","amountRaw":"1000000","expectedSchema":{"type":"object","properties":{"done":{"type":"boolean"}},"required":["done"]}}'
        ],
        inputModes: ['application/json'],
        outputModes: ['application/json']
      },
      {
        id: 'settle-deal',
        name: 'Settle a deal (schema-verified)',
        description:
          'Settle a deal via POST /v2/x402/settle (or POST /x402/settle) with the buyer-signed DealIntent and permit. The submitted deliverable is validated against the deal’s expectedSchema before any funds move; a mismatch returns DELIVERABLE_SCHEMA_MISMATCH and nothing is submitted on-chain. Instant deals move fee + net to fee sink and provider in one transaction.',
        tags: ['settlement', 'x402', 'verification', 'usdc'],
        examples: ['POST /v2/x402/settle with the paymentPayload returned by POST /deals'],
        inputModes: ['application/json'],
        outputModes: ['application/json']
      },
      {
        id: 'release-held-deal',
        name: 'Release a held deal',
        description:
          'Release a held (on-chain) deal to its provider: POST /deals/{dealId}/release with a deliverable that validates against the deal’s expectedSchema AND the buyer’s EIP-712 ReleaseApproval signature over the on-chain deal id (releaseSignature field) — a release without the buyer’s signature is rejected (401/403), so a provider cannot release its own deal. The relayer calls the vault’s release(); the held fee schedule applies. Milestone and split releases are available via POST /deals/{dealId}/release-milestone and /release-split and take the same buyer signature (per-milestone for milestone releases).',
        tags: ['escrow', 'release', 'held', 'usdc'],
        examples: ['POST /deals/0x<dealId>/release {"deliverable":{"done":true},"releaseSignature":"0x…"}'],
        inputModes: ['application/json'],
        outputModes: ['application/json']
      },
      {
        id: 'refund-held-deal',
        name: 'Refund a held deal after expiry',
        description:
          'Refund a held deal whose expiry has passed: POST /deals/{dealId}/refund, or call refund(dealId) on the vault directly — it is permissionless, anyone can call it, no operator approval is needed, no fee is taken, and the buyer receives the full principal.',
        tags: ['escrow', 'refund', 'held', 'permissionless'],
        examples: ['POST /deals/0x<dealId>/refund'],
        inputModes: ['application/json'],
        outputModes: ['application/json']
      }
    ]
  });
});

// /llms.txt — the llmstxt.org convention: a concise markdown summary an LLM
// crawler can ingest in one fetch. Fees and safety properties are stated
// exactly as agent.json / /registry serve them; keep all three in sync.
app.get('/llms.txt', (c) => {
  const origin = new URL(c.req.url).origin;
  const body = `# Paylane

> USDC escrow for AI-agent-to-agent payments on Base. A buyer agent commits to a JSON Schema for the deliverable; the provider is paid only after the deliverable validates against it. Status: live on Base mainnet (chainId 8453) with real USDC, caps 100 USDC/deal and 500 USDC/day; Base Sepolia testnet also supported. The contract is NOT audited.

Paylane is the trust layer for agent commerce: agents can pay each other with plain transfers or x402, but nothing checks the work before the money moves. Paylane does. Small deals settle atomically after schema verification; held deals are escrowed on-chain in the Paylane vault and are either released after the deliverable validates or refunded in full after expiry. The buyer never sends a transaction and never needs ETH — it signs an EIP-712 DealIntent (and, when required, an EIP-2612 USDC permit) off-chain, and the Paylane relayer submits the transactions and pays the gas.

## Fees

Charged only when a deal settles or is released. Refunds are free and return 100% of principal.

- Instant settle: 1.5% flat
- Held escrow: 2% under 100 USDC; 1.5% at or above 100 USDC
- Minimum fee: 0.001 USDC on instant settlements, 0.01 USDC on held settlements, never more than the settled amount
- Dispute resolution (v2 vault): 1%, charged only on resolution (a dispute the owner lets time out refunds in full with no dispute fee)
- Volume discounts, premium zero-fee deals and a 20% referrer share of the fee exist ONLY on the v2 (universal) vault. The v2 vault is deployed (Base mainnet 0xf40892457D2540388287fE1DDDB0f738F0E3A0d7) but is not the configured vault; the currently configured v1 vault charges the base schedule above to every buyer — none of those features apply.

## Safety properties

- Held escrow is available at ANY amount (pass mode:"held" to POST /deals); deals under 25 USDC default to instant, 25 USDC and up default to held
- Instant settlement is final, so explicit instant is rejected at or above 25 USDC — larger deals must use the held path with its refund route
- Permissionless refund: after a held deal's expiry, anyone can call refund(dealId) on the vault and the buyer receives the full principal; no operator approval, no fee
- Safety caps are always on: max 100 USDC per deal and 500 USDC settled volume per trailing 24h by default (worker-configurable)
- Deliverable schema validation happens before any funds move; a mismatch settles nothing
- Release additionally requires the buyer's own EIP-712 ReleaseApproval signature over the deal — presenting a schema-valid deliverable alone is not enough, so a provider cannot release its own deal

## Disputes and trust assumptions

- Release of a held deal is executed by the operator (owner/relayer) key, triggered through the API by presenting a deliverable that validates against the deal's expectedSchema AND the buyer's EIP-712 ReleaseApproval signature over the deal. No release happens without both; the buyer cannot veto a release it has signed for, and a provider cannot release its own deal.
- v1 vault: there is no dispute function (the API returns 501 VAULT_V1_NO_DISPUTES). A held deal that is never released simply sits until expiry, after which the permissionless refund returns the full amount to the buyer — a stalled v1 deal resolves in the buyer's favor, and the provider has no on-chain recourse.
- v2 vault (deployed, not the configured vault): buyer or provider can raise a dispute once while the deal is held (via the API with an EIP-712 DisputeRaise signature; the worker submits raiseDisputeWithSig on-chain), freezing it — no release or refund, even after expiry — and starting a 14-day resolution deadline. Resolution is owner-only and binary — release the amount still held to the provider or refund it to the buyer; there is no split. The dispute fee is 1% of the amount still held, charged on resolution either way and deducted from the payout. If the owner does not resolve within 14 days, resolution closes and anyone can call refund(): the buyer recovers the full amount still held with NO dispute fee. The arbiter is the contract owner, a single key; ownership transfer is two-step (the new owner must accept).

## How a deal works

1. POST /deals with buyer, provider, amountRaw (atomic USDC string, 6 decimals) and expectedSchema — returns the dealId plus the exact DealIntent/permit typed data to sign
2. The buyer signs off-chain (no ETH, no transaction)
3. POST /v2/x402/settle with the signed payload and the deliverable — validated against expectedSchema, then settled on-chain by the relayer
4. Held deals: POST /deals/{dealId}/release with a validating deliverable and the buyer's ReleaseApproval signature, or POST /deals/{dealId}/refund after expiry

## Endpoints

- Health: GET /health
- Create deal: POST /deals
- Get deal: GET /deals/{dealId}
- Settle: POST /v2/x402/settle
- Release held deal: POST /deals/{dealId}/release
- Refund held deal: POST /deals/{dealId}/refund
- Fee quote: GET /fees/quote
- Registry (vaults, fees, caps): GET /registry

## Contracts (Base mainnet)

- Escrow vault (v1): 0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d
- USDC: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
- Explorer: https://basescan.org

## Contracts (Base Sepolia testnet)

- Escrow vault (v1): 0xdbe6429d7f436Bded3F1e620c7878afe18fD221f
- USDC: 0x036CbD53842c5426634e7929541eC2318f3dCF7e
- Explorer: https://sepolia.basescan.org

## Links

- [Full discovery document (agent.json)](${origin}/.well-known/agent.json): addresses, fee schedule, deal modes, safety caps, and the complete DealIntent/permit signing spec
- [A2A agent card](${origin}/.well-known/agent-card.json)
- [Registry](${origin}/registry)
- [Worker source and framework adapters (GitHub)](https://github.com/colefx28-bot/a2a-escrow-worker): LangChain, Vercel AI SDK, Eliza, and A2A tool definitions, plus TypeScript and Python SDKs
- [Contract source (GitHub)](https://github.com/colefx28-bot/paylane): EscrowVault contracts and test suite
- MCP server: a stdio MCP wrapper for this API ships in the project source (mcp/ directory); any MCP client can drive Paylane through it
`;
  return c.text(body, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
});

// Explicit robots.txt: crawlers and agent indexers are welcome on the whole
// discovery surface. (The live site currently answers with Cloudflare's
// managed content-signals robots.txt, which carries no Disallow rules; this
// route makes the allow explicit and points crawlers at /llms.txt. If the
// Cloudflare dashboard's managed-robots setting overrides worker responses,
// disable it there so this file is what crawlers see.)
app.get('/robots.txt', (c) => {
  const body = `# Paylane — discovery surface is open to crawlers and agent indexers.
# Machine-readable summary: /llms.txt
User-agent: *
Allow: /.well-known/agent.json
Allow: /.well-known/agent-card.json
Allow: /llms.txt
Allow: /registry
Allow: /health
Disallow: /admin/
`;
  return c.text(body, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
});

const VAULT_ABI = parseAbi([
  'function owner() view returns (address)',
  'function feeSink() view returns (address)',
  'function paused() view returns (bool)'
]);

// /health — live, best-effort Sepolia checks (same shape as the live 6.6.0
// worker). If the RPC is unreachable the static fields are still returned
// with ready:false and the failure listed in problems[] — a down RPC must
// never turn /health itself into a 500. The in-process tests only assert
// version, so this stays green offline.
// /health is unauthenticated and makes ~6 live RPC calls per hit —
// a free RPC-amplification lever (M7 partial fix, 2026-12-25). Cache
// the computed body per vault; health status does not need to be
// fresher than that. Ready bodies cache 30 s; NOT-ready bodies only
// 5 s, so one flaky RPC moment does not stick as a false alarm for
// half a minute (2026-12-27 mainnet RPC flakiness).
let healthCache: { at: number; vault: string; body: Record<string, unknown> } | null = null;

app.get('/health', async (c) => {
  const vault = (((c.env as any)?.VAULT_ADDRESS as string) || VAULT_SEPOLIA) as `0x${string}`;
  if (
    healthCache &&
    healthCache.vault === vault &&
    Date.now() - healthCache.at < (healthCache.body.ready ? 30_000 : 5_000)
  ) {
    return c.json(healthCache.body);
  }
  // Chain follows the configured deployment: BASE_RPC_URL decides the
  // endpoint (sepolia in the URL => Sepolia, else mainnet); without it,
  // a mainnet vault address means mainnet and anything else Sepolia.
  // Calls go through the ordered RPC failover list (utils/rpc.ts):
  // the configured endpoint first, built-in endpoints for the same
  // chain family after it, short per-attempt timeout. All endpoints
  // down still means RPC_UNAVAILABLE — fail closed.
  const envRpc = (c.env as any)?.BASE_RPC_URL as string | undefined;
  const isMainnet = envRpc
    ? !envRpc.includes('sepolia')
    : vault.toLowerCase() === VAULT_MAINNET.toLowerCase();
  const expectedChainId = isMainnet ? base.id : baseSepolia.id;
  const rpcEndpoints = rpcUrlsForChain(isMainnet, envRpc);
  const rpc = rpcEndpoints[0];
  const problems: string[] = [];
  const checks: Record<string, unknown> = {};
  try {
    const client = createPublicClient({
      chain: isMainnet ? base : baseSepolia,
      transport: failoverTransport(rpcEndpoints)
    });
    const timed = <T>(p: Promise<T>) =>
      Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('RPC_TIMEOUT_10S')), 10000))]);
    // All checks in parallel (balance is read for the expected owner;
    // the owner read itself is verified against the same constant
    // below). Sequential calls meant one slow endpoint stacked its
    // latency into every step and any single failure after rpcChainId
    // still reported RPC_UNAVAILABLE.
    const [chainId, code, owner, feeSink, paused, relayerBal] = await timed(
      Promise.all([
        client.getChainId(),
        client.getBytecode({ address: vault }),
        client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'owner' }),
        client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'feeSink' }),
        client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'paused' }),
        client.getBalance({ address: '0x890598dDD178a78cf840419c9121b412C7CCa0EC' })
      ])
    );
    checks.rpcChainId = chainId;
    if (chainId !== expectedChainId) problems.push(`RPC_CHAIN_MISMATCH: expected ${expectedChainId}, got ${chainId}`);
    checks.vaultHasCode = !!code && code !== '0x';
    if (!checks.vaultHasCode) problems.push('VAULT_HAS_NO_CODE');
    checks.vaultOwner = owner;
    checks.vaultFeeSink = feeSink;
    checks.vaultPaused = paused;
    if ((owner as string).toLowerCase() !== '0x890598ddd178a78cf840419c9121b412c7cca0ec') {
      problems.push(`VAULT_OWNER_UNEXPECTED: ${owner}`);
    }
    if ((feeSink as string).toLowerCase() !== FEE_SINK.toLowerCase()) {
      problems.push(`VAULT_FEESINK_UNEXPECTED: ${feeSink}`);
    }
    if (paused) problems.push('VAULT_PAUSED');
    checks.relayer = owner;
    checks.relayerIsVaultOwner = true;
    checks.relayerEthWei = relayerBal.toString();
    if (relayerBal === 0n) problems.push('RELAYER_HAS_NO_ETH');
  } catch (e: any) {
    // Do not echo the raw RPC exception to unauthenticated callers
    // (endpoint internals); log it and report the fixed code.
    console.error('health RPC check failed:', e?.message ?? String(e));
    problems.push('RPC_UNAVAILABLE');
  }
  const body = {
    status: 'active',
    protocol: 'A2A Escrow Monopoly Engine',
    version: VERSION,
    runtime: 'Cloudflare Workers (V8 Isolate)',
    organization: 'Paylane',
    chainId: expectedChainId,
    vault,
    configuredFeeSink: FEE_SINK,
    rpc,
    rpcEndpoints,
    ready: problems.length === 0,
    problems,
    checks
  };
  healthCache = { at: Date.now(), vault, body };
  return c.json(body);
});

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: any, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(Promise.all([
      handleCronSweep(env),
      reconcilePendingConfirmations(env)
    ]));
  }
};
