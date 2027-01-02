import { Hono } from 'hono';
import { createPublicClient, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import x402App, { loadDeal, rateLimit } from './x402';
import { createMcpApp } from './mcp';
import { createA2aApp } from './a2a';
import { createErc8004App } from './erc8004';
import { createDiscoveryApp } from './discovery';
import { createDashboardApp } from './dashboard';
import { handleCronSweep } from './cron';
import { reconcilePendingConfirmations } from './reconcile';
import { getSafetyCaps } from './utils/limits';
import { atomicToUsdc } from './utils/fees';
import {
  KNOWN_ROUTES,
  routePatternMatches,
  httpHardening,
  jsonBodyGuard,
  jsonBodyLimit,
  structuredError,
  structuredOnError
} from './utils/http';
import { createVerifyApp } from './verify';
import { createPaidApp } from './paid';
import { configuredRpcUrl, endpointState, failoverTransport, isRpcUrl, rpcUrlsForChain, MAINNET_RPC_URLS, RPC_READ_ATTEMPT_TIMEOUT_MS, SEPOLIA_RPC_URLS } from './utils/rpc';

export { IdempotencyDO } from './IdempotencyDO';
export { RelayerQueue } from './RelayerQueue';
export { DealExpiryDO } from './DealExpiryDO';

const app = new Hono();

// HTTP hardening (2026-12-27): request ids, security headers, cache
// discipline/ETags, structured error envelope — outermost so it wraps
// CORS and every sub-app. Then the root body limit (structured 413)
// and the malformed-JSON guard (400 INVALID_JSON, never a 500), so
// they cover /mcp, /dashboard and discovery too, not just x402 routes.
app.use('*', httpHardening());
app.use('*', jsonBodyLimit());
app.use('*', jsonBodyGuard());
app.onError(structuredOnError);

// CORS (read-everything build, 2026-12-27): browser-based agents and
// x402 clients need cross-origin reads plus access to the payment
// headers. The API is keyless and signature-authorized, so a wildcard
// origin grants nothing a direct caller does not already have;
// state-changing routes still require buyer signatures. Expose the
// x402 v1 + v2 payment headers so browser clients can read
// challenges/responses (PAYMENT-REQUIRED is the v2 name; this worker
// speaks v1 today and exposes both for forward compatibility).
app.use('*', async (c, next) => {
  if (c.req.method === 'OPTIONS') {
    return c.body(null, 204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, X-PAYMENT, PAYMENT-SIGNATURE, MCP-Protocol-Version, Mcp-Session-Id, X-Request-Id, If-None-Match',
      'Access-Control-Max-Age': '86400'
    });
  }
  await next();
  c.header('Access-Control-Allow-Origin', '*');
  c.header(
    'Access-Control-Expose-Headers',
    'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, Mcp-Session-Id, X-Request-Id, ETag, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After'
  );
});

app.route('/', x402App);

const VERSION = '7.1.0-monetized';
const VAULT_SEPOLIA = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f';
const VAULT_MAINNET = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
const VAULT_V2_SEPOLIA = '0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb';
const VAULT_V2_MAINNET = '0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA';
const VAULT_GUARDED_SEPOLIA = '0xe8bF615ebfD714c3D3CA7eef2c2dFD730F26E641';
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const USDC_MAINNET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const FEE_SINK = '0x44b28353654bf6E94687aD3af17583263c2d6834';
const ERC8004_AGENT_ID = 1242894;
const ERC8004_AGENT_REGISTRY =
  'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';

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

// The chain THIS deployment settles on, from the configured vault.
// Discovery must not imply one worker serves both chains: the Sepolia
// vaults exist for testing, but a worker configured for mainnet cannot
// settle a Sepolia deal (and vice versa) — an agent that signs for the
// wrong chainId just burns a signature.
function configuredChain(env: any): { chainId: number; vault: string; network: string } {
  const v = String(env?.VAULT_ADDRESS ?? VAULT_SEPOLIA);
  const sepolia =
    v.toLowerCase() === VAULT_SEPOLIA.toLowerCase() ||
    v.toLowerCase() === VAULT_V2_SEPOLIA.toLowerCase();
  return sepolia
    ? { chainId: 84532, vault: v, network: 'base-sepolia' }
    : { chainId: 8453, vault: v, network: 'base' };
}

// Read-everything surfaces (2026-12-27): remote MCP, ERC-8004 read
// hooks, discovery truth-ledger. Tool dispatch re-enters this app so
// MCP calls hit the real routes/env/rate limits.
app.use('/mcp', rateLimit(120));
app.use('/mcp-verify', rateLimit(120));
// Each call may open 5 outside pages: keep it from becoming a traffic relay.
app.use('/verify/*', rateLimit(20));
app.use('/paid/*', rateLimit(60));
app.use('/a2a', rateLimit(120));
app.use('/message:send', rateLimit(120));
app.use('/v1/message:send', rateLimit(120));
app.use('/tasks/*', rateLimit(120));
app.use('/v1/tasks/*', rateLimit(120));
app.use('/health', rateLimit(120));
app.use('/erc8004/*', rateLimit(60));
app.use('/dashboard', rateLimit(60));
app.use('/dashboard/*', rateLimit(60));
app.route(
  '/',
  createDashboardApp((env) => {
    const cfg = configuredChain(env);
    return {
      version: VERSION,
      chainId: cfg.chainId,
      vault: cfg.vault,
      vaultV2: cfg.chainId === 8453 ? VAULT_V2_MAINNET : VAULT_V2_SEPOLIA,
      feeSink: FEE_SINK,
      agentId: ERC8004_AGENT_ID,
      agentRegistry: ERC8004_AGENT_REGISTRY
    };
  })
);
app.route(
  '/',
  createMcpApp(async (req, env) => app.fetch(req, env))
);
app.route('/', createVerifyApp());
app.route('/', createPaidApp());
// Paylane Verify: read-only MCP profile (work, source and result checks
// only, no deal/wallet/fee tools) for directories that do not allow
// money-movement software. Additive; /mcp above is unchanged.
app.route(
  '/',
  createMcpApp(async (req, env) => app.fetch(req, env), 'verify')
);
app.route(
  '/',
  createErc8004App(
    (env, dealId) => loadDeal(env, dealId),
    (env) => {
      const cfg = configuredChain(env);
      return { chainId: cfg.chainId, vault: cfg.vault };
    }
  )
);
app.route(
  '/',
  createDiscoveryApp((env) => {
    const caps = getSafetyCaps(env ?? {});
    const cfg = configuredChain(env);
    const xc = configuredX402(env);
    return {
      version: VERSION,
      chainId: cfg.chainId,
      vault: cfg.vault,
      network: xc.network,
      usdc: xc.asset,
      minDealUsdc: atomicToUsdc(caps.minDealAtomic),
      maxDealUsdc: atomicToUsdc(caps.maxDealAtomic),
      dailyVolumeCapUsdc: atomicToUsdc(caps.dailyVolumeCapAtomic),
      v1Configured: configuredVaultIsV1(env)
    };
  })
);

// A2A protocol bindings (2026-12-28, a2acards #179): HTTP+JSON
// POST /message:send + GET /tasks/{id} and JSON-RPC SendMessage/GetTask
// at POST /a2a (and POST /), mapped onto the real /deals + /validate
// routes by internal dispatch — a task IS a deal (id = dealId).
app.route(
  '/',
  createA2aApp(async (req, env) => app.fetch(req, env))
);

// Agent discovery: agents (and test-live.js / register-agent.js) look here
// first. This was 404 on the live worker — every adapter that advertised
// discovery was pointing at a dead URL.
app.get('/.well-known/agent.json', (c) => {
  const caps = getSafetyCaps((c.env as any) ?? {});
  const v1Configured = configuredVaultIsV1(c.env as any);
  const cfg = configuredChain(c.env as any);
  return c.json({
    name: 'Paylane',
    description:
      'Paylane checks an agent\'s work against rules set up front and returns a repeatable, signed result. Buyers can require a passing check before USDC escrow releases. USDC escrow for AI agents on Base. Fees only at settlement; refunds return full principal. This deployment settles on ' +
      (cfg.chainId === 8453
        ? 'Base mainnet (chainId 8453) with real USDC'
        : 'Base Sepolia testnet (chainId 84532) with test USDC') +
      '; it does not settle the other chain. Release is executed by the operator key and requires a schema-valid deliverable AND the buyer ReleaseApproval signature. A held deal can opt in to verifyRequired: release then also requires a passing Paylane Verify result, bound to the deal, over the rules locked at funding — no pass, no pay. Funding is gasless by EIP-2612 USDC permit (sent with the settle call) or against a standing USDC allowance. Safety caps: 100 USDC/deal, 500 USDC/day. Not externally audited.',
    organization: 'Low Level Logic Labs LLC',
    protocol: 'Paylane',
    version: VERSION,
    configuredChainId: cfg.chainId,
    configuredVault: cfg.vault,
    chains: [cfg.chainId],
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
      providerProfile: 'GET /providers/:address',
      providerReputation: 'GET /providers/:address/reputation',
      registry: 'GET /registry',
      mcp: 'POST /mcp (remote MCP, streamable HTTP, keyless)',
      mcpVerify: 'POST /mcp-verify (Paylane Verify: read-only MCP — validate_work, check_sources, verify_result, validation_info; no deals, wallets or payments)',
      a2aMessageSend: 'POST /message:send (A2A HTTP+JSON; data part {payer,payee,amountRaw,expectedSchema} opens a deal and returns a Task id=dealId state TASK_STATE_INPUT_REQUIRED; {action:"validate",schema,data} validates)',
      a2aGetTask: 'GET /tasks/:id (A2A task = deal by dealId; unknown id -> 404 TaskNotFound -32001)',
      a2aJsonRpc: 'POST /a2a (A2A JSON-RPC 2.0: SendMessage, GetTask; aliases message/send, tasks/get; also POST /)',
      dealReceipt: 'GET /deals/:id/receipt',
      validate: 'POST /validate (standalone schema validation, free tier; paid $0.01/call planned)',
      validatePricing: 'GET /validate',
      receiptVerify: 'POST /receipts/verify',
      erc8004Reputation: 'GET /erc8004/reputation',
      erc8004Agent: 'GET /erc8004/agent',
      erc8004Feedback: 'GET /erc8004/feedback/:dealId',
      erc8004FeedbackCalldata: 'GET /erc8004/feedback/:dealId/calldata',
      llmsFull: 'GET /llms-full.txt',
      sdkManifest: 'GET /sdk-manifest.json',
      openapi: 'GET /openapi.json',
      x402Discovery: 'GET /.well-known/x402'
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
    universal: v1Configured
      ? {
          taskTypes: ['any'],
          milestones: false,
          splitRelease: false,
          chaining: 'parentDealId',
          note: 'Milestone/split release need the v2 vault; on this v1-configured worker those endpoints return 501 and no funds move.'
        }
      : {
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
      note: 'Fees only at settlement; refunds return full principal. Premium monthly fee is collected off-chain (Stripe/billing), not by this worker.',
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
        dashboard: 'GET /dashboard (human page) and GET /dashboard/data (public aggregates: totals, cap usage, recent settlements)',
        breakdowns: 'GET /revenue?range=day|week|month|all&taskType=&agent=',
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
      verifyRequired: 'Per-deal opt-in at creation (POST /deals verifyRequired:true, held mode only; rejected with instant mode or milestones). The rules are locked at funding. Release requires a passing Paylane Verify result bound to this deal (validate_work with deal_id) in addition to the schema-valid deliverable and the buyer\'s ReleaseApproval signature: a failed, expired, unsigned, or unbound Verify result releases nothing — no pass, no pay. The permissionless refund path after expiry is unchanged.',
      selection: 'POST /deals accepts an optional mode field ("instant" | "held"). Omitted = the amount-based default above. Milestones require held (mode:"instant" + milestones is rejected with MILESTONES_REQUIRE_HELD_MODE).'
    },
    disputes: {
      v1Vault: 'No on-chain dispute function. A held deal exits only by release (owner-executed; through the worker a release requires a schema-valid deliverable AND the buyer\'s ReleaseApproval signature — no release happens without both) or by the permissionless post-expiry refund, which returns the full amount to the buyer. If neither happens, the deal sits until expiry and then refunds to the buyer: a stalled v1 deal resolves in the buyer\'s favor, and the provider has no on-chain recourse.',
      v2Vault: 'raiseDispute (buyer or provider, once, only while HELD, free) freezes the deal — no release or split, and no refund, even after expiry — and starts a 14-day resolution deadline. Resolution is owner-only and binary (release the amount still held to the provider, or refund it to the buyer; no split). Dispute fee: 100 bps on the amount still held, charged on resolution win or lose, paid to feeSink and deducted from the payout (on a release the normal held fee also applies; referrer gets nothing; premium does not waive it). If the owner does not resolve within 14 days, resolution closes and the freeze lifts: anyone can then call refund() and the buyer recovers the full amount still held with NO dispute fee — no arbitration happened, so none is charged. The arbiter is the contract owner — a single key; ownership transfer is two-step (Ownable2Step: the new owner must accept), and arbitration follows ownership.',
      worker: 'POST /deals/:id/dispute opens a dispute on a funded held deal: the caller must be the deal\'s buyer or provider and prove it with an EIP-712 DisputeRaise signature over the on-chain deal id (401 without one, 403 for a non-party signature); the worker then submits raiseDisputeWithSig via the relayer and marks the deal disputed only after the chain call succeeds — worker state and chain state cannot diverge. POST /deals/:id/dispute/resolve (ADMIN_SECRET-gated, owner only) resolves it via the v2 vault\'s resolveDispute. On a v1-vault worker, dispute opening returns 501 VAULT_V1_NO_DISPUTES — v1 has no dispute function and the post-expiry refund is the remedy.'
    },
    signing: {
      note: 'Verify every field against the deal you asked for before signing: whoever controls the worker response controls what you are asked to sign. Set nonce to the dealId (POST /deals returns it that way): the worker refuses any other nonce, because the nonce is what ties your signature to one deal and its locked rules. Buyer signatures are checked with OpenZeppelin SignatureChecker (EOA ECDSA and ERC-1271 contract wallets).',
      dealIntent: {
        primaryType: 'DealIntent',
        domain: {
          name: 'A2AEscrowMonopolyEngine',
          version: '6',
          chainId: cfg.chainId,
          verifyingContract: cfg.vault
        },
        types: {
          DealIntent: [
            { name: 'buyer', type: 'address' },
            { name: 'provider', type: 'address' },
            { name: 'amount', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' },
            { name: 'expiry', type: 'uint64' },
            { name: 'mode', type: 'uint8' },
            { name: 'deliveryWindow', type: 'uint64' }
          ]
        },
        modeValues: { instant: 0, held: 1 },
        deliveryWindowNote:
          'Seconds from funding; 0 = the vault 1-hour floor. Expiry is only the funding deadline.'
      },
      releaseApproval: {
        primaryType: 'ReleaseApproval',
        domain: {
          name: 'A2AEscrowMonopolyEngine',
          version: '6',
          chainId: cfg.chainId,
          verifyingContract: cfg.vault
        },
        types: { ReleaseApproval: [{ name: 'dealId', type: 'bytes32' }] },
        note: 'Over the ON-CHAIN deal id. Required (with a schema-valid deliverable) for every held release through this worker.'
      },
      permit:
        'EIP-2612 USDC permit, only when POST /deals reports sign.permit.required; the response carries the exact permit typed data.'
    },
    limits: {
      minDealUsdc: atomicToUsdc(caps.minDealAtomic),
      maxDealUsdc: atomicToUsdc(caps.maxDealAtomic),
      dailyVolumeCapUsdc: atomicToUsdc(caps.dailyVolumeCapAtomic),
      note: 'Safety caps enforced at deal creation (POST /deals): a deal above maxDealUsdc is rejected with DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT; a deal below minDealUsdc is rejected with DEAL_BELOW_MINIMUM; a deal that would push trailing-24h committed volume over dailyVolumeCapUsdc is rejected with DAILY_VOLUME_CAP_EXCEEDED (a refund does not restore headroom until it ages out). Configured by worker vars MIN_DEAL_USDC / MAX_DEAL_USDC / DAILY_VOLUME_CAP_USDC; defaults 0.50 / 100 / 500 USDC, always on.'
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
      milestones: !v1Configured,
      splitRelease: !v1Configured,
      chaining: 'parentDealId',
      ...(v1Configured
        ? { note: 'Milestone/split release are v2-vault-only; this worker is configured for v1 and returns 501 for them.' }
        : {})
    },
    health: { status: 'active', protocol: 'Paylane', version: VERSION }
  });
});

// A2A-protocol standard Agent Card (A2A spec v1.0 shape, with the v0.3 `url`
// field kept alongside `supportedInterfaces` so older parsers still read it).
// The card declares both real bindings (HTTP+JSON /message:send +
// /tasks/{id}, JSON-RPC SendMessage/GetTask at /a2a — src/a2a.ts) and
// each skill names the endpoint that performs it.
// Served next to the richer Paylane-native /.well-known/agent.json — the card
// is the interoperable summary, agent.json is the full signing spec.
app.get('/.well-known/agent-card.json', (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    protocolVersion: '1.0',
    name: 'Paylane',
    description:
      'Paylane checks an agent\'s work against rules set up front and returns a repeatable, signed result. Buyers can require a passing check before USDC escrow releases. USDC escrow for AI-agent-to-agent payments on Base. A buyer agent commits to a JSON Schema for the deliverable; the provider is paid only after the deliverable validates against it. Small deals settle atomically; held deals sit on-chain in the escrow vault until released after verification or refunded in full after expiry (permissionless). Buyer signs DealIntent off-chain and the relayer submits; funding is gasless by EIP-2612 USDC permit (included with the settle call; the worker submits the permit before funding) or against a standing USDC allowance the buyer granted the vault — the buyer sends no transaction and needs no ETH on the permit path. The escrow desk is disabled: deals are created and settled through the API/MCP by the buyer directly. A held deal can opt in to verifyRequired — release requires a passing signed Paylane Verify check over the rules locked at funding (no pass, no pay). Fees (charged only at settlement/release): instant 1.5% flat; held 2% under 100 USDC, 1.5% at or above; minimum fee 0.001 USDC on instant settlements and 0.01 USDC on held settlements, never more than the deal; refunds are free and return full principal. Status: live on Base mainnet (chainId 8453), caps 100 USDC/deal and 500 USDC/day. This deployment settles Base mainnet only. A2A interface: HTTP+JSON POST /message:send + GET /tasks/{id} and JSON-RPC SendMessage/GetTask at POST /a2a — a task is an escrow deal (id = dealId, state TASK_STATE_INPUT_REQUIRED until the buyer signs the DealIntent and settles; no funds move at creation, this server never signs). Unaudited: no external audit has been completed; caps stay 100 USDC/deal and 500 USDC/day while unaudited. No streaming or push notifications (POST /message:stream returns -32004). Full REST + signing spec: /.well-known/agent.json.',
    url: origin,
    supportedInterfaces: [
      { url: origin, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
      { url: `${origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }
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
          'Open a USDC escrow deal between a buyer and a provider agent: A2A SendMessage (POST /message:send or JSON-RPC) with a data part, or POST /deals, with payer (buyer), payee (provider), amountRaw (atomic USDC string) and the expectedSchema the deliverable must validate against. Via A2A the result is a Task whose id is the dealId in state TASK_STATE_INPUT_REQUIRED (poll GET /tasks/{dealId}); no funds move until the buyer signs and settles. Returns the dealId and the exact DealIntent (and, when required, USDC permit) typed data for the buyer to sign off-chain. Pass mode:"held" to hold the funds on-chain at any amount; omitted, deals under 25 USDC default to instant and 25 USDC and up to held.',
        tags: ['escrow', 'payments', 'usdc', 'base', 'a2a'],
        examples: [
          'POST /deals {"payer":"0x…","payee":"0x…","amountRaw":"1000000","expectedSchema":{"type":"object","properties":{"done":{"type":"boolean"}},"required":["done"]}}'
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
        examples: ['POST /v2/x402/settle {dealId,intent:sign.dealIntent.message,signature,deliverablePayload}'],
        inputModes: ['application/json'],
        outputModes: ['application/json']
      },
      {
        id: 'release-held-deal',
        name: 'Release a held deal',
        description:
          'Release a held (on-chain) deal to its provider: POST /deals/{dealId}/release with a deliverable that validates against the deal’s expectedSchema AND the buyer’s EIP-712 ReleaseApproval signature over the on-chain deal id (releaseSignature field) — a release without the buyer’s signature is rejected (401/403), so a provider cannot release its own deal. The relayer calls the vault’s release(); the held fee schedule applies. Milestone and split releases need the v2 vault and return 501 on this v1-configured worker.',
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
      },
      {
        id: 'validate-deliverable',
        name: 'Validate a deliverable against a JSON Schema',
        description:
          'Check any JSON value against a JSON Schema without opening a deal: A2A SendMessage with data part {"action":"validate","schema":{…},"data":{…}} or POST /validate {schema, data}. Returns {valid, errors, schemaHash, dataHash}. Free tier (60 calls/min/IP); validation is included free inside every escrow deal.',
        tags: ['validation', 'json-schema', 'verification'],
        examples: ['POST /message:send {"message":{"messageId":"1","role":"user","parts":[{"data":{"action":"validate","schema":{"type":"object","required":["done"]},"data":{"done":true}}}]}}'],
        inputModes: ['application/json'],
        outputModes: ['application/json']
      }
    ]
  });
});

// ERC-8004 domain verification. This mirrors the registration file Cole
// registered on Base mainnet (agentId 1242894), with the minted agentId
// filled in and service endpoints resolved against the serving origin so
// the same document verifies whichever Paylane domain serves it.
app.get('/.well-known/agent-registration.json', (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'Paylane',
    description:
      'USDC escrow for AI-agent-to-agent payments on Base mainnet. A buyer agent commits to a JSON Schema for the deliverable; the provider is paid only after the deliverable validates against it. Instant settle for small deals, on-chain held escrow at any amount, permissionless full-principal refunds after expiry. Held deals can opt in to verifyRequired: release gated on a passing signed Paylane Verify check over rules locked at funding (no pass, no pay). Buyer signs off-chain (EIP-712 DealIntent + EIP-2612 permit) or funds against a standing USDC allowance; the relayer submits and pays gas. Fees: instant 1.5% flat; held 2% under 100 USDC, 1.5% at or above; refunds free. Caps $100/deal, $500/day. Not externally audited.',
    image:
      'https://raw.githubusercontent.com/colefx28-bot/paylane/main/assets/paylane-logo.svg',
    services: [
      {
        name: 'A2A',
        endpoint: `${origin}/.well-known/agent-card.json`,
        version: '1.0'
      },
      {
        name: 'web',
        endpoint: `${origin}/.well-known/agent.json`
      },
      {
        name: 'MCP',
        endpoint: `${origin}/mcp`,
        version: '2025-06-18'
      }
    ],
    x402Support: true,
    supportedTrust: ['reputation'],
    registrations: [
      {
        agentId: ERC8004_AGENT_ID,
        agentRegistry: ERC8004_AGENT_REGISTRY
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

> USDC escrow for AI-agent-to-agent payments on Base. A buyer agent commits to a JSON Schema for the deliverable; the provider is paid only after the deliverable validates against it. A held deal can also opt in to verifyRequired: the deliverable must pass a signed Paylane Verify check over the rules locked at funding — no pass, no pay. Status: live on Base mainnet (chainId 8453) with real USDC, caps 100 USDC/deal and 500 USDC/day. This deployment settles mainnet only; the Sepolia vaults below exist for testing and are not settled by this worker. Safety caps are always on: 100 USDC/deal, 500 USDC/day.

Paylane is the trust layer for agent commerce: agents can pay each other with plain transfers or x402, but nothing checks the work before the money moves. Paylane does. Small deals settle atomically after schema verification; held deals are escrowed on-chain in the Paylane vault and are either released after the deliverable validates or refunded in full after expiry. The buyer never sends a transaction and never needs ETH — it signs an EIP-712 DealIntent (and, when required, an EIP-2612 USDC permit) off-chain, and the Paylane relayer submits the transactions and pays the gas.

## Fees

Charged only when a deal settles or is released. Refunds are free and return 100% of principal.

- Instant settle: 1.5% flat
- Held escrow: 2% under 100 USDC; 1.5% at or above 100 USDC
- Minimum fee: 0.001 USDC on instant settlements, 0.01 USDC on held settlements, never more than the settled amount
- Dispute resolution (v2 vault): 1%, charged only on resolution (a dispute the owner lets time out refunds in full with no dispute fee)
- Volume discounts, premium zero-fee deals and a 20% referrer share of the fee exist ONLY on the v2 (universal) vault. The v2 vault is deployed (Base mainnet 0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA) but is not the configured vault; the currently configured v1 vault charges the base schedule above to every buyer — none of those features apply.

## Safety properties

- Held escrow is available at ANY amount (pass mode:"held" to POST /deals); deals under 25 USDC default to instant, 25 USDC and up default to held
- Instant settlement is final, so explicit instant is rejected at or above 25 USDC — larger deals must use the held path with its refund route
- Permissionless refund: after a held deal's expiry, anyone can call refund(dealId) on the vault and the buyer receives the full principal; no operator approval, no fee
- Safety caps are always on: max 100 USDC per deal and 500 USDC settled volume per trailing 24h by default (worker-configurable)
- Deliverable schema validation happens before any funds move; a mismatch settles nothing
- Release additionally requires the buyer's own EIP-712 ReleaseApproval signature over the deal — presenting a schema-valid deliverable alone is not enough, so a provider cannot release its own deal
- Verify-gated release (opt-in per deal): create a held deal with verifyRequired:true and release requires a passing Paylane Verify result bound to the deal, over the rules locked at funding. A failed, expired, or unsigned result releases nothing; the expiry refund path is unchanged

## Disputes and trust assumptions

- Release of a held deal is executed by the operator (owner/relayer) key, triggered through the API by presenting a deliverable that validates against the deal's expectedSchema AND the buyer's EIP-712 ReleaseApproval signature over the deal. No release happens without both; the buyer cannot veto a release it has signed for, and a provider cannot release its own deal.
- v1 vault: there is no dispute function (the API returns 501 VAULT_V1_NO_DISPUTES). A held deal that is never released simply sits until expiry, after which the permissionless refund returns the full amount to the buyer — a stalled v1 deal resolves in the buyer's favor, and the provider has no on-chain recourse.
- v2 vault (deployed, not the configured vault): buyer or provider can raise a dispute once while the deal is held (via the API with an EIP-712 DisputeRaise signature; the worker submits raiseDisputeWithSig on-chain), freezing it — no release or refund, even after expiry — and starting a 14-day resolution deadline. Resolution is owner-only and binary — release the amount still held to the provider or refund it to the buyer; there is no split. The dispute fee is 1% of the amount still held, charged on resolution either way and deducted from the payout. If the owner does not resolve within 14 days, resolution closes and anyone can call refund(): the buyer recovers the full amount still held with NO dispute fee. The arbiter is the contract owner, a single key; ownership transfer is two-step (the new owner must accept).

## How Paylane differs

Silence settles there. Schema settles here. Comparable agent escrow
(AGIRAILS/ACTP) declares accepts/returns as free text and its docs state
undisputed delivery settles after the dispute window "without on-chain
proof verification" — the buyer must notice bad work in ~48h and post a
bond to fight it. Paylane machine-validates the deliverable against the
buyer's committed JSON Schema before any funds move: no valid output, no
release, no vigilance tax. Fee honesty: on a $1 deal Paylane takes
$0.015 vs their $0.05 minimum-fee floor; above $5 their 1% beats our
1.5% and we do not claim otherwise. Caps are $100/deal and $500/day while the service scales.

## How a deal works

1. POST /deals with payer (buyer), payee (provider), amountRaw (atomic USDC string, 6 decimals) and expectedSchema — returns the dealId plus the exact DealIntent/permit typed data to sign
2. Buyer signs the DealIntent off-chain and funds gaslessly: when POST /deals reports sign.permit.required, sign the EIP-2612 USDC permit and include it with the settle call — the worker submits the permit before funding, and the buyer needs no ETH. A standing USDC allowance granted to the vault also works and skips the permit. (The escrow desk is disabled; there is no desk step — deals are created and settled through the API/MCP by the buyer directly.)
3. POST /v2/x402/settle with the signed payload and the deliverable — validated against expectedSchema, then settled on-chain by the relayer
4. Held deals: POST /deals/{dealId}/release with a validating deliverable and the buyer's ReleaseApproval signature, or POST /deals/{dealId}/refund after expiry

## Endpoints

- Health: GET /health
- Create deal: POST /deals
- Verify-gated deal: POST /deals with verifyRequired:true (held mode); Verify MCP (read-only, 4 tools): POST /mcp-verify
- Get deal: GET /deals/{dealId}
- Settle: POST /v2/x402/settle
- Release held deal: POST /deals/{dealId}/release
- Refund held deal: POST /deals/{dealId}/refund
- Fee quote: GET /fees/quote?amountUsdc=10&mode=instant
- Registry (vaults, fees, caps): GET /registry

## Contracts (Base mainnet)

- Escrow vault (v1): 0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d
- USDC: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
- Explorer: https://basescan.org

## Contracts (Base Sepolia testnet)

- Escrow vault (v1): 0xdbe6429d7f436Bded3F1e620c7878afe18fD221f
- Escrow vault (signed, testnet): ${VAULT_GUARDED_SEPOLIA} — EscrowVaultGuarded: operator-only deal submission, release requires the buyer's ReleaseApproval signature on-chain
- USDC: 0x036CbD53842c5426634e7929541eC2318f3dCF7e
- Explorer: https://sepolia.basescan.org

## Links

- [Full discovery document (agent.json)](${origin}/.well-known/agent.json): addresses, fee schedule, deal modes, safety caps, and the complete DealIntent/permit signing spec
- [A2A agent card](${origin}/.well-known/agent-card.json)
- [Registry](${origin}/registry)
- [Worker source and framework adapters (GitHub)](https://github.com/colefx28-bot/a2a-escrow-worker): LangChain, Vercel AI SDK, Eliza, and A2A tool definitions, plus TypeScript and Python SDKs
- [Contract source (GitHub)](https://github.com/colefx28-bot/paylane): EscrowVault contracts and test suite
- MCP server: remote keyless streamable-HTTP at POST ${origin}/mcp (13 tools); a stdio wrapper (paylane-mcp) also ships in the project source (mcp/ directory)
- [Full document (llms-full.txt)](${origin}/llms-full.txt)
- [SDK manifest / truth ledger](${origin}/sdk-manifest.json)
- [OpenAPI](${origin}/openapi.json)
- Validation receipts: GET /deals/{dealId}/receipt; provider profile: GET /providers/{address}; provider reputation: GET /providers/{address}/reputation; ERC-8004: GET /erc8004/reputation, GET /erc8004/agent
- [Human dashboard](${origin}/dashboard): live health, totals, cap usage, recent settlements (read-only); aggregates at GET /dashboard/data
- [Website](https://pay-lane.com): product page
- Operator: Low Level Logic Labs LLC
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
Allow: /llms-full.txt
Allow: /sdk-manifest.json
Allow: /openapi.json
Allow: /.well-known/x402
Allow: /registry
Allow: /health
Disallow: /admin/
`;
  return c.text(body, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
});


// RFC 9116 security.txt (live audit 2026-12-27: was 404). Contact is
// the Paylane operator mailbox; no policy page exists yet, so none is
// claimed. Served at both the standard well-known path and /security.txt.
const securityTxt = (c: any) => {
  const origin = new URL(c.req.url).origin;
  const body = [
    'Contact: mailto:Cole@pay-lane.com',
    'Expires: 2027-12-27T00:00:00.000Z',
    'Preferred-Languages: en',
    `Canonical: ${origin}/.well-known/security.txt`,
    ''
  ].join('\n');
  return c.text(body, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
};
app.get('/.well-known/security.txt', securityTxt);
app.get('/security.txt', securityTxt);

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
// Request coalescing (live audit 2026-12-27: /health median 3.3 s —
// every cache miss in a fresh isolate paid full RPC latency, and
// concurrent misses each paid it separately). Concurrent misses for
// the same vault now share ONE computation; the result still lands
// in the short cache above, and ready stays exactly as computed —
// coalescing shares work, it never upgrades a degraded verdict.
let healthInflight: { vault: string; promise: Promise<Record<string, unknown>> } | null = null;

// A configured BASE_RPC_URL may embed an API key (path/query/userinfo);
// /health is unauthenticated, so only built-in public endpoints are
// echoed in full — a configured endpoint is reduced to its origin.
function redactRpcUrl(u: string): string {
  if (MAINNET_RPC_URLS.includes(u) || SEPOLIA_RPC_URLS.includes(u)) return u;
  try {
    return new URL(u).origin + '/…';
  } catch {
    return '[configured]';
  }
}

app.get('/health', async (c) => {
  const vault = (((c.env as any)?.VAULT_ADDRESS as string) || VAULT_SEPOLIA) as `0x${string}`;
  if (
    healthCache &&
    healthCache.vault === vault &&
    Date.now() - healthCache.at < (healthCache.body.ready ? 30_000 : 5_000)
  ) {
    return c.json(healthCache.body);
  }
  if (!healthInflight || healthInflight.vault !== vault) {
    const promise = computeHealth(c.env as any, vault).finally(() => {
      if (healthInflight?.promise === promise) healthInflight = null;
    });
    healthInflight = { vault, promise };
  }
  return c.json(await healthInflight.promise);
});

const MULTICALL_VIEW_ABI = parseAbi([
  'function getChainId() view returns (uint256)',
  'function getEthBalance(address) view returns (uint256)'
]);

async function computeHealth(env: any, vault: `0x${string}`): Promise<Record<string, unknown>> {
  // Chain follows the configured deployment: BASE_RPC_URL decides the
  // endpoint (sepolia in the URL => Sepolia, else mainnet); without it,
  // a mainnet vault address means mainnet and anything else Sepolia.
  // Calls go through the ordered RPC failover list (utils/rpc.ts):
  // the configured endpoint first, built-in endpoints for the same
  // chain family after it, short per-attempt timeout. All endpoints
  // down still means RPC_UNAVAILABLE — fail closed.
  const envRpc = configuredRpcUrl(env ?? {});
  const isMainnet = envRpc
    ? !envRpc.includes('sepolia')
    : vault.toLowerCase() === VAULT_MAINNET.toLowerCase() ||
      vault.toLowerCase() === VAULT_V2_MAINNET.toLowerCase();
  const expectedChainId = isMainnet ? base.id : baseSepolia.id;
  const rpcEndpoints = rpcUrlsForChain(isMainnet, envRpc);
  const rpc = rpcEndpoints[0];
  const problems: string[] = [];
  const warnings: string[] = [];
  const checks: Record<string, unknown> = {};
  // Config truthfulness (ops review 2026-12-27): ready must mean "a deal
  // submitted now can settle", not just "RPC answers". Previously the
  // relayer was hardcoded to the vault owner and relayerIsVaultOwner was
  // unconditionally true, so a missing/rotated RELAYER_PRIVATE_KEY, a
  // missing RELAYER_ALLOW_MAINNET opt-in, a dropped binding, or MOCK_MODE
  // (fake tx hashes, no chain settlement) all still reported ready:true.
  const envAny = env ?? {};
  let relayerAddress: string | null = null;
  try {
    if (!envAny.RELAYER_PRIVATE_KEY) throw new Error('unset');
    relayerAddress = privateKeyToAccount(envAny.RELAYER_PRIVATE_KEY).address;
  } catch {
    problems.push('RELAYER_KEY_MISSING_OR_INVALID');
  }
  checks.relayerKeyBound = relayerAddress !== null;
  if (isMainnet && envAny.RELAYER_ALLOW_MAINNET !== '1') {
    problems.push('RELAYER_ALLOW_MAINNET_NOT_SET');
  }
  if (envAny.MOCK_MODE === 'true') problems.push('MOCK_MODE_ENABLED');
  if (envAny.FEE_SINK_ADDRESS && String(envAny.FEE_SINK_ADDRESS).toLowerCase() !== FEE_SINK.toLowerCase()) {
    problems.push('FEE_SINK_ADDRESS_VAR_MISMATCHES_CODE_CONSTANT');
  }
  const bindingNames = ['DEALS_KV', 'RELAYER_QUEUE', 'IDEMPOTENCY_DO', 'DEAL_EXPIRY'];
  const missingBindings = bindingNames.filter((b) => !envAny[b]);
  checks.bindingsPresent = Object.fromEntries(bindingNames.map((b) => [b, !!envAny[b]]));
  for (const b of missingBindings) problems.push(`BINDING_MISSING:${b}`);
  checks.adminSecretSet = !!envAny.ADMIN_SECRET;
  if (!envAny.ADMIN_SECRET) warnings.push('ADMIN_SECRET_NOT_SET_ADMIN_ENDPOINTS_DISABLED');
  checks.deploymentVersionId = envAny.CF_VERSION_METADATA?.id ?? null;
  // Depth detail (hardening pass): every value below is read straight
  // from config/the checks above — nothing here can turn a problem
  // into a pass; `ready` is still problems.length === 0.
  checks.computedAt = new Date().toISOString();
  // A dedicated endpoint keeps settlements off shared, rate-limited ones.
  checks.rpcDedicated = isRpcUrl(envAny.BASE_RPC_SECRET_URL);
  if (envAny.BASE_RPC_SECRET_URL && !checks.rpcDedicated) warnings.push('BASE_RPC_SECRET_URL_NOT_AN_HTTPS_URL_IGNORED');
  else if (!checks.rpcDedicated) warnings.push('NO_DEDICATED_RPC_USING_PUBLIC_ENDPOINTS');
  checks.rpcEndpointCount = rpcEndpoints.length;
  checks.rpcAttemptTimeoutMs = RPC_READ_ATTEMPT_TIMEOUT_MS;
  checks.mockMode = envAny.MOCK_MODE === 'true';
  checks.relayerAllowMainnet = envAny.RELAYER_ALLOW_MAINNET === '1';
  checks.adminEndpointsEnabled = !!envAny.ADMIN_SECRET;
  const caps = getSafetyCaps(envAny);
  checks.caps = {
    minDealUsdc: atomicToUsdc(caps.minDealAtomic),
    maxDealUsdc: atomicToUsdc(caps.maxDealAtomic),
    dailyVolumeCapUsdc: atomicToUsdc(caps.dailyVolumeCapAtomic)
  };
  try {
    const client = createPublicClient({
      chain: isMainnet ? base : baseSepolia,
      transport: failoverTransport(rpcEndpoints)
    });
    const timed = <T>(p: Promise<T>) =>
      Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('RPC_TIMEOUT_15S')), 15000))]);
    // ONE eth_call through Multicall3 instead of six parallel requests:
    // six at once is what trips public rate limits, and any one failing
    // reported the whole RPC as down. owner() answering proves the vault
    // has code, so a separate getCode is not needed.
    const mc = client.chain.contracts.multicall3.address;
    const [chainId, owner, feeSink, paused, relayerBal] = (await timed(
      client.multicall({
        allowFailure: false,
        contracts: [
          { address: mc, abi: MULTICALL_VIEW_ABI, functionName: 'getChainId' },
          { address: vault, abi: VAULT_ABI, functionName: 'owner' },
          { address: vault, abi: VAULT_ABI, functionName: 'feeSink' },
          { address: vault, abi: VAULT_ABI, functionName: 'paused' },
          { address: mc, abi: MULTICALL_VIEW_ABI, functionName: 'getEthBalance', args: [(relayerAddress ?? '0x890598dDD178a78cf840419c9121b412C7CCa0EC') as `0x${string}`] }
        ] as any
      })
    )) as [bigint, string, string, boolean, bigint];
    checks.rpcChainId = Number(chainId);
    if (Number(chainId) !== expectedChainId) problems.push(`RPC_CHAIN_MISMATCH: expected ${expectedChainId}, got ${chainId}`);
    checks.vaultHasCode = true;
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
    checks.relayer = relayerAddress;
    checks.relayerIsVaultOwner =
      relayerAddress !== null &&
      relayerAddress.toLowerCase() === (owner as string).toLowerCase();
    checks.relayerEthWei = relayerBal.toString();
    // Gas runway: zero is not the failure line — the relayer stops
    // settling well before that. <0.0002 ETH = ready:false;
    // <0.001 ETH = warning so a top-up happens before it bites.
    if (relayerBal < 200_000_000_000_000n) problems.push('RELAYER_ETH_CRITICALLY_LOW');
    else if (relayerBal < 1_000_000_000_000_000n) warnings.push('RELAYER_ETH_LOW');
  } catch (e: any) {
    // Do not echo the raw RPC exception to unauthenticated callers
    // (endpoint internals); log it and report the fixed code.
    console.error('health RPC check failed:', e?.message ?? String(e));
    // An answer that is not this vault is a config problem, not an outage.
    const noVault = /returned no data|reverted/i.test(String(e?.message ?? ''));
    if (noVault) checks.vaultHasCode = false;
    problems.push(noVault ? 'VAULT_NOT_FOUND_AT_ADDRESS' : 'RPC_UNAVAILABLE');
  }
  // From the last 30 s in this isolate: which endpoint is refusing us?
  checks.rpcEndpointState = Object.fromEntries(rpcEndpoints.map((u) => [redactRpcUrl(u), endpointState(u)]));
  checks.cacheTtlMs = problems.length === 0 ? 30_000 : 5_000;
  checks.summary = {
    config: problems.some((x) =>
      /RELAYER_KEY|ALLOW_MAINNET|MOCK_MODE|FEE_SINK_ADDRESS_VAR|BINDING_MISSING/.test(x)
    )
      ? 'problem'
      : 'ok',
    rpc: problems.includes('RPC_UNAVAILABLE')
      ? 'unavailable'
      : problems.some((x) => x.startsWith('RPC_CHAIN_MISMATCH'))
        ? 'chain-mismatch'
        : 'ok',
    vault:
      checks.vaultHasCode === undefined
        ? 'unknown'
        : checks.vaultHasCode && !checks.vaultPaused &&
            !problems.some((x) => x.startsWith('VAULT_OWNER') || x.startsWith('VAULT_FEESINK'))
          ? 'ok'
          : 'problem',
    relayer:
      !checks.relayerKeyBound
        ? 'problem'
        : checks.relayerIsVaultOwner === undefined
          ? 'unknown'
          : checks.relayerIsVaultOwner && !problems.includes('RELAYER_ETH_CRITICALLY_LOW')
            ? 'ok'
            : 'problem'
  };
  const body = {
    // NOTE: HTTP status stays 200 even when ready:false (existing
    // clients/tests); monitors MUST assert ready===true, not just 200.
    status: problems.length === 0 ? 'active' : 'degraded',
    protocol: 'Paylane',
    version: VERSION,
    runtime: 'Cloudflare Workers (V8 Isolate)',
    organization: 'Low Level Logic Labs LLC',
    chainId: expectedChainId,
    vault,
    configuredFeeSink: FEE_SINK,
    rpc: redactRpcUrl(rpc),
    rpcEndpoints: rpcEndpoints.map(redactRpcUrl),
    ready: problems.length === 0,
    problems,
    warnings,
    checks
  };
  healthCache = { at: Date.now(), vault, body };
  return body;
}


// JSON 404/405 envelope (live audit 2026-12-27: unknown routes were
// Hono's plain-text 404 and DELETE /health was 404, not 405). A path
// that exists under other methods answers 405 with Allow; anything
// else is a structured 404. Keep this table in sync with the routes
// registered above and in the sub-apps.
app.notFound((c) => {
  const pathname = new URL(c.req.url).pathname;
  const allowed = [...new Set(KNOWN_ROUTES.filter(([, pat]) => routePatternMatches(pat, pathname)).map(([m]) => m))];
  if (allowed.length > 0 && !allowed.includes(c.req.method)) {
    const allow = [...allowed, 'OPTIONS'].join(', ');
    const res = structuredError(c, 405, 'METHOD_NOT_ALLOWED',
      `${c.req.method} is not supported on ${pathname}; use ${allowed.join(' or ')}.`, { allow: allowed });
    res.headers.set('Allow', allow);
    return res;
  }
  return structuredError(c, 404, 'NOT_FOUND', `No route matches ${c.req.method} ${pathname}. See /.well-known/agent.json for the endpoint list.`);
});

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: any, ctx: ExecutionContext): Promise<void> {
    // allSettled + log: Promise.all let one failing sweep mask the
    // other and left no trace in Workers Logs (ops review 2026-12-27).
    // Dispatch by trigger (security review 2026-12-27): every trigger
    // ran BOTH jobs, so the full-KV-list refund sweep ran every
    // 2 minutes
    // (O(all deal records) KV reads, amplified by unauthenticated
    // deal creation). Reconcile (pending confirmations) is the 2-min
    // job; the refund sweep is hourly (DealExpiryDO alarms are the
    // primary refund path). Unknown triggers run both (fail-safe).
    // wrangler currently defines only the 2-min trigger, so the sweep
    // rides the top-of-hour invocation of it; an hourly trigger (if
    // re-added) runs both. Unknown triggers run both (fail-safe).
    // Verify-gate retries do NOT run here: automatic retries were
    // cut from the verifyRequired draft in round 4 (the seller
    // resubmits a delivery instead — see src/x402.ts).
    const topOfHour = new Date(event.scheduledTime).getUTCMinutes() === 0;
    const jobDefs: Array<[string, Promise<void>]> =
      event.cron === '*/2 * * * *' && !topOfHour
        ? [
            ['reconcilePendingConfirmations', reconcilePendingConfirmations(env)]
          ]
        : [
            ['cronSweep', handleCronSweep(env)],
            ['reconcilePendingConfirmations', reconcilePendingConfirmations(env, { fullScan: true })]
          ];
    const jobs = jobDefs.map(([, j]) => j);
    ctx.waitUntil(
      Promise.allSettled(jobs).then(
        (results) => {
          const names = jobDefs.map(([n]) => n);
          results.forEach((r, i) => {
            if (r.status === 'rejected') {
              console.error(`scheduled ${names[i]} failed:`, r.reason?.message ?? String(r.reason));
            }
          });
        }
      )
    );
  }
};
