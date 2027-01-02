import { Hono } from 'hono';
import { jsonBodyLimit, structuredOnError } from './utils/http';
import { Address, keccak256, parseAbi, verifyTypedData } from 'viem';
import { DealIntent, RelayerRequest } from './types';
import {
  DEAL_INTENT_TYPES,
  DISPUTE_RAISE_TYPES,
  MILESTONE_RELEASE_APPROVAL_TYPES,
  RELEASE_APPROVAL_TYPES,
  SPLIT_RELEASE_APPROVAL_TYPES,
  ZERO_ADDRESS,
  deriveDealId,
  disputeRaiseMessage,
  escrowDomain,
  intentMessage,
  milestoneReleaseApprovalMessage,
  releaseApprovalMessage,
  splitReleaseApprovalMessage,
  validateIntentShape
} from './utils/dealIntent';
import { atomicToUsdc, quoteFee, quoteZeroFee, usdcToAtomic } from './utils/fees';
import { deliverableErrors, schemaProblem } from './utils/schema';
import { semanticErrors, semanticProblem, SEMANTIC_EXAMPLE } from './utils/semantic';
import { canonicalHash } from './utils/canonical';
import { PERMIT_TYPES, permitDomain, permitParts, verifyPermit, buildVerdict, deskDeliverMessage, deskWorkMessage, deskAuthorizeMessage, usdcDomainName, verifyPartyMessage } from './utils/desk';
import { envForDeal, publicClientForEnv, publicClientForVault, storedVaultAddress } from './utils/rpc';
import { checkWork, validateSealedResult } from './verify';
import { buildReceipt, dealHasReceipt, receiptSignerAddress, signReceipt, verifyReceipt } from './utils/receipt';
import { getCommittedVolume, getSafetyCaps } from './utils/limits';
import { pendingAdd } from './utils/pending';
import {
  bucketize,
  getBuyerVolume,
  getRevenueForDeal,
  groupBy,
  isPremiumBuyer,
  listRevenueRecords,
  recordRevenue,
  recordZeroFeeRefund
} from './utils/revenue';

type Bindings = {
  LEGACY_VAULT_ADDRESS?: string;
  IDEMPOTENCY_DO: DurableObjectNamespace;
  RELAYER_QUEUE: DurableObjectNamespace;
  DEAL_EXPIRY: DurableObjectNamespace;
  DEALS_KV: KVNamespace;
  VAULT_ADDRESS: Address;
  ADMIN_SECRET?: string;
  // Safety caps (USDC decimal strings) — see utils/limits.ts. Unset or
  // invalid => conservative defaults (100 per deal / 500 daily); always on.
  MAX_DEAL_USDC?: string;
  DAILY_VOLUME_CAP_USDC?: string;
  MIN_DEAL_USDC?: string;
  // Dedicated receipt-signing secret (see utils/receipt.ts). Unset =>
  // unsigned receipts; malformed => receipt route fails closed.
  RECEIPT_SIGNING_KEY?: string;
  // Read only to refuse receipt-signing with the relayer key.
  RELAYER_PRIVATE_KEY?: string;
  BASE_RPC_URL?: string;
  BASE_RPC_SECRET_URL?: string;
  DESK_ENABLED?: string;
  // While the desk is off: the one buyer address allowed to use it.
  DESK_TEST_BUYER?: string;
};

const app = new Hono<{ Bindings: Bindings }>();

// --- Request hygiene (security review 2026-12-27) -------------------------
// No body-size limit existed anywhere: a multi-MB JSON body was parsed,
// schema-compiled and validated at full size on unauthenticated routes.
// 1 MiB is far above any legitimate deal/settle payload (schemas cap at
// 16 KiB) and bounds parse/validate CPU per request.
app.use('*', jsonBodyLimit());

// Per-IP fixed-window rate limit for state-changing routes. In-memory
// per isolate (zero KV cost; Cloudflare may run several isolates, so
// this is a flood brake, not a precise quota — the precise per-IP
// limits belong in Cloudflare rate-limit rules at deploy, see M7).
// Only CF-Connecting-IP is trusted: Cloudflare sets/overwrites it on
// every request to workers.dev, so it cannot be spoofed by the caller;
// X-Forwarded-For is caller-controlled and deliberately NOT used.
// Requests without the header (local dev / in-process tests) are not
// limited here.
const rateWindows = new Map<string, { count: number; windowStart: number }>();
export function rateLimit(limitPerMinute: number) {
  return async (c: any, next: any) => {
    const ip = c.req.header('CF-Connecting-IP');
    if (!ip) return next();
    const now = Date.now();
    const key = `${c.req.method}:${new URL(c.req.url).pathname.split('/')[1] ?? ''}:${ip}`;
    const rec = rateWindows.get(key);
    if (!rec || now - rec.windowStart >= 60_000) {
      if (rateWindows.size > 10_000) rateWindows.clear();
      rateWindows.set(key, { count: 1, windowStart: now });
      c.header('X-RateLimit-Limit', String(limitPerMinute));
      c.header('X-RateLimit-Remaining', String(Math.max(0, limitPerMinute - 1)));
      c.header('X-RateLimit-Reset', String(Math.ceil((now + 60_000) / 1000)));
      return next();
    }
    rec.count += 1;
    const resetSec = Math.ceil((rec.windowStart + 60_000) / 1000);
    c.header('X-RateLimit-Limit', String(limitPerMinute));
    c.header('X-RateLimit-Remaining', String(Math.max(0, limitPerMinute - rec.count)));
    c.header('X-RateLimit-Reset', String(resetSec));
    if (rec.count > limitPerMinute) {
      c.header('Retry-After', String(Math.max(1, resetSec - Math.floor(now / 1000))));
      return c.json({ error: 'RATE_LIMITED', detail: 'Too many requests from this IP; retry in a minute.' }, 429);
    }
    return next();
  };
}
app.use('/deals', rateLimit(30));
app.use('/services', rateLimit(30));
app.use('/v2/x402/settle', rateLimit(60));
app.use('/x402/settle', rateLimit(60));
app.use('/verify-escrow', rateLimit(60));
app.use('/validate', rateLimit(60));
app.use('/receipts/*', rateLimit(60));
app.use('/deals/*', rateLimit(60));
app.use('/providers/*', rateLimit(60));
app.use('/fees', rateLimit(120));
app.use('/fees/*', rateLimit(120));
app.use('/revenue', rateLimit(60));
app.use('/revenue/*', rateLimit(60));

// Unhandled throws (malformed JSON bodies, KV errors, ...) must return
// a clean JSON 500 — never a stack trace or internal message.
app.onError(structuredOnError);
// No sub-app notFound: the root app owns the JSON 404/405 envelope
// (with Allow) for the whole surface.

// --- Deliverable schema validation -------------------------------------
// Implemented in utils/schema.ts with a pure-interpreter validator
// (@cfworker/json-schema). ajv was removed 2026-12-27: its compile()
// uses `new Function`, which Cloudflare Workers forbids, so deal
// creation and settle validation threw in production while local
// (Node) tests passed. See utils/schema.ts for parity/hardening notes.

const HELD_TIER_THRESHOLD = 25_000_000n;

// Deal-creation input bounds (security review L1/L2).
const MIN_EXPIRY_SECONDS = 60;
const MAX_EXPIRY_SECONDS = 7_776_000; // 90 days
const MAX_MILESTONES = 100;
// Cap on the serialized expectedSchema accepted at deal creation
// (audit fix 2026-12-25, see the compile check in POST /deals).
const MAX_SCHEMA_CHARS = 16_384;

// Settle-time bound on how far past the deal's own expiry a signed
// intent's expiry may run (security review M6). The SDK defaults intent
// expiry to the deal's expiresAt; the grace covers that plus clock skew.
const INTENT_EXPIRY_GRACE_SECONDS = 300;

// Dispute resolution window, mirroring the v2 vault's DISPUTE_TIMEOUT:
// the owner has 14 days from the raise to resolve; after that the
// dispute can no longer be resolved and refund() unfreezes in the
// buyer's favor with no dispute fee.
const DISPUTE_TIMEOUT_SECONDS = 14 * 24 * 60 * 60;

// Live v1 vaults (Sepolia + Base mainnet, deployed 2026-12-27).
// Milestone/split release need the v2 vault; while VAULT_ADDRESS is
// either v1 address those endpoints 501.
export const V1_VAULT_ADDRESS = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f';
export const V1_MAINNET_VAULT_ADDRESS = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
// v2 (universal) vaults, Sepolia + Base mainnet. chainIdForVault must
// map the Sepolia ones to Sepolia — the old address-sniffing returned
// MAINNET for every non-v1 address, which would have computed v2
// EIP-712 domains for the wrong chain (audit fix 2026-12-25).
export const V2_VAULT_ADDRESS = '0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb';
export const V2_MAINNET_VAULT_ADDRESS = '0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA';
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const USDC_MAINNET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const FEE_SINK = '0x44b28353654bf6E94687aD3af17583263c2d6834';
const CHAIN_SEPOLIA = 84532;
const CHAIN_MAINNET = 8453;

// EscrowVaultGuarded (Base Sepolia, deployed 2027-01-01, testnet only):
// the v1 contract plus two rules moved on-chain — fund/fundAndSettle
// are operator-only, and release(dealId, buyerSignature) verifies the
// buyer's ReleaseApproval in the contract. NOT on mainnet.
export const GUARDED_SEPOLIA_VAULT_ADDRESS = '0xe8bF615ebfD714c3D3CA7eef2c2dFD730F26E641';

export function isGuardedVaultAddress(vault?: string | null): boolean {
  return !!vault && vault.toLowerCase() === GUARDED_SEPOLIA_VAULT_ADDRESS.toLowerCase();
}

function isV1Vault(env: { VAULT_ADDRESS: Address }): boolean {
  const v = (env.VAULT_ADDRESS ?? '').toLowerCase();
  // The Guarded vault is v1-family for every WORKER-side decision this
  // helper drives (fee schedule, milestone/split/dispute 501 gates):
  // it charges the v1 schedule and has no v2 functions. Its release
  // CALL SHAPE is not decided here — that is isGuardedVaultAddress's
  // job, at the release paths.
  return v === V1_VAULT_ADDRESS.toLowerCase() || v === V1_MAINNET_VAULT_ADDRESS.toLowerCase() || isGuardedVaultAddress(v);
}

export function chainIdForVaultAddress(vault?: string | null): number {
  const v = (vault ?? '').toLowerCase();
  return v === V1_VAULT_ADDRESS.toLowerCase() || v === V2_VAULT_ADDRESS.toLowerCase() || isGuardedVaultAddress(v) ? CHAIN_SEPOLIA : CHAIN_MAINNET;
}

function chainIdForVault(env: { VAULT_ADDRESS: Address }): number {
  return chainIdForVaultAddress(env.VAULT_ADDRESS);
}

// storedVaultAddress (utils/rpc.ts) is the one place a deal's vault is read.
export { storedVaultAddress };

// x402 exact-scheme chain follows the configured vault, same rule as the
// deal path: a known Sepolia vault => base-sepolia / Sepolia USDC, any
// other (mainnet) vault => base / mainnet USDC. The USDC EIP-712 domain
// name is "USD Coin" on mainnet but "USDC" on Sepolia (both verified
// on-chain via name()/version(); version "2" on both) — see
// usdcDomainName in utils/desk.ts.
function x402Chain(env: { VAULT_ADDRESS: Address }): { chainId: number; network: string; usdc: string } {
  const chainId = chainIdForVault(env);
  return chainId === CHAIN_SEPOLIA
    ? { chainId, network: 'base-sepolia', usdc: USDC_SEPOLIA }
    : { chainId, network: 'base', usdc: USDC_MAINNET };
}

type RelayerResult = { ok: boolean; txHash?: string; error?: string };

async function submitToRelayer(
  env: Bindings,
  payload: RelayerRequest
): Promise<{ res: Response; result: RelayerResult }> {
  const relayerId = env.RELAYER_QUEUE.idFromName('primary');
  const relayer = env.RELAYER_QUEUE.get(relayerId);
  const res = await relayer.fetch('https://relayer.internal/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const result = (await res.json()) as RelayerResult;
  return { res, result };
}

// --- Settle idempotency lock (security review H2) ---------------------------
// POST /v2/x402/settle claims a per-deal lock in the IdempotencyDO
// immediately before the relayer submit. The KV status read at the top of
// the handler is NOT a lock: during the relayer round trip (up to ~30 s of
// confirmation polling) a second settle for the same deal also reads
// status 'created'. With the SAME intent the vault's DEAL_EXISTS check
// saves the day, but the normal client-retry pattern re-signs with a
// FRESH nonce — a different intent, a different on-chain dealId — and
// both submits would fund: provider paid twice, fees taken twice, and
// one on-chain deal orphaned from the worker's records.
//
// Per-deal DO instance names ('settle:' + dealId) are REQUIRED, not a
// style choice: IdempotencyDO.alarm() wipes ALL storage in its instance
// (deleteAll), so a shared/global instance name would let one deal's
// alarm destroy every other deal's reservation (review I5). Never use a
// global instance here.
//
// Lifecycle: /reserve before the submit; /finalize once the submit is
// known to have happened (success OR the 202 PENDING_CONFIRMATION path);
// /release only when the settle definitively did NOT submit (schema
// rejection, on-chain revert). If the handler throws between reserve and
// finalize/release, the reservation is deliberately left in place (fail
// closed — the submit state is ambiguous) and self-clears via the DO's
// alarm (10 min for PENDING since the 2026-12-25 audit — it must outlast
// the worst-case serialized relayer queue wait); a retry after that is
// backstopped by the vault's DEAL_EXISTS check.
async function settleLockCall(
  env: Bindings,
  dealId: string,
  action: 'reserve' | 'finalize' | 'release',
  receipt?: unknown,
  namespace: string = 'settle'
): Promise<{ status: number; body: any }> {
  const id = env.IDEMPOTENCY_DO.idFromName(`${namespace}:${dealId}`);
  const stub = env.IDEMPOTENCY_DO.get(id);
  const res = await stub.fetch(`https://idempotency.internal/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: dealId, ...(receipt !== undefined ? { receipt } : {}) })
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, body };
}

// --- Atomic daily-volume reservation (security review 2026-12-27) --------
// The cap check used to be KV-read-then-submit: parallel settles all
// read the same pre-settle committed volume (KV eventual consistency
// widens the window further) and all passed — worst-case daily volume
// was bounded by buyer funds + relayer throughput, not the $500 cap.
// Volume is now reserved atomically in the daily-volume DO instance
// before the relayer submit; the KV committed figure (settled +
// funded, excluding unfunded 'created' deals so unauthenticated deal
// creation cannot grief the cap) is passed as a floor covering
// pre-DO/legacy volume. Fail closed: no reservation, no submit.
async function volumeCall(
  env: Bindings,
  action: 'volume-reserve' | 'volume-finalize' | 'volume-release',
  payload: Record<string, unknown>
): Promise<{ status: number; body: any }> {
  const id = env.IDEMPOTENCY_DO.idFromName('daily-volume:v1');
  const stub = env.IDEMPOTENCY_DO.get(id);
  const res = await stub.fetch(`https://idempotency.internal/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, body };
}

// Note: a held deal counts against the cap from funding; a later
// refund does NOT restore headroom within the 24h window (conservative
// fail-closed; the revenue-based floor excludes refunds, but the DO
// settled entry remains until it ages out).
async function reserveDailyVolume(
  env: Bindings,
  reservationId: string,
  amountRaw: string,
  excludeDealId?: string
): Promise<{ ok: boolean; committedRaw?: string; capRaw?: string }> {
  const caps = getSafetyCaps(env);
  const { body } = await volumeCall(env, 'volume-reserve', {
    id: reservationId,
    amountRaw,
    capRaw: caps.dailyVolumeCapAtomic.toString()
  });
  return {
    ok: body?.status === 'RESERVED',
    committedRaw: body?.committedRaw,
    capRaw: caps.dailyVolumeCapAtomic.toString()
  };
}

/** Relayer errors are internal (viem messages carry RPC URLs, calldata
 *  and stack detail). Public responses get a stable code only
 *  (security review 2026-12-27); the full error is logged. */
function publicRelayerError(error: string | undefined): string {
  if (!error) return 'RELAYER_ERROR';
  const m = error.match(/TX_REVERTED_ON_CHAIN(?::[A-Z_]+)?/);
  if (m) return m[0];
  for (const code of [
    'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN',
    'RELAYER_MISCONFIGURED',
    'VAULT_HAS_NO_CODE_ON_CONFIGURED_CHAIN',
    'RPC_UNAVAILABLE',
    'TX_REJECTED'
  ]) {
    if (error.includes(code)) return code;
  }
  console.error('relayer submission failed:', error);
  return 'RELAYER_SUBMISSION_FAILED';
}

export async function loadDeal(env: Bindings, dealId: string): Promise<any | null> {
  const raw = await env.DEALS_KV.get(`deal:${dealId}`);
  return raw ? JSON.parse(raw) : null;
}

async function saveDeal(env: Bindings, deal: any): Promise<void> {
  // TTL must outlive every clock the record serves (security review
  // 2026-12-27): the old expirySeconds+1d deleted the KV record of a
  // deal funded near its deadline with a long signed deliveryWindow
  // (up to 30d) weeks before refundOpensAt — cron/DO/manual refund
  // then 404'd and only a direct vault call could recover the buyer.
  // Disputes add a 14d horizon on top of funding.
  const windowSecs = Number(deal.deliveryWindow ?? deal.intent?.deliveryWindow ?? 0) || 0;
  const disputeSecs = deal.status === 'disputed' ? DISPUTE_TIMEOUT_SECONDS : 0;
  const ttl = Math.max(deal.expirySeconds ?? 3600, windowSecs, disputeSecs) + 86400;
  await env.DEALS_KV.put(`deal:${deal.dealId}`, JSON.stringify(deal), {
    expirationTtl: ttl
  });
  // Every pending deal is indexed here, so no route can forget to.
  if (deal.status === 'submitted_pending_confirmation' || (deal.paymentAttempt && ['funded', 'desk_authorized'].includes(deal.status))) await pendingAdd(env, deal.dealId);
}

// ---------------------------------------------------------------------------
// Verify gate (DRAFT — verifyRequired, external review 2026-12-31).
// NOT DEPLOYED with the rest of this file until Cole approves the draft.
//
// One concept: a deal created with verifyRequired:true may release
// ONLY against a Verify pass over the rules locked at funding. The
// flag is set at creation, stored on the deal, signed into the buyer's
// desk authorization as its own field (utils/desk.ts), and cannot be
// changed afterwards — rules or gate fields sent at settle/release
// time are a caller-visible 400 (RULES_LOCKED_AT_FUNDING), never a
// silent ignore.
//
// Pitch accuracy (Cole's amendment): Paylane runs the check, signs it,
// and releases the money. That is "repeatable and signed" — anyone can
// rerun the fixed rules, though cited pages may have changed since.
// It is NOT independent and NOT trustless, and nothing here may be
// described that way.
// ---------------------------------------------------------------------------

/** Seller-facing disclosure for Verify-gated deals. Returned in the
 *  POST /deals response when verifyRequired is true, so the terms are
 *  on the record BEFORE the seller accepts the deal (spec: SPEC.md). */
export const VERIFY_GATED_DISCLOSURE =
  'Verify-gated deal: the seller is paid only after Paylane Verify checks the delivered work against the rules locked in at funding. ' +
  'Paylane runs the check itself, signs the result, and releases the money. The check is repeatable and signed, not independent or trustless: ' +
  'anyone can rerun the same fixed rules, though cited pages may have changed since the check ran. ' +
  'If Verify cannot run when the work is delivered (for example an outage, or no signing key bound), nothing is released and the delivery is recorded as "couldn\'t check" (verify_unavailable) — not "failed". ' +
  'There is NO automatic retry: the seller must deliver the work again once Verify is back, and the new delivery is checked fresh. ' +
  'Set a delivery window long enough to allow a resubmission before the refund window opens, because once the refund window opens the buyer can refund even if the work was good.';

/** The ONE canonical rules form for a deal. Semantic rules live
 *  inside expectedSchema as x-paylane-semantic — POST /deals rejects a
 *  top-level `semantic`, so the same rules can never exist in two
 *  forms with two hashes. The triple below is exactly what Verify
 *  hashes into its signed results, so dealRulesHash(deal) is the
 *  rulesHash a Verify pass for this deal must carry. */
function dealRules(deal: any): { schema: any; semantic: any; sourcesPath: string | null } {
  return {
    schema: deal.expectedSchema,
    semantic: (deal.expectedSchema as any)?.['x-paylane-semantic'] ?? null,
    sourcesPath: deal.sourcesPath ?? null
  };
}
function dealRulesHash(deal: any): string {
  // ROUND-2 FIX #1 (reviewer probes A/A2): NEVER trust the stored
  // deal.rulesHash in a consent or gate check. The stored field is
  // written once at creation; if the deal's stored expectedSchema is
  // weakened afterwards, a stored-hash comparison still matches the
  // buyer's consent while the desk's own schema check runs against
  // the weakened rules — junk work gets paid, on gated AND ordinary
  // deals alike. Recompute from the deal's CURRENT rules triple
  // everywhere (main already does the equivalent for ordinary deals
  // by hashing the live expectedSchema at consent time). The stored
  // field remains on the record as the creation-time value for
  // display/audit only.
  return canonicalHash(dealRules(deal));
}

/** Rules/gate fields a caller may not (re)send once a deal exists.
 *  Returns a 400 response when one is present, null otherwise. */
function rulesLockedGuard(c: any, body: any, style: 'error' | 'x402' = 'error'): Response | null {
  for (const k of ['schema', 'semantic', 'expectedSchema', 'sourcesPath', 'verifyRequired']) {
    if (body?.[k] !== undefined) {
      const detail = `"${k}" was locked at deal creation and cannot be sent or changed at settle/release time. Rules are agreed before money moves; neither side can change them later.`;
      return style === 'x402'
        ? c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'RULES_LOCKED_AT_FUNDING', detail }, 400)
        : c.json({ error: 'RULES_LOCKED_AT_FUNDING', detail }, 400);
    }
  }
  return null;
}

type PresentedGateOutcome =
  | { ok: true; resultHash: string }
  | { ok: false; status: number; error: string; detail: string };

/** Enforce the gate against a caller-PRESENTED sealed Verify result
 *  (POST /deals/:id/release, /release-split). Fail-closed on every
 *  defect. The verdict fields are checked, not just authenticity: a
 *  genuine result that says the work FAILED must not release. */
async function enforcePresentedVerifyResult(
  c: any,
  deal: any,
  deliverablePayload: unknown,
  presented: any
): Promise<PresentedGateOutcome> {
  const fail = (error: string, detail: string): PresentedGateOutcome => ({ ok: false, status: 422, error, detail });
  if (presented === undefined || presented === null) {
    return fail('VERIFY_RESULT_REQUIRED', 'This deal is Verify-gated (verifyRequired, locked at funding): release requires the signed Verify result for this deal, passed as verifyResult. Run POST /verify/work with the deal rules, the deliverable, and context {dealId}.');
  }
  const signed = (presented as any).signed ?? presented;
  if (!signed?.result || typeof signed.result !== 'object') {
    return fail('VERIFY_RESULT_MALFORMED', 'verifyResult must be the signed object returned by POST /verify/work (or that whole response).');
  }
  if (!signed.signature) {
    return fail('VERIFY_RESULT_UNSIGNED', 'The result carries signature: null — it was issued with no Verify signing key bound, so anyone could have written it. Fail closed: no release.');
  }
  const v = await validateSealedResult(c.env, signed);
  if (!v.authentic) return fail('VERIFY_RESULT_NOT_AUTHENTIC', v.reason);
  const r = signed.result;
  if (r.kind !== 'work') return fail('VERIFY_RESULT_WRONG_KIND', 'The result is not a work check (kind !== "work").');
  if (r.dealId !== deal.dealId) return fail('VERIFY_RESULT_WRONG_DEAL', 'The result is bound to a different dealId. A pass from one deal cannot release another.');
  if (r.rulesHash !== dealRulesHash(deal)) return fail('VERIFY_RESULT_RULES_MISMATCH', 'The result was computed over different rules than the ones locked at funding for this deal.');
  if (r.dataHash !== canonicalHash(deliverablePayload ?? null)) return fail('VERIFY_RESULT_WORK_MISMATCH', 'The result was computed over different work than the deliverable presented for release.');
  if (typeof r.resultExpiresAt !== 'string' || !(Date.parse(r.resultExpiresAt) > Date.now())) {
    return fail('VERIFY_RESULT_EXPIRED', 'The bound result has expired (or carries no expiry). Run a fresh check.');
  }
  if (r.valid !== true) return fail('VERIFY_RESULT_FAILED', 'Verify checked the work against the locked rules and it did not pass.');
  if (r.needsReview !== false) return fail('VERIFY_RESULT_NEEDS_REVIEW', 'Verify could not fully check the cited sources (needsReview). An inconclusive check never releases a Verify-gated deal.');
  return { ok: true, resultHash: signed.resultHash };
}

type RunGateOutcome =
  | { outcome: 'pass'; resultHash: string }
  | { outcome: 'failed' | 'needs_review'; errors: unknown; resultHash?: string }
  | { outcome: 'unavailable'; reason: string };

/** Run Verify IN the worker over the deal's stored rules (desk
 *  deliveries, dispute resolution). The worker invokes Verify itself
 *  rather than accepting a seller-submitted result, so the seller
 *  cannot cherry-pick a favorable run.
 *  'unavailable' is a state DISTINCT from 'failed': Verify threw,
 *  the result came back unsigned because no VERIFY_SIGNING_KEY is
 *  bound, or the check was blocked solely by transport-level source
 *  failures (round-2 fix #3). Callers save the work and record
 *  verify_unavailable; the SELLER DELIVERS AGAIN once Verify is back
 *  (round 4: automatic retries were cut from v1 — no sweep re-runs
 *  the gate). Never treat 'unavailable' as a failed check, and never
 *  release on it either (fail closed both ways). */
async function runDealVerify(c: any, deal: any, deliverablePayload: unknown): Promise<RunGateOutcome> {
  let res: any;
  try {
    const rules = dealRules(deal);
    // sourcesPath converts null -> undefined for checkWork's input
    // shape; checkWork hashes it back as null, so the sealed rulesHash
    // still equals dealRulesHash(deal) exactly.
    res = await checkWork(c.env, { schema: rules.schema, semantic: rules.semantic, sourcesPath: rules.sourcesPath ?? undefined, data: deliverablePayload, context: { dealId: deal.dealId, ttlSeconds: 3600 } });
  } catch (e: any) {
    return { outcome: 'unavailable', reason: `VERIFY_ERROR: ${e?.message ?? String(e)}` };
  }
  if (!res?.signed?.signature) return { outcome: 'unavailable', reason: 'VERIFY_UNSIGNED_NO_SIGNING_KEY' };
  // ROUND-2 FIX #3: a check blocked ONLY by transport-level source
  // failures (the cited site timed out / never answered) produced no
  // verdict on the work — that is 'unavailable' (park + retry), NOT
  // needs_review. Round 1 lumped every inconclusive source into
  // needs_review, so a real outage during delivery stranded the deal
  // in needs_review forever with no retry. Genuine inconclusive
  // results (site answered, check could not judge) stay needs_review.
  if (res.sourcesUnavailable === true) return { outcome: 'unavailable', reason: 'VERIFY_SOURCES_UNREACHABLE' };
  if (res.valid === true && res.needsReview === false) return { outcome: 'pass', resultHash: res.signed.resultHash };
  if (res.needsReview === true) return { outcome: 'needs_review', errors: res.errors, resultHash: res.signed.resultHash };
  return { outcome: 'failed', errors: res.errors, resultHash: res.signed.resultHash };
}

const VAULT_DEAL_STATUS_ABI = parseAbi([
  'function deals(bytes32 dealId) external view returns (address payer, address payee, uint256 amount, uint64 expiry, uint8 status)'
]);

/** On-chain status of a deal in the vault (0 NONE, 1 HELD, 2 SETTLED,
 *  3 REFUNDED, 4 DISPUTED on v2), or null when the chain could not be
 *  read. ROUND-4 FIX #1 (payment ambiguity): this is the arbiter for
 *  a recorded desk payment attempt — only HELD/NONE proves the
 *  payment was NOT sent. A null (unreadable) result proves nothing
 *  and must be treated as "may have been sent". */
async function vaultDealStatus(env: Bindings, onChainDealId: string): Promise<number | null> {
  try {
    const client = publicClientForEnv(env);
    const r = (await client.readContract({
      address: env.VAULT_ADDRESS,
      abi: VAULT_DEAL_STATUS_ABI,
      functionName: 'deals',
      args: [onChainDealId as `0x${string}`]
    } as any)) as readonly unknown[];
    return Number(r[4]);
  } catch {
    return null;
  }
}

/** 202 PENDING_CONFIRMATION shape shared by settle/fund paths. */
function pendingConfirmation(c: any, deal: any, txHash?: string) {
  return c.json(
    {
      x402Status: 'PENDING_CONFIRMATION',
      dealId: deal.dealId,
      txHash,
      message: 'Transaction submitted to mempool; awaiting Base L2 block confirmation.'
    },
    202
  );
}

const HEX40 = /^0x[a-fA-F0-9]{40}$/;

function randomBytes32(): `0x${string}` {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `0x${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
}

async function sha256Bytes(text: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new Uint8Array(digest);
}

/** Constant-time equality over equal-length byte arrays (no early exit,
 *  no length leak beyond the length itself). */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Owner shared-secret gate for admin endpoints. Returns a Response to
 *  return early, or null when authorized. ADMIN_SECRET unset => 503
 *  (endpoint disabled, not "wrong secret"). The secret comes from env
 *  (`wrangler secret put ADMIN_SECRET`); it is never hardcoded here.
 *  The comparison hashes both sides with SHA-256 and compares the
 *  fixed-length digests in constant time (security review L3) — a plain
 *  `!==` on the raw secret short-circuits on the first differing byte
 *  and leaks match progress through timing. */
async function requireAdminSecret(c: any): Promise<Response | null> {
  const secret = (c.env as Bindings).ADMIN_SECRET as string | undefined;
  if (!secret) {
    return c.json(
      {
        error: 'PREMIUM_ADMIN_DISABLED',
        detail:
          'ADMIN_SECRET is not set on this worker, so owner-only admin endpoints are disabled. Set it with `wrangler secret put ADMIN_SECRET` (never commit a value).'
      },
      503
    );
  }
  // Failed-attempt throttle, atomic in the admin-throttle DO
  // (security review 2026-12-27): the previous KV get/put counter was
  // raced by parallel guesses — all read the same count, all compared,
  // all overwrote count+1 — so the 20/min limit did not hold under
  // concurrency. The DO counts the attempt before comparison and
  // serializes; success resets the counter. Only CF-Connecting-IP is
  // trusted (Cloudflare overwrites it; X-Forwarded-For is spoofable).
  // Fail closed if the gate is unavailable.
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const gateId = (c.env as Bindings).IDEMPOTENCY_DO.idFromName('admin-throttle');
  const gate = (c.env as Bindings).IDEMPOTENCY_DO.get(gateId);
  let gateBody: any = null;
  try {
    const gateRes = await gate.fetch('https://idempotency.internal/admin-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip })
    });
    gateBody = await gateRes.json();
  } catch {
    gateBody = null;
  }
  if (!gateBody || (gateBody.status !== 'ALLOWED' && gateBody.status !== 'RATE_LIMITED')) {
    return c.json({ error: 'ADMIN_GATE_UNAVAILABLE' }, 503);
  }
  if (gateBody.status === 'RATE_LIMITED') {
    return c.json({ error: 'ADMIN_RATE_LIMITED' }, 429);
  }
  const provided = c.req.header('X-Admin-Secret');
  if (!provided) {
    return c.json({ error: 'ADMIN_UNAUTHORIZED' }, 403);
  }
  const [providedDigest, secretDigest] = await Promise.all([sha256Bytes(provided), sha256Bytes(secret)]);
  if (!constantTimeEqual(providedDigest, secretDigest)) {
    return c.json({ error: 'ADMIN_UNAUTHORIZED' }, 403);
  }
  // Success: clear the attempt counter so legitimate use never locks out.
  try {
    await gate.fetch('https://idempotency.internal/admin-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip })
    });
  } catch {
    /* counter expires on its own window */
  }
  return null;
}

const HEX_SIGNATURE = /^0x[a-fA-F0-9]{130}$/;

/** Buyer release authorization gate (security review H1, fixed 2026-12-24).
 *  A release is the buyer's act: the vault executes it from the owner key,
 *  so without this check ANYONE holding a schema-valid deliverable — the
 *  schema is public via GET /deals/:id — could trigger it, including the
 *  provider releasing its own deal. The buyer must sign ReleaseApproval
 *  over the ON-CHAIN deal id (MilestoneReleaseApproval with the milestone
 *  index for milestone releases) under the vault's escrow domain — the
 *  same domain the buyer's DealIntent signature uses at settle.
 *  Returns a Response to return early (401 missing/malformed signature,
 *  403 signature not from the buyer), or null when authorized. */
async function requireBuyerReleaseApproval(
  c: any,
  deal: any,
  onChainDealId: string,
  releaseSignature: unknown,
  milestoneIndex?: number,
  vaultAddress?: string
): Promise<Response | null> {
  if (typeof releaseSignature !== 'string' || !HEX_SIGNATURE.test(releaseSignature)) {
    return c.json(
      {
        error: 'RELEASE_BUYER_SIGNATURE_REQUIRED',
        detail:
          'Release requires the buyer\'s EIP-712 signature approving this release: sign ReleaseApproval { dealId } over the ON-CHAIN deal id under the vault escrow domain (MilestoneReleaseApproval { dealId, milestoneIndex } for a milestone release) and pass it as releaseSignature. The SDKs expose signReleaseApproval / sign_release_approval.'
      },
      401
    );
  }
  // The domain is the DEAL's vault (from the stored record), not the
  // configured default: the EIP-712 domain separator binds the
  // verifying contract, so an approval signed for one vault can never
  // verify for another — a signature made for the old vault does NOT
  // carry over to the Guarded vault; the buyer signs the same KIND of
  // message, fresh, for the vault the deal actually funded on.
  const domain = escrowDomain(chainIdForVaultAddress(vaultAddress), (vaultAddress ?? c.env.VAULT_ADDRESS) as Address);
  let valid = false;
  try {
    if (milestoneIndex === undefined) {
      valid = await verifyTypedData({
        address: deal.payer as Address,
        domain,
        types: RELEASE_APPROVAL_TYPES,
        primaryType: 'ReleaseApproval',
        message: releaseApprovalMessage(onChainDealId as `0x${string}`),
        signature: releaseSignature as `0x${string}`
      });
    } else {
      valid = await verifyTypedData({
        address: deal.payer as Address,
        domain,
        types: MILESTONE_RELEASE_APPROVAL_TYPES,
        primaryType: 'MilestoneReleaseApproval',
        message: milestoneReleaseApprovalMessage(onChainDealId as `0x${string}`, milestoneIndex),
        signature: releaseSignature as `0x${string}`
      });
    }
  } catch {
    valid = false;
  }
  if (!valid) {
    return c.json(
      {
        error: 'RELEASE_BUYER_SIGNATURE_INVALID',
        detail:
          'releaseSignature does not verify as the deal buyer\'s approval of this release. Only the buyer can authorize a release — the provider cannot release its own deal.'
      },
      403
    );
  }
  return null;
}

/**
 * Buyer authorization for a SPLIT release (audit fix 2026-12-25): the
 * plain ReleaseApproval binds only the dealId, so anyone holding one
 * (e.g. signed for a normal release to the provider) could replay it
 * against /release-split with attacker-chosen recipients and divert
 * the whole payout. Split releases therefore require the dedicated
 * SplitReleaseApproval { dealId, recipientsHash, amountsHash }, which
 * binds the exact recipients and amounts being paid.
 */
async function requireBuyerSplitReleaseApproval(
  c: any,
  deal: any,
  onChainDealId: string,
  releaseSignature: unknown,
  recipients: string[],
  amounts: string[]
): Promise<Response | null> {
  if (typeof releaseSignature !== 'string' || !HEX_SIGNATURE.test(releaseSignature)) {
    return c.json(
      {
        error: 'RELEASE_BUYER_SIGNATURE_REQUIRED',
        detail:
          'Split release requires the buyer\'s EIP-712 signature over SplitReleaseApproval { dealId, recipientsHash, amountsHash } — hashes of the exact recipients/amounts arrays — under the vault escrow domain, passed as releaseSignature. A plain ReleaseApproval is NOT accepted for a split (it does not bind the payout).'
      },
      401
    );
  }
  const splitVault = storedVaultAddress(deal, c.env);
  const domain = escrowDomain(chainIdForVaultAddress(splitVault), splitVault as Address);
  let valid = false;
  try {
    valid = await verifyTypedData({
      address: deal.payer as Address,
      domain,
      types: SPLIT_RELEASE_APPROVAL_TYPES,
      primaryType: 'SplitReleaseApproval',
      message: splitReleaseApprovalMessage(
        onChainDealId as `0x${string}`,
        recipients.map((r) => r.toLowerCase()),
        amounts
      ),
      signature: releaseSignature as `0x${string}`
    });
  } catch {
    valid = false;
  }
  if (!valid) {
    return c.json(
      {
        error: 'RELEASE_BUYER_SIGNATURE_INVALID',
        detail:
          'releaseSignature does not verify as the deal buyer\'s SplitReleaseApproval for these exact recipients and amounts. Only the buyer can authorize a split, and only for the payout they signed.'
      },
      403
    );
  }
  return null;
}

/** Unreleased remainder of a held deal (full amount if nothing released). */
function remainingAmount(deal: any): bigint {
  let released = 0n;
  if (Array.isArray(deal.milestones) && Array.isArray(deal.releasedMilestones)) {
    for (const i of deal.releasedMilestones) released += BigInt(deal.milestones[i] ?? '0');
  }
  return BigInt(deal.amountRaw) - released;
}

/** Chain id for revenue records (follows the configured vault). */
function chainIdForRevenue(env: Bindings): number {
  return chainIdForVault(env);
}


/** One USDC view call through the shared failover (null = unavailable). */
async function usdcEthCall(env: Bindings, data: string): Promise<string|null> {
  try{
    const out=await publicClientForEnv(env).call({to:x402Chain(env).usdc as Address,data:data as `0x${string}`});
    return out.data?BigInt(out.data).toString():null;
  }catch{ return null; }
}
async function usdcNonce(env: Bindings, owner: string): Promise<string|null> {
  return usdcEthCall(env,'0x7ecebe00'+owner.toLowerCase().replace('0x','').padStart(64,'0'));
}
/** Buyer USDC balance (atomic string) or null when RPC is unavailable. */
async function usdcBalance(env: Bindings, owner: string): Promise<string|null> {
  return usdcEthCall(env,'0x70a08231'+owner.toLowerCase().replace('0x','').padStart(64,'0'));
}
/** Vault's USDC allowance from the buyer, or null when RPC is unavailable. */
async function usdcAllowance(env: Bindings, owner: string): Promise<bigint|null> {
  const word=(a:string)=>a.toLowerCase().replace('0x','').padStart(64,'0');
  const v=await usdcEthCall(env,'0xdd62ed3e'+word(owner)+word(String(env.VAULT_ADDRESS)));
  return v===null?null:BigInt(v);
}
/** Funding right after a permit. Public RPC endpoints are pools: the node
 *  that simulates fund() can be a block behind the one that confirmed the
 *  permit, sees no allowance and reports a revert (first live desk deal,
 *  2026-12-28). A revert WITHOUT a txHash is a failed simulation: nothing
 *  was broadcast, so trying again cannot fund twice. Any result with a
 *  txHash is returned as is. */
/** Reverts no retry can fix (2027-01-01): NOT_OPERATOR means the
 *  relayer key is not the vault's operator, and DEAL_CAP_EXCEEDED /
 *  DAILY_CAP_EXCEEDED mean the Guarded vault's on-chain caps refuse
 *  the amount — none of those change in two seconds, and the caps are
 *  prechecked before the permit step besides. These return as clear
 *  refusals on the first attempt; the blind TX_REVERTED retry below
 *  exists only for the stale-RPC simulation race it documents. */
function isDefinitiveRevert(error: unknown): boolean {
  const e = String(error ?? '');
  return e.includes('NOT_OPERATOR') || e.includes('DEAL_CAP_EXCEEDED') || e.includes('DAILY_CAP_EXCEEDED');
}

async function submitAfterPermit(env: Bindings, payload: RelayerRequest, permitSent: boolean) {
  let out=await submitToRelayer(env,payload);
  for(let i=0;permitSent&&i<4&&!out.result.ok&&!out.result.txHash&&String(out.result.error).includes('TX_REVERTED')&&!isDefinitiveRevert(out.result.error);i++){
    await new Promise((r)=>setTimeout(r,2000));
    out=await submitToRelayer(env,payload);
  }
  return out;
}
const GUARDED_CAPS_ABI = parseAbi([
  'function maxDealAmount() view returns (uint256)',
  'function remainingDailyVolume() view returns (uint256)'
]);

/** Guarded-vault caps precheck (2027-01-01): the Guarded vault
 *  enforces maxDealAmount and the rolling daily cap ON-CHAIN. Before
 *  the permit step of any funding path, read both from the DEAL's
 *  vault and refuse — sending nothing — when the deal does not fit:
 *  DEAL_CAP_EXCEEDED (amount over the per-deal cap) or
 *  DAILY_CAP_EXCEEDED (amount over the room left today). A failed read
 *  fails closed (GUARDED_CAPS_READ_FAILED): the on-chain check would
 *  revert the fund anyway, after the permit and gas were spent.
 *  Non-Guarded vaults have no such functions and skip the read. */
async function guardedCapsPrecheck(env: Bindings, deal: any): Promise<string | null> {
  const vault = storedVaultAddress(deal, env);
  if (!isGuardedVaultAddress(vault)) return null;
  let maxDeal: bigint;
  let remaining: bigint;
  try {
    const client = publicClientForVault(vault);
    [maxDeal, remaining] = await Promise.all([
      client.readContract({ address: vault as Address, abi: GUARDED_CAPS_ABI, functionName: 'maxDealAmount' }) as Promise<bigint>,
      client.readContract({ address: vault as Address, abi: GUARDED_CAPS_ABI, functionName: 'remainingDailyVolume' }) as Promise<bigint>
    ]);
  } catch {
    return 'GUARDED_CAPS_READ_FAILED';
  }
  const amount = BigInt(deal.amountRaw);
  if (amount > maxDeal) return 'DEAL_CAP_EXCEEDED';
  if (amount > remaining) return 'DAILY_CAP_EXCEEDED';
  return null;
}

async function submitPermit(c:any, deal:any, permit:any): Promise<{ok:boolean,error?:string,txHash?:string}> {
  // Caps first, before any permit or fund submission (see
  // guardedCapsPrecheck): a refusal here sends nothing at all.
  const capsError = await guardedCapsPrecheck(c.env, deal);
  if (capsError) return { ok: false, error: capsError };
  if(!permit) return {ok:true};
  // Allowance, signature and spender all concern the DEAL's vault.
  const env:Bindings=envForDeal(c.env,deal);
  // Already approved (e.g. a retry after funding failed): no permit
  // needed, no gas spent, and an already-used permit is not an error.
  const allowed=await usdcAllowance(env,deal.payer);
  if(allowed!==null&&allowed>=BigInt(deal.amountRaw)) return {ok:true};
  const parts=permitParts(permit); if(!parts||!permit.deadline) return {ok:false,error:'INVALID_PERMIT'};
  const nonce=permit.nonce ?? await usdcNonce(env, deal.payer);
  if(nonce===null||nonce===undefined) return {ok:false,error:'PERMIT_NONCE_UNAVAILABLE'};
  const xc=x402Chain(env);
  const valid=await verifyPermit({chainId:xc.chainId,usdc:xc.usdc,owner:deal.payer,spender:String(env.VAULT_ADDRESS),value:deal.amountRaw,nonce:String(nonce),permit});
  if(!valid) return {ok:false,error:'PERMIT_SIGNATURE_INVALID'};
  // Gas-drain guard (2026-12-28): a valid permit from an empty wallet
  // still costs the relayer a permit() tx that then cannot fund.
  // Check the buyer's balance BEFORE submitting anything; fail closed
  // when the balance cannot be read.
  const balance=await usdcBalance(env, deal.payer);
  if(balance===null) return {ok:false,error:'PERMIT_BALANCE_UNAVAILABLE'};
  if(BigInt(balance)<BigInt(deal.amountRaw)) return {ok:false,error:'INSUFFICIENT_USDC_BALANCE'};
  const {result}=await submitToRelayer(env,{fn:'permit',params:{owner:deal.payer,spender:String(env.VAULT_ADDRESS).toLowerCase() as any,value:deal.amountRaw,deadline:String(permit.deadline),...parts}});
  // Permit front-run: revert is success ONLY if allowance is proven
  // on-chain (2026-12-28 live test: RPC estimate failure was misread
  // as revert, allowance was 0, fund reverted). Otherwise fail here.
  if(!result.ok && String(result.error).includes('TX_REVERTED')){
    const allowance=await usdcAllowance(env,deal.payer);
    if(allowance!==null && allowance>=BigInt(deal.amountRaw)) return {ok:true,txHash:result.txHash};
    return {ok:false,error:'PERMIT_REVERTED_NO_ALLOWANCE',txHash:result.txHash};
  }
  return {ok:result.ok,error:result.ok?undefined:publicRelayerError(result.error),txHash:result.txHash};
}
/** The delivery window the deal was created with. Signed intents must
 *  match it exactly (D5, 2026-12-28): a window signed as 0 on a 24h
 *  deal silently shrank the provider's window to the 1h floor. */
function expectedDeliveryWindow(deal:any): string {
  return String(deal.deliveryWindowSeconds ?? (deal.mode==='held'?86400:3600));
}
/** Desk switch. DESK_ENABLED=1 opens it to everyone. While it is off,
 *  DESK_TEST_BUYER=<address> opens it for that buyer's deals only, so a
 *  live test deal never exposes the desk to anyone else. */
async function deskGate(c:any): Promise<Response|null> {
  if(c.env.DESK_ENABLED==='1') return null;
  const tester=String(c.env.DESK_TEST_BUYER??'').trim().toLowerCase();
  if(/^0x[a-f0-9]{40}$/.test(tester)){
    const deal=await loadDeal(c.env,c.req.param('id'));
    if(deal?.payer===tester) return null;
  }
  return c.json({error:'DESK_DISABLED',detail:'Escrow desk gated by DESK_ENABLED=1. Caps $100/deal $500/day, unaudited.'},503);
}

// ---------------------------------------------------------------------------
// /verify-escrow — UNTOUCHED for backwards compat. Signature verification
// only, no funds move. Verifies an EIP-3009 ReceiveWithAuthorization
// signature against the USDC domain for the chain the caller names
// (8453 mainnet default, 84532 Sepolia).
// ---------------------------------------------------------------------------
app.post('/verify-escrow', async (c) => {
  const { from, to, value, validAfter, validBefore, nonce, signature, chainId } = await c.req.json();

  if (!from || !to || !value || validAfter === undefined || validBefore === undefined || !nonce || !signature) {
    return c.json({ status: 'INVALID', error: 'MISSING_REQUIRED_SIGNATURE_PARAMETERS' }, 400);
  }

  // Only the two chains this worker serves: previously any chainId was
  // echoed back VERIFIED against the mainnet USDC domain, which could
  // mislead an integrator into trusting an authorization on a chain
  // where that USDC contract does not exist (security review 2026-12-27).
  const chain = Number(chainId ?? 8453);
  if (chain !== 8453 && chain !== 84532) {
    return c.json({ status: 'INVALID', error: 'UNSUPPORTED_CHAIN_ID', supportedChainIds: [8453, 84532] }, 400);
  }
  if (
    typeof from !== 'string' || !HEX40.test(from) ||
    typeof to !== 'string' || !HEX40.test(to) ||
    !/^\d+$/.test(String(value)) || BigInt(value) === 0n ||
    !/^\d+$/.test(String(validAfter)) || !/^\d+$/.test(String(validBefore)) ||
    typeof nonce !== 'string' || !/^0x[a-fA-F0-9]{64}$/.test(nonce) ||
    typeof signature !== 'string' || !/^0x[a-fA-F0-9]+$/.test(signature)
  ) {
    return c.json({ status: 'INVALID', error: 'MALFORMED_AUTHORIZATION_PARAMETERS' }, 400);
  }
  const usdc = chain === 84532
    ? '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
    : '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

  let valid = false;
  try {
    valid = await verifyTypedData({
      address: from as Address,
      domain: { name: usdcDomainName(chain), version: '2', chainId: chain, verifyingContract: usdc as Address },
      types: {
        ReceiveWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' }
        ]
      },
      primaryType: 'ReceiveWithAuthorization',
      message: {
        from: from as Address,
        to: to as Address,
        value: BigInt(value),
        validAfter: BigInt(validAfter),
        validBefore: BigInt(validBefore),
        nonce: nonce as `0x${string}`
      },
      signature: signature as `0x${string}`
    });
  } catch {
    valid = false;
  }

  if (!valid) {
    return c.json({ status: 'INVALID', error: 'SIGNATURE_VERIFICATION_FAILED' }, 422);
  }

  // The authorization's validity window is part of what was signed —
  // a VERIFIED response for an expired or not-yet-valid authorization
  // would mislead integrators (audit fix 2026-12-25; display-only
  // endpoint, no funds move).
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  if (BigInt(validAfter) > nowSec) {
    return c.json({ status: 'NOT_YET_VALID', error: 'AUTHORIZATION_NOT_YET_VALID', validAfter: String(validAfter) }, 422);
  }
  if (BigInt(validBefore) <= nowSec) {
    return c.json({ status: 'EXPIRED', error: 'AUTHORIZATION_EXPIRED', validBefore: String(validBefore) }, 422);
  }

  const gross = BigInt(value);
  // Fee quoted through the shared fee module (instant schedule; this
  // endpoint has no buyer context, so no volume/premium lookup applies).
  const quote = gross === 0n ? quoteZeroFee(gross) : quoteFee(gross, false);
  const fee = BigInt(quote.fee);
  return c.json({
    status: 'VERIFIED',
    grossValueUsdc: (Number(gross) / 1e6).toFixed(6),
    protocolFeeUsdc: (Number(fee) / 1e6).toFixed(6),
    sellerPayoutUsdc: (Number(gross - fee) / 1e6).toFixed(6),
    feeRecipient: '0x44b28353654bf6E94687aD3af17583263c2d6834',
    chainId: chain
  });
});


// ---------------------------------------------------------------------------
// Adjacent services (2026-12-27): standalone validation + evidence verify.
// Same engine that gates escrow release, sold on its own. FREE TIER now
// (rate-limited, no payment taken); paid tier priced $0.01/call via x402
// once CDP facilitator + payTo decision land — response says so plainly,
// never charges silently. No funds move on either route.
// POST /validate {schema|expectedSchema, data|deliverable}
// POST /receipts/verify {receipt, expectedSigner?}
// GET /validate — pricing/shape discovery.
// ---------------------------------------------------------------------------
const VALIDATE_PRICING = {
  freeTier: '60 calls/min/IP, no key, no payment',
  paidTier: { priceUsdcPerCall: '0.01', status: 'planned — x402 gate not live yet, nothing is charged today' },
  escrowBundle: 'Validation is included free inside every Paylane escrow deal (1.5% instant / 2% held under $100).'
};
app.get('/validate', (c) => c.json({
  service: 'paylane.validate/v1',
  endpoint: 'POST /validate',
  body: { schema: 'JSON Schema (draft-07) object, max 16384 chars serialized; may embed x-paylane-semantic gates', data: 'any JSON value to check', semantic: 'optional semantic gates (same shape as x-paylane-semantic)' },
  semantic: { note: 'Schema compliance is not semantic correctness. Deterministic buyer-committed gates: citations, freshness, numericRanges, crossField, minLength, requiredTerms. Embedded in a deal schema they gate fund release.', example: SEMANTIC_EXAMPLE },
  returns: '{valid, errors[], semanticErrors[], schemaHash, dataHash}',
  pricing: VALIDATE_PRICING,
  limits: 'Caps $100/deal, $500/day apply to escrow, not validation.'
}));
app.post('/validate', async (c) => {
  const body = await c.req.json().catch(() => null);
  const schema = body?.schema ?? body?.expectedSchema;
  const hasData = body && ('data' in body || 'deliverable' in body);
  const data = body?.data ?? body?.deliverable;
  if (!schema || !hasData) return c.json({ error: 'MISSING_FIELDS', detail: 'POST {schema, data}' }, 400);
  if (JSON.stringify(schema).length > MAX_SCHEMA_CHARS) return c.json({ error: 'SCHEMA_TOO_LARGE', maxChars: MAX_SCHEMA_CHARS }, 400);
  const problem = schemaProblem(schema);
  if (problem) return c.json({ error: 'INVALID_SCHEMA', detail: problem }, 400);
  const semProblem = semanticProblem(body?.semantic);
  if (semProblem) return c.json({ error: 'INVALID_SEMANTIC_RULES', detail: semProblem }, 400);
  const errors = deliverableErrors(schema, data);
  const extraSem = semanticErrors(body?.semantic, data);
  const all = [...(errors ?? []), ...extraSem];
  return c.json({
    service: 'paylane.validate/v1',
    valid: all.length === 0,
    errors: all,
    semanticErrors: all.filter((e) => e.keyword.startsWith('semantic:')),
    schemaHash: canonicalHash(schema),
    dataHash: canonicalHash(data ?? null),
    pricing: VALIDATE_PRICING
  });
});
app.post('/receipts/verify', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body?.receipt || typeof body.receipt !== 'object') return c.json({ error: 'MISSING_FIELDS', detail: 'POST {receipt}' }, 400);
  const result = await verifyReceipt(body.receipt, body.expectedSigner);
  return c.json({ service: 'paylane.evidence-verify/v1', ...result, pricing: VALIDATE_PRICING });
});

// ---------------------------------------------------------------------------
// POST /deals — create a deal. Universal fields (all optional):
//   taskType     — free-form string labelling the work ("any" by default)
//   schemaHash   — hex digest of the deliverable schema, recorded as given
//   parentDealId — 0x bytes32 id of a parent deal (chaining link)
//   milestones   — uint256[] atomic amounts; must sum to amountRaw if given
//   referrer     — 0x address that referred this deal; gets 20% of the fee
//                  at settlement (one referrer only, no chains). Recorded on
//                  the deal and carried in the DealIntent the buyer signs
//                  (see dealIntent.ts — the v1 signed struct itself has no
//                  referrer field; the v2 Universal builder carries it).
//   mode         — 'instant' | 'held'. Omitted => amount-based default
//                  (< 25 USDC instant, >= 25 USDC held). 'held' is honored
//                  at ANY amount (full held path: fund into the vault,
//                  release after schema-verified deliverable, permissionless
//                  refund after expiry). 'instant' at/above the 25 USDC
//                  threshold is REJECTED: instant settlement is final the
//                  moment fundAndSettle lands — no hold window, no release
//                  gate, no refund path — so larger deals must keep the
//                  held path's protection. Milestones settle only through
//                  the held release paths, so mode 'instant' + milestones
//                  is rejected as contradictory.
// Safety caps (utils/limits.ts) are enforced here, after validation:
// per-deal MAX_DEAL_USDC and the rolling-24h DAILY_VOLUME_CAP_USDC.
// The response includes the fee quote (feeRaw, bpsCharged, full feeQuote)
// so the buyer sees the price before signing. Note: the quote is computed
// from the buyer's volume/premium AT CREATION; the settlement-time quote
// (volume/premium at settlement) is authoritative and is what the revenue
// record stores.
// ---------------------------------------------------------------------------
app.post('/deals', async (c) => {
  const { payer, payee, amountRaw, expectedSchema, expirySeconds, deliveryWindowSeconds, taskType, schemaHash, parentDealId, milestones, referrer, mode: requestedMode, semantic, sourcesPath, verifyRequired } =
    await c.req.json();

  if (!payer || !payee || !amountRaw || expectedSchema === undefined) {
    return c.json({ error: 'MISSING_REQUIRED_DEAL_PARAMETERS' }, 400);
  }
  if (
    typeof payer !== 'string' || typeof payee !== 'string' ||
    !/^0x[a-fA-F0-9]{40}$/.test(payer) || !/^0x[a-fA-F0-9]{40}$/.test(payee)
  ) {
    return c.json({ error: 'INVALID_ADDRESS_FORMAT' }, 400);
  }
  // Zero-address parties and self-deals (audit fix 2026-12-25): a
  // zero-address buyer/provider can never sign or be paid, and
  // payer == payee deals are pure volume farming toward the discount
  // tiers. Both are rejected here instead of failing obscurely later.
  if (
    payer.toLowerCase() === ZERO_ADDRESS ||
    payee.toLowerCase() === ZERO_ADDRESS ||
    payer.toLowerCase() === payee.toLowerCase()
  ) {
    return c.json({ error: 'INVALID_PARTY_ADDRESSES' }, 400);
  }
  // Schema must be VALID at creation (audit fix 2026-12-25): previously
  // only presence was checked, and an invalid schema made settle/release
  // throw 500 forever for that deal (on the settle path, after the
  // idempotency lock was reserved). schemaProblem meta-validates the
  // schema and rejects unresolvable refs / uncompilable patterns, so a
  // schema accepted here validates deterministically at settle time.
  // Size is capped for the same reason (validation cost per request).
  {
    const schemaJson = JSON.stringify(expectedSchema);
    if (schemaJson.length > MAX_SCHEMA_CHARS) {
      return c.json(
        { error: 'SCHEMA_TOO_LARGE', detail: `expectedSchema must serialize to at most ${MAX_SCHEMA_CHARS} characters.`, size: schemaJson.length },
        400
      );
    }
    const problem = schemaProblem(expectedSchema);
    if (problem) {
      return c.json({ error: 'INVALID_SCHEMA', detail: problem }, 400);
    }
  }
  // ONE canonical rules form (DRAFT verifyRequired review fix): the
  // same semantic rules can be written inside expectedSchema as
  // x-paylane-semantic OR sent as a top-level `semantic` — and the two
  // forms hash differently in Verify's rulesHash. Deals accept ONLY
  // the embedded form; a top-level `semantic` is rejected, so a deal's
  // rules exist in exactly one form with exactly one hash, and that
  // hash (stored below as rulesHash) is the one Verify seals.
  if (semantic !== undefined) {
    return c.json(
      {
        error: 'SEMANTIC_MUST_BE_EMBEDDED',
        detail:
          'Send semantic rules inside expectedSchema as "x-paylane-semantic". A separate top-level semantic field is not accepted at deal creation: one deal, one canonical rules form, one rules hash.'
      },
      400
    );
  }
  if (sourcesPath !== undefined && typeof sourcesPath !== 'string') {
    return c.json({ error: 'INVALID_SOURCES_PATH', detail: 'sourcesPath is a path such as $.sources.' }, 400);
  }
  if (verifyRequired !== undefined && typeof verifyRequired !== 'boolean') {
    return c.json({ error: 'INVALID_VERIFY_REQUIRED_MUST_BE_BOOLEAN' }, 400);
  }
  // Self-referral earns nothing on-chain (contract treats buyer/provider
  // referrer as no referrer) — normalize it away at creation so the deal,
  // the signed intent, and the revenue record all agree.
  if (referrer !== undefined && (typeof referrer !== 'string' || !/^0x[a-fA-F0-9]{40}$/.test(referrer))) {
    return c.json({ error: 'INVALID_REFERRER_ADDRESS' }, 400);
  }
  const referrerNorm =
    referrer !== undefined &&
    (referrer.toLowerCase() === payer.toLowerCase() || referrer.toLowerCase() === payee.toLowerCase() ||
      referrer.toLowerCase() === ZERO_ADDRESS)
      ? undefined
      : referrer;
  if (false) {
    return c.json({ error: 'INVALID_REFERRER_ADDRESS' }, 400);
  }
  const minDeal = getSafetyCaps(c.env).minDealAtomic;
  if (typeof amountRaw !== 'string' || !/^\d+$/.test(amountRaw) || BigInt(amountRaw) < minDeal) {
    return c.json({ error: 'DEAL_BELOW_MINIMUM', detail: `amountRaw must be an atomic USDC string of at least ${minDeal} (${atomicToUsdc(minDeal)} USDC).`, minAmountRaw: minDeal.toString(), minAmountUsdc: atomicToUsdc(minDeal) }, 400);
  }
  if (deliveryWindowSeconds !== undefined && (typeof deliveryWindowSeconds!=='number'||!Number.isInteger(deliveryWindowSeconds)||deliveryWindowSeconds<3600||deliveryWindowSeconds>2592000)) { return c.json({error:'INVALID_DELIVERY_WINDOW_SECONDS',detail:'3600..2592000'},400); }
  if (false) {
    return c.json({ error: 'INVALID_AMOUNT_RAW_MUST_BE_POSITIVE_STRING_ATOMIC_UNITS' }, 400);
  }
  // L1: expirySeconds was previously `expirySeconds || 3600` — negatives,
  // huge values and non-numbers produced KV TTL errors (500s), born-expired
  // deals, and refund alarms scheduled in the past. When provided it must
  // be an integer in [60, 90 days]; when omitted the 3600 default applies.
  if (
    expirySeconds !== undefined &&
    (typeof expirySeconds !== 'number' ||
      !Number.isInteger(expirySeconds) ||
      expirySeconds < MIN_EXPIRY_SECONDS ||
      expirySeconds > MAX_EXPIRY_SECONDS)
  ) {
    return c.json(
      {
        error: 'INVALID_EXPIRY_SECONDS',
        detail: `expirySeconds must be an integer between ${MIN_EXPIRY_SECONDS} and ${MAX_EXPIRY_SECONDS} (90 days) when provided; omit it for the 3600-second default.`,
        expirySeconds
      },
      400
    );
  }
  if (taskType !== undefined && (typeof taskType !== 'string' || taskType.length === 0 || taskType.length > 128)) {
    return c.json({ error: 'INVALID_TASK_TYPE' }, 400);
  }
  if (schemaHash !== undefined && (typeof schemaHash !== 'string' || !/^0x[a-fA-F0-9]{64}$/.test(schemaHash))) {
    return c.json({ error: 'INVALID_SCHEMA_HASH_MUST_BE_HEX' }, 400);
  }
  if (parentDealId !== undefined && (typeof parentDealId !== 'string' || !/^0x[a-fA-F0-9]{64}$/.test(parentDealId))) {
    return c.json({ error: 'INVALID_PARENT_DEAL_ID_MUST_BE_BYTES32_HEX' }, 400);
  }
  if (milestones !== undefined) {
    // L2: the milestone SUM was validated but the COUNT was not. Thousands
    // of milestones make the v2 vault's fund() loop storage pushes until
    // the relayer's transaction is un-includable and the deal can never
    // fund (griefing + a stuck deal; principal stays refundable). Cap the
    // count here; a contract-side cap is the durable fix for the v2 deploy.
    if (Array.isArray(milestones) && milestones.length > MAX_MILESTONES) {
      return c.json(
        {
          error: 'TOO_MANY_MILESTONES',
          detail: `A deal may carry at most ${MAX_MILESTONES} milestones.`,
          count: milestones.length,
          maxMilestones: MAX_MILESTONES
        },
        400
      );
    }
    if (
      !Array.isArray(milestones) ||
      milestones.length === 0 ||
      milestones.some((m: any) => typeof m !== 'string' || !/^\d+$/.test(m) || BigInt(m) === 0n)
    ) {
      return c.json({ error: 'INVALID_MILESTONES_MUST_BE_NONEMPTY_ARRAY_OF_POSITIVE_ATOMIC_STRINGS' }, 400);
    }
    const sum = milestones.reduce((acc: bigint, m: string) => acc + BigInt(m), 0n);
    if (sum !== BigInt(amountRaw)) {
      return c.json(
        { error: 'MILESTONE_SUM_MISMATCH', milestonesSum: sum.toString(), amountRaw },
        400
      );
    }
  }

  // --- Mode selection ------------------------------------------------------
  // Default (mode omitted) is exactly the historical amount rule. An
  // explicit 'held' is honored at any amount; an explicit 'instant' is
  // honored only below the held threshold (see the header comment for why).
  if (requestedMode !== undefined && requestedMode !== 'instant' && requestedMode !== 'held') {
    return c.json({ error: 'INVALID_MODE_MUST_BE_INSTANT_OR_HELD' }, 400);
  }
  if (requestedMode === 'instant' && milestones !== undefined) {
    return c.json(
      {
        error: 'MILESTONES_REQUIRE_HELD_MODE',
        detail:
          'Milestones settle through the held release paths (release-milestone / release-split), which require a held deal. Pass mode:"held" (or omit mode on a deal at/above 25 USDC) — an instant deal settles atomically and its milestones could never be released.'
      },
      400
    );
  }
  const amountAtomic = BigInt(amountRaw);
  if (requestedMode === 'instant' && amountAtomic >= HELD_TIER_THRESHOLD) {
    return c.json(
      {
        error: 'INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD',
        detail:
          'Instant settlement is final the moment fundAndSettle lands: no hold window, no release gate, no refund path. Deals at or above the 25 USDC held threshold must use the held path so the funds sit in the vault until the deliverable is verified (and stay refundable after expiry). Omit mode or pass mode:"held".',
        heldThresholdRaw: HELD_TIER_THRESHOLD.toString(),
        amountRaw
      },
      400
    );
  }
  const mode: 'instant' | 'held' =
    requestedMode ?? (amountAtomic < HELD_TIER_THRESHOLD ? 'instant' : 'held');

  // verifyRequired policy (DRAFT): held, whole-deal only. Instant
  // settles atomically — there is no moment at which a gate could run —
  // and milestones release piecemeal against one deliverable, which a
  // single bound result cannot cover yet. Both combinations are
  // REJECTED at creation rather than silently ungated. (The worker
  // already honors mode:"held" at any amount, so a gated $1 deal is
  // just verifyRequired + mode:"held".)
  if (verifyRequired === true && mode === 'instant') {
    return c.json(
      {
        error: 'VERIFY_REQUIRED_REQUIRES_HELD_MODE',
        detail:
          'verifyRequired releases only after a Verify pass, and instant settlement is final the moment fundAndSettle lands — no hold window, no release gate. Pass mode:"held" (honored at any amount) or drop verifyRequired.'
      },
      400
    );
  }
  if (verifyRequired === true && milestones !== undefined) {
    return c.json(
      {
        error: 'VERIFY_REQUIRED_NO_MILESTONES',
        detail:
          'verifyRequired binds ONE signed Verify result to the whole deal. Milestone releases are not covered by the gate yet, so the combination is rejected instead of shipping partially gated releases.'
      },
      400
    );
  }
  // The rules hash Verify will seal for this deal's rules — computed
  // once, stored on the deal, signed into the desk authorization, and
  // required to match on every gated release path.
  const rulesHash = canonicalHash({
    schema: expectedSchema,
    semantic: (expectedSchema as any)?.['x-paylane-semantic'] ?? null,
    sourcesPath: sourcesPath ?? null
  });

  // --- Safety caps (always on; defaults in utils/limits.ts) ----------------
  const caps = getSafetyCaps(c.env);
  if (amountAtomic > caps.maxDealAtomic) {
    return c.json(
      {
        error: 'DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT',
        detail:
          'The deal amount exceeds this worker\'s per-deal safety cap (MAX_DEAL_USDC). Split the deal or ask the operator to raise the cap.',
        amountRaw,
        maxDealRaw: caps.maxDealAtomic.toString(),
        maxDealUsdc: atomicToUsdc(caps.maxDealAtomic)
      },
      400
    );
  }
  const createdNow = Math.floor(Date.now() / 1000);
  // Early warning only. The binding check is the atomic reservation at
  // settle/fund time, which fails closed if the counter is unreachable.
  const committedLast24h = (await getCommittedVolume(c.env)) ?? 0n;
  if (committedLast24h + amountAtomic > caps.dailyVolumeCapAtomic) {
    return c.json(
      {
        error: 'DAILY_VOLUME_CAP_EXCEEDED',
        detail:
          'Committed volume over the trailing 24h (settled plus funded deals) plus this deal would exceed this worker\'s daily safety cap (DAILY_VOLUME_CAP_USDC). Retry after older volume ages out of the window, or ask the operator to raise the cap.',
        amountRaw,
        committedLast24hRaw: committedLast24h.toString(),
        committedLast24hUsdc: atomicToUsdc(committedLast24h),
        dailyVolumeCapRaw: caps.dailyVolumeCapAtomic.toString(),
        dailyVolumeCapUsdc: atomicToUsdc(caps.dailyVolumeCapAtomic)
      },
      400
    );
  }

  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const dealId = `0x${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;

  const expirySecs = expirySeconds ?? 3600; // validated above when provided (L1)
  const createdAt = createdNow;
  const expiresAt = createdAt + expirySecs;

  // Fee quote at creation (buyer volume + premium from KV).
  const buyerVolumeAtCreation = await getBuyerVolume(c.env, payer);
  const premiumAtCreation = await isPremiumBuyer(c.env, payer);
  const creationQuote = quoteFee(amountRaw, mode === 'held', buyerVolumeAtCreation, premiumAtCreation, !!referrerNorm, undefined, isV1Vault(c.env) ? 'v1' : 'v2');

  const dealRecord: Record<string, unknown> = {
    dealId,
    payer: payer.toLowerCase(),
    payee: payee.toLowerCase(),
    amountRaw,
    expectedSchema,
    mode,
    rulesHash,
    // The vault this deal will fund on (2027-01-01): stamped from the
    // configuration AT CREATION and never rewritten from a later
    // default. Signature domains, release/refund routing and the
    // relayer target all read the vault from the record
    // (storedVaultAddress), so flipping VAULT_ADDRESS while the deal
    // is open cannot reroute it to a vault its signatures were not
    // made for.
    vaultAddress: c.env.VAULT_ADDRESS,
    ...(sourcesPath !== undefined ? { sourcesPath } : {}),
    ...(verifyRequired === true ? { verifyRequired: true, verifyStatus: 'pending' } : {}),
    ...(requestedMode !== undefined ? { modeRequested: requestedMode } : {}),
    status: 'created',
    expirySeconds: expirySecs,
    deliveryWindowSeconds: deliveryWindowSeconds ?? (mode==='held'?86400:3600),
    createdAt,
    ...(taskType !== undefined ? { taskType } : {}),
    ...(schemaHash !== undefined ? { schemaHash } : {}),
    ...(parentDealId !== undefined ? { parentDealId } : {}),
    ...(milestones !== undefined ? { milestones, releasedMilestones: [] as number[] } : {}),
    ...(referrerNorm !== undefined ? { referrer: referrerNorm.toLowerCase() } : {}),
    feeQuoteAtCreation: {
      feeRaw: creationQuote.fee,
      netRaw: creationQuote.net,
      feeSinkShareRaw: creationQuote.feeSinkShare,
      referrerShareRaw: creationQuote.referrerShare,
      bpsCharged: creationQuote.bpsCharged,
      premium: premiumAtCreation
    }
  };

  await c.env.DEALS_KV.put(`deal:${dealId}`, JSON.stringify(dealRecord), {
    expirationTtl: expirySecs + 86400
  });

  if (mode === 'held') {
    const expiryDoId = c.env.DEAL_EXPIRY.idFromName(dealId);
    const expiryDo = c.env.DEAL_EXPIRY.get(expiryDoId);
    await expiryDo.fetch('https://expiry.internal/schedule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dealId, expiresAt })
    });
  }

  return c.json({
    status: 'DEAL_PRE_REGISTERED',
    dealId,
    payer: payer.toLowerCase(),
    payee: payee.toLowerCase(),
    mode,
    amountRaw,
    expirySeconds: expirySecs,
    expiresAt,
    feeRaw: creationQuote.fee,
    bpsCharged: creationQuote.bpsCharged,
    feeQuote: {
      feeRaw: creationQuote.fee,
      netRaw: creationQuote.net,
      feeSinkShareRaw: creationQuote.feeSinkShare,
      referrerShareRaw: creationQuote.referrerShare,
      bpsCharged: creationQuote.bpsCharged,
      mode,
      premium: premiumAtCreation
    },
    ...(taskType !== undefined ? { taskType } : {}),
    ...(schemaHash !== undefined ? { schemaHash } : {}),
    ...(parentDealId !== undefined ? { parentDealId } : {}),
    ...(milestones !== undefined ? { milestones } : {}),
    ...(referrerNorm !== undefined ? { referrer: referrerNorm.toLowerCase() } : {}),
    ...(requestedMode !== undefined ? { modeRequested: requestedMode } : {}),
    deliveryWindowSeconds: deliveryWindowSeconds ?? (mode==='held'?86400:3600),
    rulesHash,
    ...(verifyRequired === true ? { verifyRequired: true, verifyDisclosure: VERIFY_GATED_DISCLOSURE } : {}),
    sign:{deskAuthorization:{method:'personal_sign',message:deskAuthorizeMessage(dealId,rulesHash,verifyRequired===true),note:'Buyer signs this and sends it as deskAuthorization to desk/fund (held) or desk/authorize (instant). It binds the deal id, the Verify rules hash (schema + semantic + sourcesPath) and the verifyRequired flag as its own signed field. It lets Paylane pay the provider once work passes these exact rules.'},dealIntent:{domain:escrowDomain(chainIdForVault(c.env),c.env.VAULT_ADDRESS),types:DEAL_INTENT_TYPES,primaryType:'DealIntent',message:{buyer:payer.toLowerCase(),provider:payee.toLowerCase(),amount:amountRaw,nonce:dealId,expiry:String(expiresAt),mode:mode==='held'?1:0,deliveryWindow:String(deliveryWindowSeconds ?? (mode==='held'?86400:3600))}},permit:{required:false,gasless:true,domain:permitDomain(chainIdForVault(c.env),x402Chain(c.env).usdc),types:PERMIT_TYPES,primaryType:'Permit',message:{owner:payer.toLowerCase(),spender:String(c.env.VAULT_ADDRESS).toLowerCase(),value:amountRaw,nonce:'<fetch USDC.nonces(buyer) at signing>',deadline:String(expiresAt)},note:'EIP-2612 permit: sign and send ONLY to Paylane with DealIntent (desk). Relayer submits permit() then fund/fundAndSettle; buyer needs no ETH/approve. Exact amount, spender=vault.'}}
  });
});

// Public read of escrow metadata (no secrets live in a deal record —
// signatures are never stored in KV).
app.get('/deals/:id', async (c) => {
  const dealId = c.req.param('id');
  const deal = await loadDeal(c.env, dealId);
  if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
  return c.json({ status: 'OK', deal });
});

// GET /deals/:id/receipt — validation receipt for a schema-validated
// settlement (read-everything build, 2026-12-27). Canonical receipt
// + receiptHash, unsigned unless a dedicated RECEIPT_SIGNING_KEY is
// bound; see utils/receipt.ts for the signing decision. 409 until
// the deal actually settles/releases.
app.get('/deals/:id/receipt', async (c) => {
  const deal = await loadDeal(c.env, c.req.param('id'));
  if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
  if (!dealHasReceipt(deal)) {
    return c.json(
      {
        error: 'RECEIPT_NOT_AVAILABLE',
        detail: `Deal status is ${deal.status}; receipts anchor to schema-validated settlements only.`
      },
      409
    );
  }
  const origin = new URL(c.req.url).origin;
  const ctx = {
    chainId: chainIdForVault(c.env),
    vault: String(c.env.VAULT_ADDRESS ?? V1_VAULT_ADDRESS),
    origin
  };
  // Receipt signing (2026-12-27): only when a dedicated
  // RECEIPT_SIGNING_KEY secret is bound. Absent/empty => unsigned,
  // byte-identical to before. Present but malformed, or equal to
  // the relayer key => fail closed with a clean 500; never silently
  // downgrade to unsigned and never sign with the relayer/owner key.
  const signingKey = c.env.RECEIPT_SIGNING_KEY;
  if (signingKey === undefined || signingKey === '') {
    return c.json(buildReceipt(deal, ctx));
  }
  try {
    if (
      c.env.RELAYER_PRIVATE_KEY &&
      signingKey.toLowerCase() === c.env.RELAYER_PRIVATE_KEY.toLowerCase()
    ) {
      throw new Error('RECEIPT_SIGNING_KEY must not be the relayer key');
    }
    const signer = receiptSignerAddress(signingKey);
    return c.json(await signReceipt(buildReceipt(deal, ctx, { signer }), signingKey));
  } catch (err: any) {
    console.error('receipt signing misconfigured:', err?.message ?? String(err));
    return c.json({ error: 'RECEIPT_SIGNING_MISCONFIGURED' }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /v2/x402/settle — settle a pre-registered deal with a signed
// EIP-712 DealIntent. Body: { dealId, intent, signature, deliverablePayload,
// permit?, chainId? }. The optional EIP-2612 permit is submitted to the
// relayer before fund/fundAndSettle (gasless funding); without it the
// buyer needs a standing USDC allowance to the vault. The intent must match the deal (buyer=payer, provider=payee,
// amount=amountRaw) and the signature must recover to the buyer under the
// vault's EIP-712 domain (A2AEscrowMonopolyEngine v6). Instant deals
// schema-validate the deliverable BEFORE any funds move; a mismatch 422s
// and nothing is forwarded to the relayer.
// The old EIP-3009 paymentPayload shape is rejected with a 422 that tells
// the caller what to sign instead.
// ---------------------------------------------------------------------------
app.post('/v2/x402/settle', async (c) => {
  const body = await c.req.json();
  const { dealId, intent, signature, deliverablePayload } = body;

  if (body.paymentPayload && !intent) {
    return c.json(
      {
        x402Status: 'SETTLEMENT_FAILED',
        reason: 'PAYMENT_PAYLOAD_DEPRECATED_USE_DEAL_INTENT',
        detail:
          'The v1 vault settles a signed EIP-712 DealIntent, not an EIP-3009 TransferWithAuthorization. Sign DealIntent{buyer,provider,amount,nonce,expiry,mode,deliveryWindow} (mode: 0 = instant, 1 = held, matching the deal; deliveryWindow: signed delivery window in seconds from funding, 0 = 1h floor) under domain {name:"A2AEscrowMonopolyEngine",version:"6",chainId,verifyingContract:VAULT_ADDRESS} and resubmit as {dealId,intent,signature,deliverablePayload}.'
      },
      422
    );
  }

  // Rules are locked at funding (DRAFT verifyRequired): a settle body
  // carrying rules or gate fields is a caller-visible 400.
  const settleRulesErr = rulesLockedGuard(c, body, 'x402');
  if (settleRulesErr) return settleRulesErr;

  const deal = dealId ? await loadDeal(c.env, dealId) : null;
  if (!deal) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'UNKNOWN_OR_EXPIRED_DEAL' }, 404);
  }
  if (deal.status !== 'created') {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'DEAL_ALREADY_PROCESSED' }, 409);
  }

  const shapeError = validateIntentShape(intent);
  if (shapeError) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: shapeError }, 400);
  }
  if (!signature || typeof signature !== 'string' || !/^0x[a-fA-F0-9]+$/.test(signature)) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'MISSING_OR_INVALID_SIGNATURE' }, 400);
  }

  const typedIntent: DealIntent = {
    buyer: intent.buyer.toLowerCase() as `0x${string}`,
    provider: intent.provider.toLowerCase() as `0x${string}`,
    amount: String(intent.amount),
    nonce: intent.nonce as `0x${string}`,
    expiry: String(intent.expiry),
    // Signed settlement mode (2026-12-24): 0 = instant, 1 = held.
    // Normalized to a number here; validateIntentShape has already
    // rejected anything that is not 0/1 in number or string form.
    mode: Number(intent.mode),
    // Signed delivery window (2026-12-25): seconds, counted from
    // funding. Absent normalizes to "0" (the vault's 1h floor).
    deliveryWindow: String(intent.deliveryWindow ?? '0'),
    // Carried alongside the v1 intent (not part of the v1 signed struct).
    // The v2 Universal builder (dealIntent.ts) carries it inside the
    // signed struct.
    ...(intent.referrer ? { referrer: intent.referrer.toLowerCase() as `0x${string}` } : {})
  };

  if (
    typedIntent.buyer !== deal.payer ||
    typedIntent.provider !== deal.payee ||
    typedIntent.amount !== deal.amountRaw
  ) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'PAYMENT_PAYLOAD_TERMS_MISMATCH' }, 422);
  }
  // The signature must name THIS deal. Without this, one signed intent fits
  // any deal with the same buyer, provider, amount and mode, so whoever holds
  // it could create a look-alike deal with weaker rules (or no Verify gate)
  // and spend it there. POST /deals already returns nonce = dealId to sign.
  if (!intentNamesDeal(typedIntent, deal)) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'INTENT_NONCE_MUST_BE_DEAL_ID', detail: 'Sign the DealIntent with nonce set to this dealId, as returned in sign.dealIntent.message. A signature with any other nonce is not tied to this deal and its rules.', expectedNonce: deal.dealId }, 422);
  }
  // The signed mode must be the deal's mode. The vault enforces this
  // on-chain too (MODE_MISMATCH), but failing here keeps a mismatched
  // settle from ever reaching the relayer — and, more importantly, a
  // signature made for one path can never be used on the other.
  if (typedIntent.mode !== (deal.mode === 'held' ? 1 : 0)) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'INTENT_MODE_MISMATCH' }, 422);
  }
  if (typedIntent.deliveryWindow !== expectedDeliveryWindow(deal)) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'DELIVERY_WINDOW_MISMATCH', expectedDeliveryWindow: expectedDeliveryWindow(deal), signedDeliveryWindow: typedIntent.deliveryWindow }, 422);
  }
  // The referrer the buyer signed must match the one recorded at deal
  // creation (zero address == no referrer). A mismatch means the signed
  // intent would bind a different referrer than the deal promises.
  const intentReferrer = (intent.referrer ?? '').toLowerCase();
  const dealReferrer = (deal.referrer ?? '').toLowerCase();
  const intentHasReferrer = intentReferrer !== '' && intentReferrer !== ZERO_ADDRESS;
  if (intentHasReferrer !== !!dealReferrer || (intentHasReferrer && intentReferrer !== dealReferrer)) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'REFERRER_MISMATCH' }, 422);
  }
  if (BigInt(typedIntent.expiry) <= BigInt(Math.floor(Date.now() / 1000))) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'INTENT_EXPIRED' }, 422);
  }
  // M6: the vault enforces the INTENT's expiry for refunds, but the worker
  // schedules its refund machinery (DealExpiryDO, cron sweep, expiresAt in
  // responses) from the DEAL's expiry. An intent expiring far beyond the
  // deal — a buyer-client bug, or an integration setting intent expiry
  // independently — would leave the buyer's funds locked until the intent
  // expiry while every worker surface advertises the deal's expiresAt
  // (the worker's refund would revert NOT_EXPIRED on-chain). Bound the
  // intent expiry at the door: it may exceed the deal's expiry by at most
  // INTENT_EXPIRY_GRACE_SECONDS (the SDK signs the deal's expiresAt, so
  // legitimate flows sit inside the grace).
  const dealExpiresAt = deal.createdAt + deal.expirySeconds;
  if (BigInt(typedIntent.expiry) > BigInt(dealExpiresAt + INTENT_EXPIRY_GRACE_SECONDS)) {
    return c.json(
      {
        x402Status: 'SETTLEMENT_FAILED',
        reason: 'INTENT_EXPIRY_EXCEEDS_DEAL_EXPIRY',
        detail:
          'The signed intent expires well after the deal itself. The vault would honor the intent expiry for refunds, stranding the buyer past the deal\'s advertised expiresAt. Sign an intent expiring at (or near) the deal\'s expiresAt.',
        dealExpiresAt,
        intentExpiry: typedIntent.expiry,
        graceSeconds: INTENT_EXPIRY_GRACE_SECONDS
      },
      400
    );
  }

  // L4: the chain is a property of the configured vault, never of the
  // request. A caller-supplied body.chainId used to drive signature
  // verification AND be written into revenue records, letting a caller
  // poison the books with records labeled 8453 for Sepolia settlements.
  // It is deliberately ignored now.
  const chainId = chainIdForVault(c.env);
  // The intent's EIP-712 domain names the vault the DEAL was created
  // for (stored on the record), not whatever vault is configured
  // today: the buyer signed for that vault at creation, and a
  // signature made for one vault never verifies for another.
  const settleVault = storedVaultAddress(deal, c.env);
  let sigValid = false;
  try {
    sigValid = await verifyTypedData({
      address: typedIntent.buyer,
      domain: escrowDomain(chainIdForVaultAddress(settleVault), settleVault as Address),
      types: DEAL_INTENT_TYPES,
      primaryType: 'DealIntent',
      message: intentMessage(typedIntent),
      signature: signature as `0x${string}`
    });
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'SIGNATURE_VERIFICATION_FAILED' }, 422);
  }

  const onChainDealId = deriveDealId(typedIntent);
  deal.intent = typedIntent;
  deal.onChainDealId = onChainDealId;
  // Stamp the vault at funding too (records created before stamping
  // get their vault fixed by the funding that actually happened).
  if (!deal.vaultAddress) deal.vaultAddress = settleVault;
  // Surface the signed delivery window on the deal record itself (it
  // was previously only implicit inside deal.intent): refundOpensAt on
  // the vault is fundedAt + max(this window, 1h), and support/debugging
  // needs it without re-deriving the intent (audit fix 2026-12-25).
  deal.deliveryWindow = typedIntent.deliveryWindow;

  // Daily cap is enforced by the atomic volume reservation below,
  // taken after the settle lock (and, for instant deals, after schema
  // validation) immediately before the relayer submit — see
  // reserveDailyVolume. The previous KV-read recheck here raced under
  // parallel settles and KV eventual consistency.

  // H2: claim the per-deal settle lock IMMEDIATELY before the relayer
  // submit (see settleLockCall). A conflicting reservation means another
  // settle for this deal is in flight (PENDING) or already submitted
  // (COMPLETED) — reject with 409 either way; nothing reaches the relayer.
  const reserve = await settleLockCall(c.env, dealId, 'reserve');
  if (!reserve.body || reserve.body.status !== 'RESERVED') {
    const alreadyCompleted = reserve.body?.existing?.status === 'COMPLETED';
    return c.json(
      {
        x402Status: 'SETTLEMENT_FAILED',
        reason: alreadyCompleted ? 'SETTLE_ALREADY_COMPLETED' : 'SETTLE_IN_PROGRESS'
      },
      409
    );
  }

  if (deal.mode === 'instant') {
    const schemaErrs = deliverableErrors(deal.expectedSchema, deliverablePayload);
    if (schemaErrs) {
      // Definitive pre-submit failure: nothing was sent to the relayer,
      // so the lock is released and a corrected settle may retry at once.
      await settleLockCall(c.env, dealId, 'release');
      return c.json(
        { x402Status: 'SETTLEMENT_FAILED', reason: 'DELIVERABLE_SCHEMA_MISMATCH', errors: schemaErrs },
        422
      );
    }
    const volume = await reserveDailyVolume(c.env, dealId, typedIntent.amount, dealId);
    if (!volume.ok) {
      await settleLockCall(c.env, dealId, 'release');
      return c.json(
        {
          x402Status: 'SETTLEMENT_FAILED',
          reason: 'DAILY_VOLUME_CAP_EXCEEDED',
          committedLast24hRaw: volume.committedRaw,
          dailyVolumeCapRaw: volume.capRaw
        },
        400
      );
    }

    // Gasless funding (EIP-2612): the buyer's permit must reach the
    // relayer BEFORE fundAndSettle — the vault pulls USDC by
    // transferFrom and has nothing to draw until the permit (or a
    // standing approve) creates the allowance. This route silently
    // ignored body.permit until 2027-01-01, so a permit-only buyer
    // always reverted in the fund simulation once any earlier standing
    // allowance was gone (Sepolia practice run, 2026-12-31). A failed
    // permit fails the settle here: lock and volume are released and
    // no fund is attempted. Retry is safe — submitPermit skips the
    // submission when a landed permit already created the allowance.
    const permit = await submitPermit(c, deal, body.permit);
    if (!permit.ok) {
      await settleLockCall(c.env, dealId, 'release');
      await volumeCall(c.env, 'volume-release', { id: dealId });
      return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: permit.error }, 422);
    }
    const { result } = await submitAfterPermit(c.env, {
      fn: 'fundAndSettle',
      params: { intent: typedIntent, signature: signature as `0x${string}`, vault: settleVault as Address }
    }, !!permit.txHash);

    if (!result.ok) {
      if (result.error === 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN') {
        // The submit happened; only its confirmation is unknown. Finalize
        // the lock so no second intent can fund while this one resolves.
        await settleLockCall(c.env, dealId, 'finalize', { txHash: result.txHash, onChainDealId });
        await volumeCall(c.env, 'volume-finalize', { id: dealId });
        deal.status = 'submitted_pending_confirmation';
        deal.pendingSince = Math.floor(Date.now() / 1000);
        deal.settlementTxHash = result.txHash;
        deal.permitTxHash = permit.txHash ?? null;
        await saveDeal(c.env, deal);
        return pendingConfirmation(c, deal, result.txHash);
      }
      // Definitive on-chain revert: the deal did not fund. Release the
      // lock and the volume reservation so a corrected intent can settle.
      await settleLockCall(c.env, dealId, 'release');
      await volumeCall(c.env, 'volume-release', { id: dealId });
      return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
    }

    await settleLockCall(c.env, dealId, 'finalize', { txHash: result.txHash, onChainDealId });
    await volumeCall(c.env, 'volume-finalize', { id: dealId });

    deal.status = 'released';
    deal.settlementTxHash = result.txHash;
    deal.permitTxHash = permit.txHash ?? null;
    // Validation receipt anchor (2026-12-27): hash of the canonical
    // deliverable that just validated. The deliverable itself is
    // never stored.
    deal.deliverableHash = canonicalHash(deliverablePayload ?? null);
    deal.validatedAt = Math.floor(Date.now() / 1000);
    await saveDeal(c.env, deal);
    // Revenue is recorded AFTER the relayer confirms success, never before.
    const revenue = await recordRevenue(c.env, {
      dealId,
      amountRaw: deal.amountRaw,
      mode: 'instant',
      taskType: deal.taskType,
      payer: deal.payer,
      payee: deal.payee,
      referrer: deal.referrer ?? null,
      chainId,
      txHash: result.txHash
    });
    return c.json({
      x402Status: 'SETTLED',
      dealId,
      onChainDealId,
      txHash: result.txHash,
      fee: { feeRaw: revenue.feeRaw, feeSinkShare: revenue.feeSinkShare, referrerShare: revenue.referrerShare, bpsCharged: revenue.bpsCharged }
    });
  }

  // Held mode: fund now, deliverable is verified at release time.
  const heldVolume = await reserveDailyVolume(c.env, dealId, typedIntent.amount, dealId);
  if (!heldVolume.ok) {
    await settleLockCall(c.env, dealId, 'release');
    return c.json(
      {
        x402Status: 'SETTLEMENT_FAILED',
        reason: 'DAILY_VOLUME_CAP_EXCEEDED',
        committedLast24hRaw: heldVolume.committedRaw,
        dailyVolumeCapRaw: heldVolume.capRaw
      },
      400
    );
  }
  // Gasless funding (EIP-2612): same permit-before-fund step as the
  // instant branch above — see the comment there. submitPermit is a
  // no-op when no permit was sent or a standing allowance already
  // covers the amount.
  const permit = await submitPermit(c, deal, body.permit);
  if (!permit.ok) {
    await settleLockCall(c.env, dealId, 'release');
    await volumeCall(c.env, 'volume-release', { id: dealId });
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: permit.error }, 422);
  }
  const { result } = await submitAfterPermit(c.env, {
    fn: 'fund',
    params: { intent: typedIntent, signature: signature as `0x${string}`, vault: settleVault as Address }
  }, !!permit.txHash);
  if (!result.ok) {
    if (result.error === 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN') {
      // Submit happened, confirmation unknown — finalize the lock (H2).
      await settleLockCall(c.env, dealId, 'finalize', { txHash: result.txHash, onChainDealId });
      await volumeCall(c.env, 'volume-finalize', { id: dealId });
      deal.status = 'submitted_pending_confirmation';
      deal.pendingSince = Math.floor(Date.now() / 1000);
      deal.fundTxHash = result.txHash;
      deal.permitTxHash = permit.txHash ?? null;
      await saveDeal(c.env, deal);
      return pendingConfirmation(c, deal, result.txHash);
    }
    // Definitive on-chain revert: not funded — release lock + volume (H2).
    await settleLockCall(c.env, dealId, 'release');
    await volumeCall(c.env, 'volume-release', { id: dealId });
    return c.json({ x402Status: 'SETTLEMENT_FAILED', reason: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
  }

  await settleLockCall(c.env, dealId, 'finalize', { txHash: result.txHash, onChainDealId });
  await volumeCall(c.env, 'volume-finalize', { id: dealId });

  const expiresAt = deal.createdAt + deal.expirySeconds;
  deal.status = 'funded';
  deal.fundedAt = Math.floor(Date.now() / 1000);
  deal.fundTxHash = result.txHash;
  deal.permitTxHash = permit.txHash ?? null;
  await saveDeal(c.env, deal);
  return c.json({ x402Status: 'FUNDED_PENDING_RELEASE', dealId, onChainDealId, txHash: result.txHash, expiresAt });
});

/** How long an unconfirmed release is left alone before a retry may submit
 *  again. The vault pays a deal once, so a repeat can cost gas, not money. */
const RELEASE_RESUBMIT_AFTER_SECONDS = 120;

// ---------------------------------------------------------------------------
// POST /deals/:id/release — release a funded held deal. Requires BOTH a
// schema-valid deliverable AND the buyer's ReleaseApproval signature
// (security review H1): the deliverable alone is not authorization,
// because the schema is public and the provider could present its own
// deliverable to release its own deal. Uses the DERIVED on-chain dealId:
// the old code sent the random KV dealId, which the vault has never seen
// (its deals mapping is keyed by deriveDealId(intent)), so release
// always reverted NOT_HELD.
// ---------------------------------------------------------------------------
app.post('/deals/:id/release', async (c) => {
  const dealId = c.req.param('id') as `0x${string}`;
  const body = await c.req.json();
  const { deliverablePayload, releaseSignature, verifyResult } = body;
  const rulesErr = rulesLockedGuard(c, body);
  if (rulesErr) return rulesErr;

  let deal = await loadDeal(c.env, dealId);
  if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
  if (deal.mode !== 'held') return c.json({ error: 'NOT_A_HELD_DEAL' }, 400);
  if (deal.status !== 'funded') {
    return c.json({ error: 'DEAL_NOT_IN_FUNDED_STATE', currentStatus: deal.status }, 409);
  }

  const onChainDealId: string | undefined =
    deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
  if (!onChainDealId) {
    return c.json(
      {
        error: 'ONCHAIN_DEAL_ID_UNKNOWN',
        detail: 'This deal was funded before the worker recorded its signed DealIntent, so the on-chain deal id cannot be derived. It cannot be released through this endpoint.'
      },
      409
    );
  }

  // Vault routing (2027-01-01): everything below — the signature
  // domain, the relayer target, the release call shape — follows the
  // vault stored on THIS deal, never the request and never the
  // worker's current default.
  const dealVault = storedVaultAddress(deal, c.env);
  const signedVaultDeal = isGuardedVaultAddress(dealVault);

  const authErr = await requireBuyerReleaseApproval(c, deal, onChainDealId, releaseSignature, undefined, dealVault);
  if (authErr) return authErr;

  // --- One release at a time per deal --------------------------------
  // Two overlapping requests used to let the slower one write its stale
  // copy of the deal over a finished release. The record is re-read once
  // the lock is held. A finished release keeps the lock COMPLETED, so a
  // late request reading an old KV copy is turned away as well.
  const lock = await settleLockCall(c.env, dealId, 'reserve', undefined, 'release');
  if (lock.body?.status !== 'RESERVED') {
    const existing = lock.body?.existing;
    return existing?.status === 'COMPLETED'
      ? c.json({ error: 'RELEASE_ALREADY_COMPLETED', txHash: existing.receipt?.txHash }, 409)
      : c.json({ error: 'RELEASE_IN_PROGRESS', detail: 'Another release request for this deal is running. Nothing was submitted by this one.' }, 409);
  }
  let released = false;
  try {
    deal = (await loadDeal(c.env, dealId)) ?? deal;
    if (deal.status !== 'funded') {
      return c.json({ error: 'DEAL_NOT_IN_FUNDED_STATE', currentStatus: deal.status }, 409);
    }

    // --- Retrying an earlier attempt ---------------------------------
    // Every attempt is recorded BEFORE it is submitted. A retry settles
    // what happened to it from the chain:
    //   - paid (receipt, or the vault says SETTLED): finish the record,
    //     submit nothing;
    //   - refunded: say so;
    //   - reverted, or never broadcast: submit again;
    //   - no receipt and the vault still HOLDS the deal: wait out
    //     RELEASE_RESUBMIT_AFTER_SECONDS, then submit again. A dropped
    //     transaction never gets a receipt, so waiting for one forever
    //     left the provider unpaid until the refund opened. If both
    //     transactions land, the vault rejects the second (NOT_HELD).
    const now = Math.floor(Date.now() / 1000);
    const signatureHash = keccak256(releaseSignature as `0x${string}`);
    const dealEnv = envForDeal(c.env, deal);
    const prior = deal.releaseAttempt as
      | { at?: number; vault?: string; signatureHash?: string; txHash?: string; deliverableHash?: string }
      | undefined;
    // Set once the deal is known to be paid. txHash stays undefined when
    // only the vault proves it: an unconfirmed hash is never reported.
    let paid: { txHash?: string; deliverableHash?: string } | null = null;
    // The earlier attempt, while it could still land (not proven reverted).
    let unresolved = prior;
    const alreadyRefunded = async () => {
      deal.status = 'refunded';
      deal.healedFromChainAt = now;
      delete deal.releaseAttempt;
      await saveDeal(c.env, deal);
      return c.json({ error: 'DEAL_ALREADY_REFUNDED', detail: 'The vault already refunded this deal to the buyer. Nothing was released.' }, 409);
    };

    if (prior) {
      const waited = now - (prior.at ?? 0);
      const outstanding = !!prior.txHash && waited < RELEASE_RESUBMIT_AFTER_SECONDS;
      // While a submission is outstanding, only the signature it carried
      // is accepted. Afterwards any valid buyer approval will do (some
      // wallets cannot reproduce the same signature).
      if (outstanding && prior.signatureHash && prior.signatureHash !== signatureHash) {
        return c.json(
          {
            error: 'RELEASE_SIGNATURE_CHANGED',
            retryAfterSeconds: RELEASE_RESUBMIT_AFTER_SECONDS - waited,
            detail: 'A release for this deal was just submitted with a different buyer signature and is not confirmed yet. Retry with the SAME signature, or wait.'
          },
          409
        );
      }
      let receipt: any = null;
      if (prior.txHash) {
        try {
          receipt = await publicClientForEnv(dealEnv).getTransactionReceipt({ hash: prior.txHash as `0x${string}` });
        } catch {
          receipt = null; // not found / unreadable: proves nothing
        }
      }
      if (receipt?.status === 'reverted') unresolved = undefined;
      if (receipt?.status === 'success') {
        paid = { txHash: prior.txHash, deliverableHash: prior.deliverableHash };
      } else if (receipt?.status !== 'reverted') {
        const onChain = await vaultDealStatus(dealEnv, onChainDealId);
        if (onChain === 2) paid = { deliverableHash: prior.deliverableHash };
        else if (onChain === 3) return await alreadyRefunded();
        else if (prior.txHash && (onChain !== 1 || outstanding)) {
          return c.json(
            {
              error: 'RELEASE_CONFIRMATION_PENDING',
              txHash: prior.txHash,
              retryAfterSeconds: Math.max(RELEASE_RESUBMIT_AFTER_SECONDS - waited, 15),
              detail:
                'A release transaction for this deal was submitted but is not confirmed yet. Nothing was resubmitted. Retry shortly: once it confirms the record is finished, and if the vault still holds the deal after the wait the release is submitted again.'
            },
            409
          );
        }
      }
    }

    if (!paid) {
      // Verify gate (DRAFT): a gated deal additionally requires a passing
      // bound Verify result for THIS deal, THESE rules, THIS work, still
      // inside its attestation lifetime. Non-gated deals skip this block
      // entirely — behavior unchanged.
      if (deal.verifyRequired) {
        const gate = await enforcePresentedVerifyResult(c, deal, deliverablePayload, verifyResult);
        if (!gate.ok) return c.json({ error: gate.error, detail: gate.detail }, gate.status as any);
        deal.verifyStatus = 'passed';
        deal.verifyResultHash = gate.resultHash;
      }

      const schemaErrs = deliverableErrors(deal.expectedSchema, deliverablePayload);
      if (schemaErrs) {
        return c.json({ error: 'DELIVERABLE_SCHEMA_MISMATCH', errors: schemaErrs }, 422);
      }

      // Record the attempt BEFORE submitting: if it cannot be saved,
      // nothing is submitted.
      const deliverableHash = canonicalHash(deliverablePayload ?? null);
      // An earlier release may still land, and it paid for THAT work. Two
      // live attempts for different work would leave no way to tell which
      // one the payment was for, so the work is fixed until then.
      if (unresolved?.deliverableHash && unresolved.deliverableHash !== deliverableHash) {
        return c.json(
          {
            error: 'RELEASE_WORK_CHANGED',
            txHash: unresolved.txHash,
            detail: 'An earlier release of this deal was submitted for different work and could still confirm. Nothing was submitted. Retry with the SAME deliverable.'
          },
          409
        );
      }
      deal.releaseAttempt = { at: now, vault: dealVault, signatureHash, deliverableHash };
      try {
        await saveDeal(c.env, deal);
      } catch {
        return c.json(
          { error: 'DEAL_STORAGE_FAILED', detail: 'The release attempt could not be recorded; nothing was submitted. Retry the release.' },
          503
        );
      }

      // The signature forwarded on-chain is the SAME releaseSignature
      // string that requireBuyerReleaseApproval just verified for this
      // deal and this vault — passed through, never re-signed, never
      // re-derived. Old vaults get their original release(dealId) call,
      // untouched; the Guarded vault gets release(dealId, signature).
      const { result } = await submitToRelayer(c.env, {
        fn: 'release',
        params: signedVaultDeal
          ? { dealId: onChainDealId as `0x${string}`, buyerSignature: releaseSignature as `0x${string}`, vault: dealVault as `0x${string}` }
          : { dealId: onChainDealId as `0x${string}`, vault: dealVault as `0x${string}` }
      });
      if (result.ok) {
        paid = { txHash: result.txHash, deliverableHash };
      } else {
        const error = String(result.error ?? '');
        // A rejected or reverted transaction also carries a hash. It is
        // NOT pending: waiting for its receipt would wait forever.
        const definitive = error.startsWith('TX_REJECTED') || error.startsWith('TX_REVERTED_ON_CHAIN');
        if (error.includes('CONFIRMATION_TIMEOUT_PENDING_UNKNOWN') || (result.txHash && !definitive)) {
          if (result.txHash) deal.releaseAttempt.txHash = result.txHash;
          await saveDeal(c.env, deal).catch(() => {});
          return c.json(
            {
              status: 'RELEASE_PENDING_CONFIRMATION',
              dealId,
              onChainDealId,
              txHash: result.txHash,
              retryAfterSeconds: RELEASE_RESUBMIT_AFTER_SECONDS,
              detail:
                'The release was submitted but its confirmation is outstanding. Retry the release: a confirmed transaction finishes the record without resubmitting, and a dropped one is submitted again.'
            },
            202
          );
        }
        // Refused. An earlier submission may be the reason (NOT_HELD), so
        // ask the vault before reporting a failure.
        const onChain = await vaultDealStatus(dealEnv, onChainDealId);
        if (onChain === 2) paid = { deliverableHash: prior?.deliverableHash ?? deliverableHash };
        else if (onChain === 3) return await alreadyRefunded();
        else {
          // Unreadable vault: keep the attempt, so the next retry asks.
          // Otherwise this one was not sent; an earlier one that could
          // still land stays on record.
          if (onChain !== null) {
            if (unresolved) deal.releaseAttempt = unresolved;
            else delete deal.releaseAttempt;
            await saveDeal(c.env, deal).catch(() => {});
          }
          return c.json({ error: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
        }
      }
    }

    if (!paid.txHash) {
      // Proven by the vault alone. If the request that did pay has already
      // finished the record (the lock expires after 10 minutes), keep its hash.
      const latest = await loadDeal(c.env, dealId).catch(() => null);
      if (latest?.status === 'released') {
        paid = { txHash: latest.releaseTxHash, deliverableHash: latest.deliverableHash ?? paid.deliverableHash };
      }
    }
    delete deal.releaseAttempt;
    deal.status = 'released';
    deal.releaseTxHash = paid.txHash;
    deal.deliverableHash = paid.deliverableHash ?? canonicalHash(deliverablePayload ?? null);
    deal.validatedAt = Math.floor(Date.now() / 1000);
    await saveDeal(c.env, deal);
    released = true;
    await settleLockCall(c.env, dealId, 'finalize', { txHash: paid.txHash }, 'release').catch(() => {});
    // Held fee (200/150 schedule, tier on the deal total) is taken at release, not at fund time.
    const revenue = await recordRevenue(c.env, {
      dealId,
      amountRaw: deal.amountRaw,
      mode: 'held',
      taskType: deal.taskType,
      payer: deal.payer,
      payee: deal.payee,
      referrer: deal.referrer ?? null,
      chainId: chainIdForRevenue(c.env),
      txHash: paid.txHash
    });
    return c.json({
      status: 'RELEASED',
      dealId,
      onChainDealId,
      txHash: paid.txHash,
      fee: { feeRaw: revenue.feeRaw, feeSinkShare: revenue.feeSinkShare, referrerShare: revenue.referrerShare, bpsCharged: revenue.bpsCharged }
    });
  } finally {
    // Safe to unlock after a crash too: the recorded attempt makes the
    // next request ask the vault first.
    if (!released) await settleLockCall(c.env, dealId, 'release', undefined, 'release').catch(() => {});
  }
});


// ---------------------------------------------------------------------------
// Milestone / split release — v2 vault only. The live v1 vault has no
// releaseMilestone/releaseSplit, so while VAULT_ADDRESS is the v1 vault
// these return a clear 501 and no funds move. The relayer ABI + request
// shapes are already wired for the v2 vault address. Both take the same
// buyer authorization as /release (H1): milestone releases need a
// MilestoneReleaseApproval signature for the specific index; split
// releases a plain ReleaseApproval.
// ---------------------------------------------------------------------------
app.post('/deals/:id/release-milestone', async (c) => {
  const dealId = c.req.param('id') as `0x${string}`;
  const msBody = await c.req.json();
  const { milestoneIndex, deliverablePayload, releaseSignature } = msBody;
  const msRulesErr = rulesLockedGuard(c, msBody);
  if (msRulesErr) return msRulesErr;

  const deal = await loadDeal(c.env, dealId);
  if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
  if (deal.mode !== 'held') return c.json({ error: 'NOT_A_HELD_DEAL' }, 400);
  if (deal.status !== 'funded') {
    return c.json({ error: 'DEAL_NOT_IN_FUNDED_STATE', currentStatus: deal.status }, 409);
  }
  if (!Array.isArray(deal.milestones)) {
    return c.json({ error: 'DEAL_HAS_NO_MILESTONES' }, 400);
  }
  // Unreachable by construction (creation rejects verifyRequired +
  // milestones); kept as a fail-closed guard, not a silent bypass.
  if (deal.verifyRequired) {
    return c.json({ error: 'VERIFY_REQUIRED_NO_MILESTONES', detail: 'Verify-gated deals cannot carry milestones; the gate covers whole-deal releases only.' }, 400);
  }
  if (!Number.isInteger(milestoneIndex) || milestoneIndex < 0 || milestoneIndex >= deal.milestones.length) {
    return c.json({ error: 'INVALID_MILESTONE_INDEX' }, 400);
  }
  if ((deal.releasedMilestones ?? []).includes(milestoneIndex)) {
    return c.json({ error: 'MILESTONE_ALREADY_RELEASED' }, 409);
  }

  if (isV1Vault(c.env)) {
    return c.json(
      {
        error: 'VAULT_V2_REQUIRED',
        detail:
          'Milestone release needs the v2 vault (releaseMilestone). The configured vault is the v1 vault 0xdbe6429d7f436Bded3F1e620c7878afe18fD221f, which has no such function. No funds moved.'
      },
      501
    );
  }

  const onChainDealId: string | undefined =
    deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
  if (!onChainDealId) return c.json({ error: 'ONCHAIN_DEAL_ID_UNKNOWN' }, 409);

  // Per-milestone buyer approval (H1): the signature covers THIS index.
  const authErr = await requireBuyerReleaseApproval(c, deal, onChainDealId, releaseSignature, milestoneIndex, storedVaultAddress(deal, c.env));
  if (authErr) return authErr;

  const schemaErrs = deliverableErrors(deal.expectedSchema, deliverablePayload);
  if (schemaErrs) {
    return c.json({ error: 'DELIVERABLE_SCHEMA_MISMATCH', errors: schemaErrs }, 422);
  }

  const { result } = await submitToRelayer(c.env, {
    fn: 'releaseMilestone',
    params: { dealId: onChainDealId as `0x${string}`, milestoneIndex }
  });
  if (!result.ok) {
    return c.json({ error: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
  }

  deal.releasedMilestones = [...(deal.releasedMilestones ?? []), milestoneIndex];
  deal.status =
    deal.releasedMilestones.length === deal.milestones.length ? 'released' : 'funded';
  deal.lastMilestoneTxHash = result.txHash;
  await saveDeal(c.env, deal);
  // Milestone fee: amount on the slice, TIER on the deal total
  // (see fees.ts G7, 2026-11-10) — recorded after the relayer confirms.
  const milestoneRevenue = await recordRevenue(c.env, {
    dealId,
    amountRaw: deal.milestones[milestoneIndex],
    mode: 'milestone',
    taskType: deal.taskType,
    payer: deal.payer,
    payee: deal.payee,
    referrer: deal.referrer ?? null,
    chainId: chainIdForRevenue(c.env),
    txHash: result.txHash,
    milestoneIndex,
    dealTotalRaw: deal.amountRaw
  });
  return c.json({
    status: 'MILESTONE_RELEASED',
    dealId,
    milestoneIndex,
    milestoneAmount: deal.milestones[milestoneIndex],
    txHash: result.txHash,
    fee: { feeRaw: milestoneRevenue.feeRaw, feeSinkShare: milestoneRevenue.feeSinkShare, referrerShare: milestoneRevenue.referrerShare, bpsCharged: milestoneRevenue.bpsCharged }
  });
});

app.post('/deals/:id/release-split', async (c) => {
  const dealId = c.req.param('id') as `0x${string}`;
  const splitBody = await c.req.json();
  const { recipients, amounts, deliverablePayload, releaseSignature, verifyResult } = splitBody;
  const splitRulesErr = rulesLockedGuard(c, splitBody);
  if (splitRulesErr) return splitRulesErr;

  const deal = await loadDeal(c.env, dealId);
  if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
  if (deal.mode !== 'held') return c.json({ error: 'NOT_A_HELD_DEAL' }, 400);
  if (deal.status !== 'funded') {
    return c.json({ error: 'DEAL_NOT_IN_FUNDED_STATE', currentStatus: deal.status }, 409);
  }
  if (
    !Array.isArray(recipients) ||
    !Array.isArray(amounts) ||
    recipients.length === 0 ||
    recipients.length > 100 || // relayer-gas bound (security review 2026-12-27)
    recipients.length !== amounts.length ||
    recipients.some((r: any) => typeof r !== 'string' || !/^0x[a-fA-F0-9]{40}$/.test(r)) ||
    amounts.some((a: any) => typeof a !== 'string' || !/^\d+$/.test(a) || BigInt(a) === 0n)
  ) {
    return c.json({ error: 'INVALID_SPLIT_RECIPIENTS_OR_AMOUNTS' }, 400);
  }
  const splitSum = amounts.reduce((acc: bigint, a: string) => acc + BigInt(a), 0n);
  if (splitSum !== BigInt(deal.amountRaw)) {
    return c.json({ error: 'SPLIT_SUM_MISMATCH', splitSum: splitSum.toString(), amountRaw: deal.amountRaw }, 400);
  }

  if (isV1Vault(c.env)) {
    return c.json(
      {
        error: 'VAULT_V2_REQUIRED',
        detail:
          'Split release needs the v2 vault (releaseSplit). The configured vault is the v1 vault 0xdbe6429d7f436Bded3F1e620c7878afe18fD221f, which has no such function. No funds moved.'
      },
      501
    );
  }

  const onChainDealId: string | undefined =
    deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
  if (!onChainDealId) return c.json({ error: 'ONCHAIN_DEAL_ID_UNKNOWN' }, 409);

  const authErr = await requireBuyerSplitReleaseApproval(c, deal, onChainDealId, releaseSignature, recipients, amounts);
  if (authErr) return authErr;

  // Verify gate (DRAFT): same presented-result enforcement as /release.
  if (deal.verifyRequired) {
    const gate = await enforcePresentedVerifyResult(c, deal, deliverablePayload, verifyResult);
    if (!gate.ok) return c.json({ error: gate.error, detail: gate.detail }, gate.status as any);
    deal.verifyStatus = 'passed';
    deal.verifyResultHash = gate.resultHash;
  }

  const schemaErrs = deliverableErrors(deal.expectedSchema, deliverablePayload);
  if (schemaErrs) {
    return c.json({ error: 'DELIVERABLE_SCHEMA_MISMATCH', errors: schemaErrs }, 422);
  }

  const { result } = await submitToRelayer(c.env, {
    fn: 'releaseSplit',
    params: {
      dealId: onChainDealId as `0x${string}`,
      recipients: recipients.map((r: string) => r.toLowerCase()) as `0x${string}`[],
      amounts
    }
  });
  if (!result.ok) {
    return c.json({ error: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
  }

  deal.status = 'released';
  deal.splitReleaseTxHash = result.txHash;
  deal.splitRecipients = recipients;
  deal.splitAmounts = amounts;
  await saveDeal(c.env, deal);
  // Split fee is charged ONCE on the deal total (see fees.ts G7);
  // amountRaw already IS the deal total here, dealTotalRaw is explicit.
  const splitRevenue = await recordRevenue(c.env, {
    dealId,
    amountRaw: deal.amountRaw,
    mode: 'split',
    taskType: deal.taskType,
    payer: deal.payer,
    payee: deal.payee,
    referrer: deal.referrer ?? null,
    chainId: chainIdForRevenue(c.env),
    txHash: result.txHash,
    dealTotalRaw: deal.amountRaw
  });
  return c.json({
    status: 'SPLIT_RELEASED',
    dealId,
    txHash: result.txHash,
    fee: { feeRaw: splitRevenue.feeRaw, feeSinkShare: splitRevenue.feeSinkShare, referrerShare: splitRevenue.referrerShare, bpsCharged: splitRevenue.bpsCharged }
  });
});

// ---------------------------------------------------------------------------
// Monetization endpoints (7.1.0-monetized). All fee math lives in
// src/utils/fees.ts; all revenue/volume state lives in DEALS_KV.
// ---------------------------------------------------------------------------

// GET /fees/quote?amount=<atomic>&held=<true|false>&buyer=<0x>&referrer=<0x>&taskType=<optional>&dealTotal=<atomic>
// Exact quote before signing. buyer is optional (no buyer => volume 0,
// not premium). taskType does not change the fee; it is echoed when given.
// dealTotal is optional: pass the DEAL TOTAL when quoting a milestone
// slice (or a remainder) — the tier is picked from the deal total, the
// fee from `amount` (2026-11-10, see fees.ts G7). Omit it for a
// whole-deal quote, where amount and total are the same.
// Human-friendly alias (2026-12-27 competitor teardown): pricing pages
// and humans think in dollars, not atomic units. amountUsdc=10&mode=held
// is accepted alongside the original atomic amount + held=true|false.
// /fees is an alias so the natural URL never 404s.
const feesQuoteHandler = async (c: any) => {
  let amount = c.req.query('amount');
  const amountUsdcParam = c.req.query('amountUsdc');
  if (!amount && amountUsdcParam) {
    try {
      amount = usdcToAtomic(amountUsdcParam).toString();
    } catch {
      return c.json({ error: 'INVALID_AMOUNT_USDC' }, 400);
    }
  }
  const modeParam = c.req.query('mode');
  if (modeParam !== undefined && !['instant', 'held'].includes(modeParam)) {
    return c.json({ error: 'INVALID_MODE_MUST_BE_INSTANT_OR_HELD', detail: 'mode must be "instant" or "held".' }, 400);
  }
  const heldParam = c.req.query('held') ?? (modeParam === 'held' ? 'true' : undefined);
  const buyer = c.req.query('buyer');
  const referrer = c.req.query('referrer');
  const taskType = c.req.query('taskType');
  const dealTotal = c.req.query('dealTotal');

  if (!amount || !/^\d+$/.test(amount) || BigInt(amount) === 0n) {
    return c.json({ error: 'INVALID_AMOUNT', detail: 'amount must be a positive atomic USDC string (or pass amountUsdc as a decimal).' }, 400);
  }
  if (dealTotal !== undefined && (!/^\d+$/.test(dealTotal) || BigInt(dealTotal) === 0n)) {
    return c.json({ error: 'INVALID_DEAL_TOTAL', detail: 'dealTotal must be a positive atomic USDC string.' }, 400);
  }
  if (buyer !== undefined && !HEX40.test(buyer)) {
    return c.json({ error: 'INVALID_BUYER_ADDRESS' }, 400);
  }
  if (referrer !== undefined && !HEX40.test(referrer)) {
    return c.json({ error: 'INVALID_REFERRER_ADDRESS' }, 400);
  }

  // Cap honesty (live audit 2026-12-27): quoting a fee for an amount
  // POST /deals would reject at the per-deal safety cap misleads
  // integrators into building deals that can never be created.
  // Reject with the same code/status family as deal creation.
  const caps = getSafetyCaps(c.env ?? {});
  if (BigInt(amount) > caps.maxDealAtomic) {
    return c.json(
      {
        error: 'DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT',
        detail: 'The quoted amount exceeds this worker\'s per-deal safety cap (MAX_DEAL_USDC); a deal this size would be rejected at creation. Split the deal or ask the operator to raise the cap.',
        amountRaw: amount,
        amountUsdc: atomicToUsdc(amount),
        maxDealRaw: caps.maxDealAtomic.toString(),
        maxDealUsdc: atomicToUsdc(caps.maxDealAtomic)
      },
      422
    );
  }
  // Mode selection mirrors POST /deals exactly (2027-01-01 fix): an
  // explicit instant request (mode=instant) at or above
  // the 25 USDC held threshold is rejected with the same code /deals
  // returns, and with NO mode given the quote follows the deal-creation
  // default — instant below the threshold, held at or above it. Before
  // this, a no-mode quote defaulted to instant at any amount, so a $50
  // quote showed the $0.75 instant fee for a deal that can only ever be
  // held ($1.00). The threshold is judged on the deal total when one is
  // passed (milestone slice), else on the amount — the same number
  // /deals would judge.
  // held=false is NOT an explicit instant request: the MCP tool and every
  // published SDK send it by default, so it means "no mode chosen" and gets
  // the deal-creation default. Only mode=instant asks for instant.
  const explicitMode: 'instant' | 'held' | undefined =
    modeParam !== undefined ? (modeParam as 'instant' | 'held') : heldParam === 'true' ? 'held' : undefined;
  const modeJudgeAmount = dealTotal !== undefined ? BigInt(dealTotal) : BigInt(amount);
  if (explicitMode === 'instant' && modeJudgeAmount >= HELD_TIER_THRESHOLD) {
    return c.json(
      {
        error: 'INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD',
        detail:
          'Instant settlement is final the moment fundAndSettle lands: no hold window, no release gate, no refund path. Deals at or above the 25 USDC held threshold must use the held path so the funds sit in the vault until the deliverable is verified (and stay refundable after expiry). Omit mode or pass mode:"held".',
        heldThresholdRaw: HELD_TIER_THRESHOLD.toString(),
        amountRaw: amount
      },
      400
    );
  }
  const held = explicitMode !== undefined ? explicitMode === 'held' : modeJudgeAmount >= HELD_TIER_THRESHOLD;
  const buyerVolume = buyer ? await getBuyerVolume(c.env, buyer) : 0n;
  const premium = buyer ? await isPremiumBuyer(c.env, buyer) : false;
  const q = quoteFee(amount, held, buyerVolume, premium, !!referrer, dealTotal, isV1Vault(c.env) ? 'v1' : 'v2');
  return c.json({
    amountRaw: amount,
    amountUsdc: atomicToUsdc(amount),
    feeUsdc: atomicToUsdc(q.fee),
    netUsdc: atomicToUsdc(q.net),
    referrerShareUsdc: atomicToUsdc(q.referrerShare),
    feeSinkShareUsdc: atomicToUsdc(q.feeSinkShare),
    bpsCharged: q.bpsCharged,
    mode: held ? 'held' : 'instant',
    premium,
    ...(buyer ? { buyerVolumeUsdc: atomicToUsdc(buyerVolume) } : {}),
    ...(taskType !== undefined ? { taskType } : {}),
    ...(dealTotal !== undefined ? { dealTotalRaw: dealTotal, dealTotalUsdc: atomicToUsdc(dealTotal) } : {}),
    ...(dealTotal !== undefined && BigInt(dealTotal) > caps.maxDealAtomic
      ? { warnings: ['DEAL_TOTAL_EXCEEDS_MAX_DEAL_LIMIT: a deal with this total would be rejected at creation under the current per-deal cap; the slice quote above is fee math only.'] }
      : {})
  });
};
app.get('/fees/quote', feesQuoteHandler);
app.get('/fees', feesQuoteHandler);

// POST /admin/premium {buyer, premium:boolean} — owner-only.
// Auth: header X-Admin-Secret must equal env ADMIN_SECRET. Unset secret =>
// 503 PREMIUM_ADMIN_DISABLED. The flat monthly premium fee is collected
// OFF-CHAIN (Stripe/billing) — NOT by this endpoint. The premium FLAG
// itself is an on-chain v2-vault property (setPremiumAgent): on a v2
// configuration this endpoint submits it through the relayer and only
// then mirrors it into KV (`premium:<buyer>`), so the two can never
// diverge. On the v1 vault premium does not exist at all — the endpoint
// 501s instead of writing a KV flag the chain would ignore (M4 fix,
// 2026-12-25; previously KV-only, which made quotes and revenue records
// promise 0-fee deals the v1 contract charged in full).
app.post('/admin/premium', async (c) => {
  const adminErr = await requireAdminSecret(c);
  if (adminErr) return adminErr;
  const { buyer, premium } = await c.req.json();
  if (typeof buyer !== 'string' || !HEX40.test(buyer)) {
    return c.json({ error: 'INVALID_BUYER_ADDRESS' }, 400);
  }
  if (typeof premium !== 'boolean') {
    return c.json({ error: 'INVALID_PREMIUM_FLAG_MUST_BE_BOOLEAN' }, 400);
  }
  if (isV1Vault(c.env)) {
    return c.json(
      {
        error: 'PREMIUM_NOT_SUPPORTED_ON_V1_VAULT',
        detail: 'Premium agents exist only on the v2 (universal) vault. The configured v1 vault charges the base fee schedule to every buyer.'
      },
      501
    );
  }
  const { result } = await submitToRelayer(c.env, {
    fn: 'setPremiumAgent',
    params: { buyer: buyer as `0x${string}`, premium }
  });
  if (!result.ok) {
    return c.json({ error: 'PREMIUM_ONCHAIN_SET_FAILED', details: publicRelayerError(result.error) }, 502);
  }
  await c.env.DEALS_KV.put(`premium:${buyer.toLowerCase()}`, premium ? '1' : '0');
  return c.json({ status: 'OK', buyer: buyer.toLowerCase(), premium, txHash: result.txHash });
});

// GET /revenue?range=day|week|month|all&taskType=<optional>&agent=<optional>
// KV-only dashboard (list prefix `revenue:`). Range windows: day = last
// 24h, week = 7d, month = 30d, all = everything. `agent` filters by payee
// (the agent being paid). byReferrer only includes deals that had one.
app.get('/revenue', async (c) => {
  const range = c.req.query('range') ?? 'all';
  if (!['day', 'week', 'month', 'all'].includes(range)) {
    return c.json({ error: 'INVALID_RANGE_MUST_BE_DAY_WEEK_MONTH_ALL', detail: 'range must be day, week, month or all.' }, 400);
  }
  const taskType = c.req.query('taskType');
  const agent = c.req.query('agent')?.toLowerCase();

  const now = Math.floor(Date.now() / 1000);
  const cutoff =
    range === 'day' ? now - 86400 : range === 'week' ? now - 7 * 86400 : range === 'month' ? now - 30 * 86400 : 0;

  let records = await listRevenueRecords(c.env);
  records = records.filter((r) => r.settledAt >= cutoff);
  if (taskType !== undefined) records = records.filter((r) => r.taskType === taskType);
  if (agent !== undefined) records = records.filter((r) => r.payee === agent);

  const totals = bucketize(records);
  let feeSink = 0n;
  let referrerTotal = 0n;
  for (const r of records) {
    feeSink += BigInt(r.feeSinkShare);
    referrerTotal += BigInt(r.referrerShare);
  }
  const recent = [...records]
    .sort((a, b) => b.settledAt - a.settledAt || a.dealId.localeCompare(b.dealId))
    .slice(0, 20);

  return c.json({
    range,
    totals: {
      ...totals,
      feeSinkUsdc: atomicToUsdc(feeSink),
      referrerUsdc: atomicToUsdc(referrerTotal)
    },
    byTaskType: groupBy(records, (r) => r.taskType),
    byAgent: groupBy(records, (r) => r.payee),
    byReferrer: groupBy(
      records.filter((r) => r.referrer),
      (r) => r.referrer as string
    ),
    recent
  });
});

// GET /revenue/:dealId — one deal's fee breakdown (aggregates the base
// record plus any :milestone:/:split partial records for that deal).
app.get('/revenue/:dealId', async (c) => {
  const dealId = c.req.param('dealId');
  const records = await getRevenueForDeal(c.env, dealId);
  if (records.length === 0) {
    return c.json({ error: 'UNKNOWN_DEAL_OR_NO_REVENUE' }, 404);
  }
  let amount = 0n;
  let fee = 0n;
  let feeSink = 0n;
  let referrerTotal = 0n;
  for (const r of records) {
    amount += BigInt(r.amountRaw);
    fee += BigInt(r.feeRaw);
    feeSink += BigInt(r.feeSinkShare);
    referrerTotal += BigInt(r.referrerShare);
  }
  const modes = [...new Set(records.map((r) => r.mode))];
  return c.json({
    dealId,
    amountRaw: amount.toString(),
    feeRaw: fee.toString(),
    feeSinkShare: feeSink.toString(),
    referrerShare: referrerTotal.toString(),
    referrer: records[0].referrer,
    mode: modes.length === 1 ? modes[0] : 'mixed',
    taskType: records[0].taskType,
    payer: records[0].payer,
    payee: records[0].payee,
    settledAt: records[records.length - 1].settledAt,
    chainId: records[0].chainId,
    bpsCharged: records.length === 1 ? records[0].bpsCharged : undefined,
    records
  });
});

// ---------------------------------------------------------------------------
// "Earn as a provider" — public service listings (chain follows the
// configured vault; live worker is Base mainnet).
// NO AUTH on listing in this version — anyone can list anything. Spam /
// abuse / impersonation is a KNOWN GAP: listings are not moderated, not
// verified, and carry no reputation. Do not present a listing as vetted.
// A buyer pays a listed service through the standard x402 pay link, and
// Paylane takes its cut automatically at settlement.
// ---------------------------------------------------------------------------
app.post('/services', async (c) => {
  const { provider, taskType, title, description, priceUsdc, expectedSchema } = await c.req.json();

  if (typeof provider !== 'string' || !HEX40.test(provider) || provider.toLowerCase() === ZERO_ADDRESS) {
    return c.json({ error: 'INVALID_PROVIDER_ADDRESS' }, 400);
  }
  if (typeof taskType !== 'string' || taskType.length === 0 || taskType.length > 128) {
    return c.json({ error: 'INVALID_TASK_TYPE' }, 400);
  }
  if (typeof title !== 'string' || title.length === 0 || title.length > 200) {
    return c.json({ error: 'INVALID_TITLE' }, 400);
  }
  if (description !== undefined && (typeof description !== 'string' || description.length > 2000)) {
    return c.json({ error: 'INVALID_DESCRIPTION' }, 400);
  }
  if (expectedSchema === undefined || typeof expectedSchema !== 'object' || expectedSchema === null) {
    return c.json({ error: 'MISSING_EXPECTED_SCHEMA' }, 400);
  }
  // Same schema bounds as deal creation (security review 2026-12-27):
  // listings previously stored an unbounded, unvalidated schema in KV.
  {
    const schemaJson = JSON.stringify(expectedSchema);
    if (schemaJson.length > MAX_SCHEMA_CHARS) {
      return c.json({ error: 'SCHEMA_TOO_LARGE', size: schemaJson.length }, 400);
    }
    const problem = schemaProblem(expectedSchema);
    if (problem) return c.json({ error: 'INVALID_SCHEMA', detail: problem }, 400);
  }
  let amountRaw: string;
  try {
    amountRaw = usdcToAtomic(priceUsdc).toString();
  } catch {
    return c.json({ error: 'INVALID_PRICE_USDC' }, 400);
  }
  // A listing priced at 0 (sub-atomic rounding) or above the per-deal
  // cap can never settle through this worker — reject it at the door.
  if (BigInt(amountRaw) === 0n || BigInt(amountRaw) > getSafetyCaps(c.env).maxDealAtomic) {
    return c.json({ error: 'PRICE_OUT_OF_RANGE', detail: 'priceUsdc must be positive and within the per-deal cap.' }, 400);
  }

  const serviceId = randomBytes32();
  const service = {
    serviceId,
    provider: provider.toLowerCase(),
    taskType,
    title,
    description: description ?? '',
    priceUsdc: atomicToUsdc(amountRaw),
    amountRaw,
    expectedSchema,
    createdAt: Math.floor(Date.now() / 1000)
  };
  // 90-day TTL (M7 partial fix, 2026-12-25): unauthenticated POSTs
  // could otherwise accumulate unbounded permanent KV entries.
  // Listings are re-publishable; expiry is the spam bound.
  await c.env.DEALS_KV.put(`service:${serviceId}`, JSON.stringify(service), {
    expirationTtl: 90 * 24 * 60 * 60
  });

  const origin = new URL(c.req.url).origin;
  const payUrl =
    `${origin}/x402/pay?amount=${amountRaw}` +
    `&payTo=${provider.toLowerCase()}` +
    `&resource=${serviceId}` +
    `&taskType=${encodeURIComponent(taskType)}`;
  return c.json({ status: 'SERVICE_LISTED', serviceId, payUrl, service }, 201);
});

app.get('/services', async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '20', 10) || 20, 1), 50);
  const cursor = c.req.query('cursor');
  // Search filters (2026-12-27, MCP search_services parity):
  // provider (exact address), taskType (exact), q (case-insensitive
  // substring over title/description/taskType). Filtered reads scan
  // up to 1000 listings then filter+slice — a page-then-filter read
  // would silently miss matches on later pages.
  const fProvider = c.req.query('provider')?.toLowerCase();
  const fTaskType = c.req.query('taskType');
  const fQ = c.req.query('q')?.toLowerCase();
  if (fProvider !== undefined && !HEX40.test(fProvider)) {
    return c.json({ error: 'INVALID_PROVIDER_ADDRESS' }, 400);
  }
  const filtered = fProvider !== undefined || fTaskType !== undefined || fQ !== undefined;
  const page: Awaited<ReturnType<KVNamespace['list']>> = await c.env.DEALS_KV.list({
    prefix: 'service:',
    limit: filtered ? 1000 : limit,
    ...(cursor && !filtered ? { cursor } : {})
  });
  const services: any[] = [];
  for (const k of page.keys) {
    const raw = await c.env.DEALS_KV.get(k.name);
    if (!raw) continue;
    try {
      services.push(JSON.parse(raw));
    } catch {
      // Skip a corrupt listing rather than failing the whole list.
    }
  }
  services.sort((a, b) => b.createdAt - a.createdAt);
  let visible = services;
  if (filtered) {
    visible = services
      .filter(
        (svc) =>
          (fProvider === undefined || String(svc.provider ?? '').toLowerCase() === fProvider) &&
          (fTaskType === undefined || svc.taskType === fTaskType) &&
          (fQ === undefined ||
            `${svc.title ?? ''} ${svc.description ?? ''} ${svc.taskType ?? ''}`
              .toLowerCase()
              .includes(fQ))
      )
      .slice(0, limit);
  }
  // Validation-backed track record per provider (2026-12-27): settled
  // deals are schema-validated releases recorded in revenue. Honest
  // limits: listings are unauthenticated and self-dealing is possible,
  // so stats are evidence, not endorsement.
  const records = await listRevenueRecords(c.env);
  for (const svc of visible) {
    svc.providerStats = providerStats(records, String(svc.provider ?? '').toLowerCase());
  }
  return c.json({
    services: visible,
    count: visible.length,
    note: 'Listings are unauthenticated and unmoderated. providerStats counts schema-validated settled deals recorded by this worker; self-dealing is possible.',
    ...(!filtered && !page.list_complete ? { cursor: page.cursor } : {}),
    ...(filtered && !page.list_complete ? { scanTruncated: true } : {})
  });
});

// GET /providers/:address/reputation — validation-backed track record:
// settled (schema-validated) deals, volume, distinct buyers, refunds.
// The reputation signal competitors cannot fake without settling real
// validated deals through escrow. Still gameable by self-dealing —
// stated in the response, never hidden.
function providerStats(records: Awaited<ReturnType<typeof listRevenueRecords>>, provider: string) {
  const mine = records.filter((r) => r.payee === provider);
  const settled = mine.filter((r) => r.mode !== 'refund');
  const refunds = mine.filter((r) => r.mode === 'refund');
  const volume = settled.reduce((a, r) => a + BigInt(r.amountRaw), 0n);
  const fees = settled.reduce((a, r) => a + BigInt(r.feeRaw), 0n);
  return {
    settledDeals: settled.length,
    volumeUsdc: atomicToUsdc(volume),
    feesPaidUsdc: atomicToUsdc(fees),
    distinctBuyers: new Set(settled.map((r) => r.payer)).size,
    refunds: refunds.length,
    lastSettledAt: settled.length ? Math.max(...settled.map((r) => r.settledAt)) : null
  };
}

app.get('/providers/:address/reputation', async (c) => {
  const address = c.req.param('address');
  if (!HEX40.test(address)) return c.json({ error: 'INVALID_PROVIDER_ADDRESS' }, 400);
  const provider = address.toLowerCase();
  const records = await listRevenueRecords(c.env);
  const svcPage = await c.env.DEALS_KV.list({ prefix: 'service:', limit: 1000 });
  let listings = 0;
  for (const k of svcPage.keys) {
    const raw = await c.env.DEALS_KV.get(k.name);
    if (!raw) continue;
    try {
      if (String(JSON.parse(raw).provider ?? '').toLowerCase() === provider) listings++;
    } catch { /* skip corrupt listing */ }
  }
  return c.json({
    provider,
    ...providerStats(records, provider),
    activeListings: listings,
    basis: 'Schema-validated settled deals recorded by this worker (revenue records).',
    limitations: 'No identity verification; self-dealing between wallets the same party controls is possible. Treat as evidence, not endorsement.'
  });
});

// GET /providers/:address — full provider profile (2026-12-27):
// reputation stats + settled volume + services + validation record,
// aggregated from the SAME existing data as /reputation (revenue
// records + service listings). No invented fields: failed schema
// validations are not persisted anywhere in this worker (a mismatch
// 422s and writes nothing), so validationPassRate is honestly null
// with the reason, not a fabricated percentage. Aggregate-only
// privacy: counts and volumes, never payer addresses or deal ids
// (those are on-chain public via tx hashes, but this surface does
// not enumerate a provider's buyers).
app.get('/providers/:address', async (c) => {
  const address = c.req.param('address');
  if (!HEX40.test(address)) return c.json({ error: 'INVALID_PROVIDER_ADDRESS' }, 400);
  const provider = address.toLowerCase();
  const records = await listRevenueRecords(c.env);
  const mine = records.filter((r) => r.payee === provider);
  const settled = mine.filter((r) => r.mode !== 'refund');
  const refunds = mine.filter((r) => r.mode === 'refund');
  const stats = providerStats(records, provider);

  const byMode: Record<string, { deals: number; volumeUsdc: string }> = {};
  const byTaskType: Record<string, { deals: number; volumeUsdc: string }> = {};
  const modeVol = new Map<string, bigint>();
  const taskVol = new Map<string, bigint>();
  for (const r of settled) {
    modeVol.set(r.mode, (modeVol.get(r.mode) ?? 0n) + BigInt(r.amountRaw));
    taskVol.set(r.taskType, (taskVol.get(r.taskType) ?? 0n) + BigInt(r.amountRaw));
  }
  for (const [mode, vol] of [...modeVol.entries()].sort()) {
    byMode[mode] = {
      deals: settled.filter((r) => r.mode === mode).length,
      volumeUsdc: atomicToUsdc(vol)
    };
  }
  for (const [taskType, vol] of [...taskVol.entries()].sort()) {
    byTaskType[taskType] = {
      deals: settled.filter((r) => r.taskType === taskType).length,
      volumeUsdc: atomicToUsdc(vol)
    };
  }

  const svcPage = await c.env.DEALS_KV.list({ prefix: 'service:', limit: 1000 });
  const services: any[] = [];
  for (const k of svcPage.keys) {
    const raw = await c.env.DEALS_KV.get(k.name);
    if (!raw) continue;
    try {
      const svc = JSON.parse(raw);
      if (String(svc.provider ?? '').toLowerCase() !== provider) continue;
      // Listing summary only — full record (incl. expectedSchema)
      // stays at GET /services/:id.
      services.push({
        serviceId: svc.serviceId,
        taskType: svc.taskType,
        title: svc.title,
        description: svc.description ?? '',
        priceUsdc: svc.priceUsdc,
        createdAt: svc.createdAt
      });
    } catch { /* skip corrupt listing */ }
  }
  services.sort((a, b) => b.createdAt - a.createdAt);

  const origin = new URL(c.req.url).origin;
  return c.json({
    provider,
    profileUrl: `${origin}/providers/${provider}`,
    reputationUrl: `${origin}/providers/${provider}/reputation`,
    stats: {
      ...stats,
      firstSettledAt: settled.length ? Math.min(...settled.map((r) => r.settledAt)) : null,
      refundVolumeUsdc: atomicToUsdc(
        refunds.reduce((a, r) => a + BigInt(r.amountRaw), 0n)
      ),
      // Refunds as a share of recorded outcomes (settled + refunded);
      // null when there is no history to divide by.
      refundRate:
        settled.length + refunds.length > 0
          ? refunds.length / (settled.length + refunds.length)
          : null,
      byMode,
      byTaskType
    },
    validation: {
      // Every settled record here is a schema-validated release by
      // construction: funds move only after the deliverable
      // validates against the buyer's committed schema.
      validatedSettlements: settled.length,
      validationPassRate: null,
      validationPassRateNote:
        'Not recorded: failed validations reject before any state is written, so this worker has no denominator. validatedSettlements counts deliverables that passed and settled; a pass rate would be invented.'
    },
    services,
    activeListings: services.length,
    ...(svcPage.list_complete ? {} : { listingsScanTruncated: true }),
    basis: 'Schema-validated settled deals recorded by this worker (revenue records) plus current service listings.',
    limitations:
      'No identity verification; listings are unauthenticated and unmoderated; self-dealing between wallets the same party controls is possible. Treat as evidence, not endorsement.'
  });
});

app.get('/services/:id', async (c) => {
  const id = c.req.param('id');
  const raw = await c.env.DEALS_KV.get(`service:${id}`);
  if (!raw) return c.json({ error: 'UNKNOWN_SERVICE' }, 404);
  return c.json({ status: 'OK', service: JSON.parse(raw) });
});

// ---------------------------------------------------------------------------
// POST /deals/:id/refund — permissionless manual refund of a funded held
// deal AFTER expiry (mirrors the cron/DO sweep, but callable on demand).
// Normal refund: full principal back, ZERO fee — a zero-fee revenue record
// (mode 'refund', feeRaw '0') is written so the refund is auditable.
// Also the exit for a TIMED-OUT dispute (v2): once the dispute deadline
// (raise + 14 days) passes unresolved, the vault's refund() unfreezes
// and this endpoint accepts the deal in 'disputed' status too — full
// remainder, NO dispute fee (no arbitration happened).
// ---------------------------------------------------------------------------
app.post('/deals/:id/refund', async (c) => {
  const dealId = c.req.param('id') as `0x${string}`;
  const deal = await loadDeal(c.env, dealId);
  if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
  if (deal.mode !== 'held') return c.json({ error: 'NOT_A_HELD_DEAL' }, 400);

  if (deal.status === 'disputed') {
    const now = Math.floor(Date.now() / 1000);
    const deadline =
      deal.dispute?.deadline ??
      (deal.dispute?.openedAt ? deal.dispute.openedAt + DISPUTE_TIMEOUT_SECONDS : 0);
    if (now <= deadline) {
      return c.json({ error: 'DISPUTE_NOT_TIMED_OUT', disputeDeadline: deadline }, 409);
    }
    const disputedOnChainId: string | undefined =
      deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
    if (!disputedOnChainId) return c.json({ error: 'ONCHAIN_DEAL_ID_UNKNOWN' }, 409);
    // The vault enforces the real on-chain deadline; the worker-side
    // deadline above is a pre-check so a too-early call gets a clear
    // 409 instead of an on-chain revert.
    const { result } = await submitToRelayer(c.env, {
      fn: 'refund',
      params: { dealId: disputedOnChainId as `0x${string}`, vault: storedVaultAddress(deal, c.env) as `0x${string}` }
    });
    if (!result.ok) {
      return c.json({ error: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
    }
    deal.status = 'refunded';
    deal.refundTxHash = result.txHash;
    deal.dispute = { ...(deal.dispute ?? {}), resolution: 'timeout-refund', resolvedAt: now };
    await saveDeal(c.env, deal);
    const remainder = remainingAmount(deal);
    await recordZeroFeeRefund(c.env, {
      dealId,
      amountRaw: remainder.toString(),
      taskType: deal.taskType,
      payer: deal.payer,
      payee: deal.payee,
      referrer: deal.referrer ?? null,
      chainId: chainIdForRevenue(c.env),
      txHash: result.txHash
    });
    return c.json({
      status: 'REFUNDED',
      dealId,
      onChainDealId: disputedOnChainId,
      txHash: result.txHash,
      feeRaw: '0',
      refundedAmountRaw: remainder.toString(),
      disputeResolution: 'timeout'
    });
  }

  if (deal.status !== 'funded') {
    return c.json({ error: 'DEAL_NOT_IN_FUNDED_STATE', currentStatus: deal.status }, 409);
  }
  const now = Math.floor(Date.now() / 1000);
  if (now <= deal.createdAt + deal.expirySeconds) {
    return c.json({ error: 'DEAL_NOT_EXPIRED', expiresAt: deal.createdAt + deal.expirySeconds }, 409);
  }
  const onChainDealId: string | undefined =
    deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
  if (!onChainDealId) return c.json({ error: 'ONCHAIN_DEAL_ID_UNKNOWN' }, 409);

  const { result } = await submitToRelayer(c.env, {
    fn: 'refund',
    params: { dealId: onChainDealId as `0x${string}`, vault: storedVaultAddress(deal, c.env) as `0x${string}` }
  });
  if (!result.ok) {
    // Delivery window (2026-12-24, it44 fix 2; formula corrected
    // 2026-12-25): on the current vaults the refund opens at
    // refundOpensAt = fundedAt + max(intent.deliveryWindow,
    // MIN_DELIVERY_WINDOW) — the signed window counted from funding;
    // intent expiry no longer extends it. For a deal funded near its
    // deadline the window can still be closed at the worker-side
    // expiry checked above. Surface that as a clean retryable 409,
    // not a 500. (The relayer collapses most revert reasons to
    // TX_REVERTED_ON_CHAIN — see DealExpiryDO — and for a funded held
    // deal past its worker-side expiry, the not-yet-open refund
    // window is the expected revert.)
    if (result.error?.includes('NOT_EXPIRED') || result.error?.includes('TX_REVERTED_ON_CHAIN')) {
      return c.json(
        {
          error: 'REFUND_WINDOW_NOT_OPEN',
          detail:
            'The deal expiry has passed but the vault delivery window has not: the refund opens at the later of the intent expiry and one hour after funding. Retry shortly.',
          expiresAt: deal.createdAt + deal.expirySeconds
        },
        409
      );
    }
    return c.json({ error: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
  }

  deal.status = 'refunded';
  deal.refundTxHash = result.txHash;
  await saveDeal(c.env, deal);
  const remainder = remainingAmount(deal);
  await recordZeroFeeRefund(c.env, {
    dealId,
    amountRaw: remainder.toString(),
    taskType: deal.taskType,
    payer: deal.payer,
    payee: deal.payee,
    referrer: deal.referrer ?? null,
    chainId: chainIdForRevenue(c.env),
    txHash: result.txHash
  });
  return c.json({ status: 'REFUNDED', dealId, onChainDealId, txHash: result.txHash, feeRaw: '0', refundedAmountRaw: remainder.toString() });
});

// ---------------------------------------------------------------------------
// Dispute flow — v2 vault only, wired end-to-end (2026-12-24; security
// review M1 + the unauthenticated-open gap).
//   POST /deals/:id/dispute          — a deal PARTY (buyer or provider)
//                                      opens a dispute. Requires the
//                                      party's EIP-712 DisputeRaise
//                                      signature over the ON-CHAIN deal
//                                      id (401 without one, 403 when it
//                                      verifies for neither party). The
//                                      worker then submits
//                                      raiseDisputeWithSig via the
//                                      relayer — the relayer is not a
//                                      party, so the contract verifies
//                                      the same signature on-chain —
//                                      and marks the deal disputed ONLY
//                                      after the chain call succeeds, so
//                                      worker state and chain state
//                                      cannot diverge.
//   POST /deals/:id/dispute/resolve  — owner-only (ADMIN_SECRET): the
//                                      vault's resolveDispute releases
//                                      the amount still held to the
//                                      provider or refunds it to the
//                                      buyer, charging 100 bps on the
//                                      amount still held either way
//                                      (mode 'dispute' revenue record).
// The v1 vault has NO dispute functions: on a v1-configured worker both
// endpoints return 501 VAULT_V1_NO_DISPUTES, and the post-expiry refund
// is the only remedy (see POST /deals/:id/refund).
// Deadline: raising starts a 14-day clock (contract DISPUTE_TIMEOUT,
// mirrored in deal.dispute.deadline). If the owner has not resolved by
// then, resolveDispute reverts on-chain (DISPUTE_TIMED_OUT) and
// refund() unfreezes — POST /deals/:id/refund accepts the disputed deal
// and the buyer recovers the full remainder with NO dispute fee.
// ---------------------------------------------------------------------------
app.post('/deals/:id/dispute', async (c) => {
  const dealId = c.req.param('id') as `0x${string}`;
  const body = await c.req.json().catch(() => ({}));
  const deal = await loadDeal(c.env, dealId);
  if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
  if (deal.mode !== 'held') return c.json({ error: 'NOT_A_HELD_DEAL' }, 400);
  if (deal.status !== 'funded') {
    return c.json({ error: 'DEAL_NOT_IN_FUNDED_STATE', currentStatus: deal.status }, 409);
  }
  if (isV1Vault(c.env)) {
    return c.json(
      {
        error: 'VAULT_V1_NO_DISPUTES',
        detail:
          'The configured vault is the v1 vault, which has no dispute function. A held v1 deal that is never released refunds in full to the buyer after expiry (POST /deals/:id/refund, permissionless) — that refund is the remedy. On-chain disputes exist only on the v2 vault.'
      },
      501
    );
  }
  const onChainDealId: string | undefined =
    deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
  if (!onChainDealId) return c.json({ error: 'ONCHAIN_DEAL_ID_UNKNOWN' }, 409);

  const signature = body.signature;
  if (typeof signature !== 'string' || !HEX_SIGNATURE.test(signature)) {
    return c.json(
      {
        error: 'DISPUTE_PARTY_SIGNATURE_REQUIRED',
        detail:
          'Opening a dispute requires an EIP-712 DisputeRaise signature from the deal buyer or provider over the ON-CHAIN deal id, passed as `signature` (see the SDK signDisputeRaise / sign_dispute_raise helpers). Anyone could learn a deal id; only a party can freeze a deal.'
      },
      401
    );
  }
  // The raiser is whichever party the signature verifies for. The
  // contract re-verifies the same signature on-chain and requires the
  // recovered signer to equal the raiser, so this pre-check and the
  // on-chain check cannot disagree about who raised the dispute.
  const domain = escrowDomain(chainIdForVault(c.env), c.env.VAULT_ADDRESS);
  let raiser: string | null = null;
  for (const party of [deal.payer, deal.payee]) {
    try {
      const ok = await verifyTypedData({
        address: party as Address,
        domain,
        types: DISPUTE_RAISE_TYPES,
        primaryType: 'DisputeRaise',
        message: disputeRaiseMessage(onChainDealId as `0x${string}`, party as `0x${string}`),
        signature: signature as `0x${string}`
      });
      if (ok) {
        raiser = party;
        break;
      }
    } catch {
      /* not this party — try the other */
    }
  }
  if (!raiser) {
    return c.json(
      {
        error: 'DISPUTE_PARTY_SIGNATURE_INVALID',
        detail:
          'The signature does not verify as the deal buyer or provider raising a dispute on this deal. Only a deal party can open a dispute.'
      },
      403
    );
  }

  const { result } = await submitToRelayer(c.env, {
    fn: 'raiseDisputeWithSig',
    params: {
      dealId: onChainDealId as `0x${string}`,
      raiser: raiser as `0x${string}`,
      signature: signature as `0x${string}`
    }
  });
  if (!result.ok) {
    // The chain did not move, so worker state must not claim DISPUTED.
    return c.json({ error: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
  }

  const openedAt = Math.floor(Date.now() / 1000);
  deal.status = 'disputed';
  deal.dispute = {
    reason: typeof body.reason === 'string' ? body.reason.slice(0, 1000) : undefined,
    openedAt,
    openedBy: raiser,
    deadline: openedAt + DISPUTE_TIMEOUT_SECONDS,
    onChainDealId,
    raiseTxHash: result.txHash
  };
  await saveDeal(c.env, deal);
  return c.json({
    status: 'DISPUTED',
    dealId,
    onChainDealId,
    openedBy: raiser,
    disputeDeadline: deal.dispute.deadline,
    txHash: result.txHash
  });
});

app.post('/deals/:id/dispute/resolve', async (c) => {
  const adminErr = await requireAdminSecret(c);
  if (adminErr) return adminErr;
  const dealId = c.req.param('id') as `0x${string}`;
  const resolveBody = await c.req.json();
  const { resolution, deliverablePayload, verifyOverride, verifyOverrideReason } = resolveBody;
  const resolveRulesErr = rulesLockedGuard(c, resolveBody);
  if (resolveRulesErr) return resolveRulesErr;
  if (resolution !== 'release' && resolution !== 'refund') {
    return c.json({ error: 'INVALID_RESOLUTION_MUST_BE_RELEASE_OR_REFUND', detail: 'resolution must be "release" or "refund".' }, 400);
  }
  const deal = await loadDeal(c.env, dealId);
  if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
  if (deal.status !== 'disputed') {
    return c.json({ error: 'DEAL_NOT_DISPUTED', currentStatus: deal.status }, 409);
  }
  if (isV1Vault(c.env)) {
    return c.json(
      {
        error: 'VAULT_V1_NO_DISPUTES',
        detail:
          'The configured vault is the v1 vault, which has no resolveDispute function, so this dispute cannot be resolved on-chain. The deal\'s remedy is the post-expiry refund (POST /deals/:id/refund).'
      },
      501
    );
  }
  const onChainDealId: string | undefined =
    deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
  if (!onChainDealId) return c.json({ error: 'ONCHAIN_DEAL_ID_UNKNOWN' }, 409);

  if (resolution === 'release') {
    // Verify gate (DRAFT): on a gated deal, a dispute release must
    // either pass a worker-run Verify over a supplied deliverable, or
    // carry an EXPLICIT, RECORDED owner override. There is no silent
    // bypass: the override (flag + reason + timestamp) is written
    // into deal.dispute and returned in the response, so the audit
    // trail shows the gate was consciously overridden, by the owner,
    // for a stated reason. Refund resolutions are unaffected (a
    // refund is the safe direction and never needed the gate).
    if (deal.verifyRequired) {
      if (verifyOverride === true && typeof verifyOverrideReason === 'string' && verifyOverrideReason.length > 0) {
        deal.dispute = {
          ...(deal.dispute ?? {}),
          verifyOverride: { by: 'admin', reason: verifyOverrideReason.slice(0, 1000), at: Math.floor(Date.now() / 1000) }
        };
      } else {
        if (deliverablePayload === undefined) {
          return c.json(
            {
              error: 'VERIFY_RESULT_REQUIRED_FOR_DISPUTE_RELEASE',
              detail: 'This deal is Verify-gated: resolving the dispute in the seller\'s favor requires a deliverable the worker can Verify, or an explicit verifyOverride with a verifyOverrideReason (recorded on the deal).'
            },
            422
          );
        }
        const gate = await runDealVerify(c, deal, deliverablePayload);
        if (gate.outcome === 'unavailable') {
          return c.json({ error: 'VERIFY_UNAVAILABLE', verifyStatus: 'verify_unavailable', detail: 'Verify could not run, so the gated dispute release is blocked (fail closed). Retry when Verify recovers, or use an explicit recorded verifyOverride.', reason: gate.reason }, 503);
        }
        if (gate.outcome !== 'pass') {
          return c.json({ error: 'VERIFY_GATE_BLOCKED_DISPUTE_RELEASE', verifyStatus: gate.outcome, detail: 'The worker-run Verify check did not pass, so the gated dispute release is blocked. An explicit recorded verifyOverride remains available to the owner.' }, 422);
        }
        deal.verifyStatus = 'passed';
        deal.verifyResultHash = gate.resultHash;
      }
    }
    // Owner decision: a deliverable is schema-checked when one is supplied;
    // with no deliverable the owner resolves on their own judgement.
    if (deliverablePayload !== undefined) {
      const schemaErrs = deliverableErrors(deal.expectedSchema, deliverablePayload);
      if (schemaErrs) {
        return c.json({ error: 'DELIVERABLE_SCHEMA_MISMATCH', errors: schemaErrs }, 422);
      }
    }
    // Contract-side arbitration: resolveDispute charges 100 bps on the amount
    // still held and works pre-expiry (release()/refund() cannot do that).
    const { result } = await submitToRelayer(c.env, {
      fn: 'resolveDispute',
      params: { dealId: onChainDealId as `0x${string}`, releaseToProvider: true }
    });
    if (!result.ok) {
      return c.json({ error: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
    }
    deal.status = 'released';
    deal.releaseTxHash = result.txHash;
    deal.dispute = { ...(deal.dispute ?? {}), resolution: 'release', resolvedAt: Math.floor(Date.now() / 1000) };
    await saveDeal(c.env, deal);
    const revenue = await recordRevenue(c.env, {
      dealId,
      amountRaw: remainingAmount(deal).toString(),
      mode: 'dispute',
      taskType: deal.taskType,
      payer: deal.payer,
      payee: deal.payee,
      referrer: deal.referrer ?? null,
      chainId: chainIdForRevenue(c.env),
      txHash: result.txHash,
      resolution: 'release',
      countVolume: true,
      // Normal-fee tier on the deal total, fee amount on the remainder.
      dealTotalRaw: deal.amountRaw
    });
    return c.json({
      status: 'DISPUTE_RESOLVED',
      resolution: 'release',
      dealId,
      txHash: result.txHash,
      fee: { feeRaw: revenue.feeRaw, feeSinkShare: revenue.feeSinkShare, referrerShare: revenue.referrerShare, bpsCharged: revenue.bpsCharged }
    });
  }

  // resolution === 'refund': contract resolveDispute(false) refunds the
  // remainder minus the 100 bps dispute fee and works pre-expiry.
  const { result } = await submitToRelayer(c.env, {
    fn: 'resolveDispute',
    params: { dealId: onChainDealId as `0x${string}`, releaseToProvider: false }
  });
  if (!result.ok) {
    return c.json({ error: 'ON_CHAIN_REVERT', details: publicRelayerError(result.error) }, 500);
  }
  deal.status = 'refunded';
  deal.refundTxHash = result.txHash;
  deal.dispute = { ...(deal.dispute ?? {}), resolution: 'refund', resolvedAt: Math.floor(Date.now() / 1000) };
  await saveDeal(c.env, deal);
  const remainder = remainingAmount(deal);
  const revenue = await recordRevenue(c.env, {
    dealId,
    amountRaw: remainder.toString(),
    mode: 'dispute',
    taskType: deal.taskType,
    payer: deal.payer,
    payee: deal.payee,
    referrer: deal.referrer ?? null,
    chainId: chainIdForRevenue(c.env),
    txHash: result.txHash,
    resolution: 'refund',
    countVolume: false
  });
  return c.json({
    status: 'DISPUTE_RESOLVED',
    resolution: 'refund',
    dealId,
    txHash: result.txHash,
    refundedAmountRaw: remainder.toString(),
    fee: { feeRaw: revenue.feeRaw, feeSinkShare: revenue.feeSinkShare, referrerShare: revenue.referrerShare, bpsCharged: revenue.bpsCharged }
  });
});

// ---------------------------------------------------------------------------
// Standard x402 (Coinbase x402 v1, "exact" scheme) — from first principles.
// GET /x402/pay returns the 402 payment requirements; POST /x402/settle
// consumes an X-PAYMENT header.
//
// INTEROP NOTE (verified against the v1 vault, not against a real x402
// client — no x402 client library was available in this sandbox):
// a bare x402 client signs an EIP-3009 TransferWithAuthorization over the
// USDC domain. The v1 vault's fundAndSettle verifies a DealIntent signature
// over the *vault* EIP-712 domain (A2AEscrowMonopolyEngine v6). Those are
// different digests, so an EIP-3009 signature alone CANNOT settle against
// the v1 vault — forwarding it would revert INVALID_SIGNATURE on-chain.
// This endpoint therefore verifies the EIP-3009 authorization, derives the
// DealIntent from it, and settles through the vault only when the caller
// ALSO supplies payload.intentSignature (a DealIntent-domain signature from
// the same payer). Without it, it 422s with INTENT_SIGNATURE_REQUIRED and
// returns the exact typed data to sign, so a Paylane-aware client can retry.
// A future v2 vault that accepts EIP-3009 authorizations directly would let
// bare x402 clients settle with no second signature.
// ---------------------------------------------------------------------------
function x402Accepts(env: Bindings, amount: string, payTo: string, resource: string, description: string, taskType?: string) {
  const xc = x402Chain(env);
  return {
    x402Version: 1,
    accepts: [
      {
        scheme: 'exact',
        network: xc.network,
        maxAmountRequired: amount,
        resource,
        description,
        mimeType: 'application/json',
        payTo,
        maxTimeoutSeconds: 3600,
        asset: xc.usdc,
        extra: {
          name: usdcDomainName(xc.chainId),
          version: '2',
          ...(taskType ? { taskType } : {})
        }
      }
    ]
  };
}

app.get('/x402/pay', async (c) => {
  const amount = c.req.query('amount');
  const payTo = c.req.query('payTo');
  const resource = c.req.query('resource') ?? '';
  const description = c.req.query('description') ?? '';
  const taskType = c.req.query('taskType');

  if (!amount || !/^\d+$/.test(amount)) {
    return c.json({ error: 'INVALID_AMOUNT_MUST_BE_ATOMIC_USDC_STRING', hint: 'GET /x402/pay?amount=<atomic>&payTo=<0x...>' }, 400);
  }
  if (!payTo || !/^0x[a-fA-F0-9]{40}$/.test(payTo)) {
    return c.json({ error: 'INVALID_PAYTO_ADDRESS' }, 400);
  }

  return c.json(x402Accepts(c.env, amount, payTo, resource, description, taskType), 402);
});

app.post('/x402/settle', (c) =>
  c.json({ error: 'X402_SETTLE_DISABLED', detail: 'Bare x402 settle disabled 2026-12-28: no deliverable check. Use POST /deals + /v2/x402/settle.' }, 410)
);

// --- Escrow desk (findings 3,7,8) -------------------------------------
// Held: POST /deals/:id/desk/fund {intent,signature,permit} -> permit+fund
// Instant: POST /deals/:id/desk/authorize {intent,signature,permit} stores
//   authorization at Paylane only; provider delivers, verify, then settle.
// Provider: POST /deals/:id/desk/deliver {deliverablePayload,providerSignature}
//   providerSignature = personal_sign(deskDeliverMessage(dealId,hash))
//   Pass+funded held -> release WITHOUT buyer approval, work stored.
//   Pass+instant authorized -> permit+fundAndSettle, work stored.
// Buyer: POST /deals/:id/desk/work {buyerSignature} -> deliverable after pay.
// GET /deals/:id/verdict -> signed/unsigned verdict.
/** The signed nonce is the dealId, which ties the signature to one deal record and its locked rules. */
function intentNamesDeal(intent: { nonce: string }, deal: any): boolean {
  return String(intent.nonce).toLowerCase() === String(deal.dealId).toLowerCase();
}
async function checkDeskIntent(c:any, deal:any, intent:any, signature:any){
  const shapeError=validateIntentShape(intent); if(shapeError) return {error:shapeError,status:400};
  if(!signature||typeof signature!=='string') return {error:'MISSING_SIGNATURE',status:400};
  const typed:DealIntent={buyer:intent.buyer.toLowerCase(),provider:intent.provider.toLowerCase(),amount:String(intent.amount),nonce:intent.nonce,expiry:String(intent.expiry),mode:Number(intent.mode),deliveryWindow:String(intent.deliveryWindow??'0')};
  if(typed.buyer!==deal.payer||typed.provider!==deal.payee||typed.amount!==deal.amountRaw) return {error:'TERMS_MISMATCH',status:422};
  if(!intentNamesDeal(typed,deal)) return {error:'INTENT_NONCE_MUST_BE_DEAL_ID',status:422};
  if(typed.mode!==(deal.mode==='held'?1:0)) return {error:'INTENT_MODE_MISMATCH',status:422};
  if(typed.deliveryWindow!==expectedDeliveryWindow(deal)) return {error:'DELIVERY_WINDOW_MISMATCH',status:422};
  if(BigInt(typed.expiry)<=BigInt(Math.floor(Date.now()/1000))) return {error:'INTENT_EXPIRED',status:422};
  let ok=false; const deskVault=storedVaultAddress(deal,c.env); try{ ok=await verifyTypedData({address:typed.buyer,domain:escrowDomain(chainIdForVaultAddress(deskVault),deskVault as Address),types:DEAL_INTENT_TYPES,primaryType:'DealIntent',message:intentMessage(typed),signature:signature as `0x${string}`}); }catch{}
  if(!ok) return {error:'SIGNATURE_VERIFICATION_FAILED',status:422};
  return {typed};
}
/** D1: desk consent is recorded ONLY when the buyer presents their
 *  signed DealIntent to a desk route (fund/authorize). It binds the
 *  deal id + rules hash + verifyRequired flag at that moment. A deal
 *  funded outside the desk (e.g. /v2/x402/settle) has no consent
 *  record and the desk must never release it without the buyer.
 *  body.deskAuthorization, the buyer's personal_sign over
 *  deskAuthorizeMessage(dealId, rulesHash, verifyRequired), is
 *  REQUIRED (E1): the DealIntent covers neither the desk nor the
 *  rules, so whoever holds one could otherwise consent for the buyer,
 *  or spend it on a look-alike deal with weaker rules. */
async function recordDeskConsent(c:any, deal:any, body:any, via:string): Promise<{error?:string,status?:number}> {
  // DRAFT (verifyRequired): consent binds the Verify RULES hash (the
  // {schema, semantic, sourcesPath} triple — the value Verify seals)
  // and the verifyRequired flag as its own signed field. The flag is
  // NOT part of the rules hash; it is covered by this signature
  // separately, so flipping the flag on the deal record after signing
  // invalidates the consent (hasDeskConsent re-checks both).
  const rulesHash=dealRulesHash(deal);
  if(body?.deskAuthorization===undefined) return {error:'DESK_AUTHORIZATION_REQUIRED',status:401};
  if(!(await verifyPartyMessage(deal.payer,deskAuthorizeMessage(deal.dealId,rulesHash,deal.verifyRequired===true),body.deskAuthorization)))
    return {error:'DESK_AUTHORIZATION_INVALID',status:401};
  deal.deskConsent={dealId:deal.dealId,rulesHash,verifyRequired:deal.verifyRequired===true,via,authorizedAt:Math.floor(Date.now()/1000),explicit:true};
  return {};
}
function hasDeskConsent(deal:any): boolean {
  return !!deal.deskConsent && deal.deskConsent.explicit===true && deal.deskConsent.dealId===deal.dealId &&
    deal.deskConsent.rulesHash===dealRulesHash(deal) &&
    deal.deskConsent.verifyRequired===(deal.verifyRequired===true);
}
app.post('/deals/:id/desk/fund', async(c)=>{
  const gate=await deskGate(c); if(gate) return gate;
  const deal=await loadDeal(c.env,c.req.param('id')); if(!deal) return c.json({error:'UNKNOWN_DEAL'},404);
  // The desk refuses Guarded-vault deals outright (2027-01-01): a
  // Guarded release needs the buyer's own ReleaseApproval signature,
  // which the desk never holds, so funding one through the desk would
  // strand it until refund. Refused before any intent check, lock,
  // permit or submission.
  if(isGuardedVaultAddress(storedVaultAddress(deal,c.env))) return c.json({error:'DESK_UNSUPPORTED_ON_GUARDED_VAULT',detail:'This deal settles on EscrowVaultGuarded, whose release requires the buyer\u2019s own signature. The desk cannot release it; use the standard buyer-signed release flow for this deal.'},409);
  if(deal.mode!=='held') return c.json({error:'DESK_FUND_HELD_ONLY_USE_AUTHORIZE_FOR_INSTANT'},400);
  if(deal.status!=='created') return c.json({error:'DEAL_NOT_CREATED',currentStatus:deal.status},409);
  const body=await c.req.json().catch(()=>({}));
  const chk:any=await checkDeskIntent(c,deal,body.intent,body.signature); if(chk.error) return c.json({error:chk.error},chk.status as any);
  const consent=await recordDeskConsent(c,deal,body,'desk/fund'); if(consent.error) return c.json({error:consent.error},consent.status as any);
  // D3: take the settle lock BEFORE the permit/volume/relayer, so
  // parallel funds (fresh nonce retry) cannot both reach the relayer.
  const reserve=await settleLockCall(c.env,deal.dealId,'reserve');
  if(!reserve.body||reserve.body.status!=='RESERVED')
    return c.json({error:reserve.body?.existing?.status==='COMPLETED'?'SETTLE_ALREADY_COMPLETED':'SETTLE_IN_PROGRESS'},409);
  const volume=await reserveDailyVolume(c.env,deal.dealId,deal.amountRaw,deal.dealId);
  if(!volume.ok){ await settleLockCall(c.env,deal.dealId,'release'); return c.json({error:'DAILY_VOLUME_CAP_EXCEEDED'},400); }
  const permit=await submitPermit(c,deal,body.permit);
  if(!permit.ok){ await settleLockCall(c.env,deal.dealId,'release'); await volumeCall(c.env,'volume-release',{id:deal.dealId}); return c.json({error:permit.error},422); }
  deal.intent=chk.typed; deal.onChainDealId=deriveDealId(chk.typed); deal.deliveryWindow=chk.typed.deliveryWindow; deal.desk=true;
  // E4: record the attempt BEFORE money moves. If this write fails,
  // nothing is funded; if a later one fails, reconcile reads the vault.
  deal.status='submitted_pending_confirmation'; deal.pendingSince=Math.floor(Date.now()/1000);
  try{ await saveDeal(c.env,deal); }catch{
    await settleLockCall(c.env,deal.dealId,'release'); await volumeCall(c.env,'volume-release',{id:deal.dealId});
    return c.json({error:'DEAL_STORAGE_FAILED',detail:'Deal could not be recorded; nothing was funded. Retry.'},503);
  }
  const {result}=await submitAfterPermit(c.env,{fn:'fund',params:{intent:chk.typed,signature:body.signature,vault:storedVaultAddress(deal,c.env) as Address}},!!permit.txHash);
  if(!result.ok){
    if(result.error==='CONFIRMATION_TIMEOUT_PENDING_UNKNOWN'){
      // D3a: submit happened, confirmation unknown. Finalize lock +
      // volume, mark pending; reconcile heals to funded/created.
      await settleLockCall(c.env,deal.dealId,'finalize',{txHash:result.txHash,onChainDealId:deal.onChainDealId});
      await volumeCall(c.env,'volume-finalize',{id:deal.dealId});
      deal.status='submitted_pending_confirmation'; deal.pendingSince=Math.floor(Date.now()/1000);
      deal.fundTxHash=result.txHash; deal.permitTxHash=permit.txHash??null; await saveDeal(c.env,deal);
      return pendingConfirmation(c,deal,result.txHash);
    }
    // Definitive: nothing was funded, so undo the pending marker first.
    deal.status='created'; delete deal.pendingSince; await saveDeal(c.env,deal);
    await settleLockCall(c.env,deal.dealId,'release'); await volumeCall(c.env,'volume-release',{id:deal.dealId});
    return c.json({error:'ON_CHAIN_REVERT',details:publicRelayerError(result.error)},500);
  }
  await settleLockCall(c.env,deal.dealId,'finalize',{txHash:result.txHash,onChainDealId:deal.onChainDealId});
  await volumeCall(c.env,'volume-finalize',{id:deal.dealId});
  deal.status='funded'; deal.fundedAt=Math.floor(Date.now()/1000); deal.fundTxHash=result.txHash; deal.permitTxHash=permit.txHash??null; await saveDeal(c.env,deal);
  return c.json({status:'DESK_FUNDED',dealId:deal.dealId,onChainDealId:deal.onChainDealId,txHash:result.txHash,permitTxHash:permit.txHash??null,next:'Provider delivers ONLY to POST /deals/:id/desk/deliver'});
});
app.post('/deals/:id/desk/authorize', async(c)=>{
  const gate=await deskGate(c); if(gate) return gate;
  const deal=await loadDeal(c.env,c.req.param('id')); if(!deal) return c.json({error:'UNKNOWN_DEAL'},404);
  // Same Guarded refusal as desk/fund: the desk never holds the
  // buyer's ReleaseApproval signature a Guarded release requires.
  if(isGuardedVaultAddress(storedVaultAddress(deal,c.env))) return c.json({error:'DESK_UNSUPPORTED_ON_GUARDED_VAULT',detail:'This deal settles on EscrowVaultGuarded, whose release requires the buyer\u2019s own signature. The desk cannot release it; use the standard buyer-signed release flow for this deal.'},409);
  if(deal.mode!=='instant') return c.json({error:'DESK_AUTHORIZE_INSTANT_ONLY_USE_FUND_FOR_HELD'},400);
  if(deal.status!=='created') return c.json({error:'DEAL_NOT_CREATED',currentStatus:deal.status},409);
  const body=await c.req.json().catch(()=>({}));
  const chk:any=await checkDeskIntent(c,deal,body.intent,body.signature); if(chk.error) return c.json({error:chk.error},chk.status as any);
  const consent=await recordDeskConsent(c,deal,body,'desk/authorize'); if(consent.error) return c.json({error:consent.error},consent.status as any);
  deal.intent=chk.typed; deal.onChainDealId=deriveDealId(chk.typed); deal.desk=true; deal.status='desk_authorized';
  await saveDeal(c.env,deal);
  // Bearer authorization stored at Paylane only, TTL to intent expiry. Never returned by GET /deals/:id (separate key).
  const ttl=Math.max(60,Number(chk.typed.expiry)-Math.floor(Date.now()/1000));
  await c.env.DEALS_KV.put(`deskauth:${deal.dealId}`,JSON.stringify({intent:chk.typed,signature:body.signature,permit:body.permit??null}),{expirationTtl:ttl});
  return c.json({status:'DESK_AUTHORIZED',dealId:deal.dealId,onChainDealId:deal.onChainDealId,next:'Provider delivers ONLY to POST /deals/:id/desk/deliver; verify-then-settle'});
});
app.post('/deals/:id/desk/deliver', async(c)=>{
  const gate=await deskGate(c); if(gate) return gate;
  const deal=await loadDeal(c.env,c.req.param('id')); if(!deal) return c.json({error:'UNKNOWN_DEAL'},404);
  const body=await c.req.json().catch(()=>({}));
  if(!('deliverablePayload' in body)) return c.json({error:'MISSING_DELIVERABLE'},400);
  const hash=canonicalHash(body.deliverablePayload??null);
  if(!(await verifyPartyMessage(deal.payee,deskDeliverMessage(deal.dealId,hash),body.providerSignature)))
    return c.json({error:'PROVIDER_SIGNATURE_INVALID',detail:`personal_sign "${deskDeliverMessage(deal.dealId,'<deliverableHash>')}" as provider`},401);
  // D4 + D1: status and consent are checked BEFORE verifying or
  // saving anything. A paid/pending/refunded deal record can never
  // be rewritten by a later delivery, and a deal with no buyer desk
  // consent (funded outside the desk) can never be desk-released.
  const deliverableStatus = deal.mode==='held' ? 'funded' : 'desk_authorized';
  if(deal.status!==deliverableStatus)
    return c.json({error:'DEAL_NOT_DELIVERABLE',currentStatus:deal.status},409);
  if(!hasDeskConsent(deal))
    return c.json({error:'DESK_CONSENT_REQUIRED',detail:'No buyer desk authorization on record for this deal/schema. Deals funded outside the desk release only with the buyer ReleaseApproval (POST /deals/:id/release).'},403);
  // Signed vault (2027-01-01): a desk release is authorized by the
  // buyer's desk consent, NOT by a buyer ReleaseApproval signature —
  // and the Guarded vault's release REQUIRES the buyer's signature
  // on-chain. There is no desk signature to forward, so a held deal
  // on the Guarded vault can never be desk-released. Refuse here —
  // before the delivery lock, before any work is stored, before any
  // submission: the explicit early error is the behavior, not a
  // failed on-chain call after the fact. (Instant desk deals settle
  // through fundAndSettle, which the operator submits — unaffected.
  // The desk stays DESK_DISABLED in production regardless.)
  if(deal.mode==='held' && isGuardedVaultAddress(storedVaultAddress(deal,c.env)))
    return c.json({error:'DESK_RELEASE_UNSUPPORTED_ON_GUARDED_VAULT',detail:'This deal funded on EscrowVaultGuarded, whose release requires the buyer ReleaseApproval signature on-chain. Desk delivery carries no buyer signature, so the desk cannot release it — nothing was stored and nothing was submitted. The buyer releases via POST /deals/:id/release; after the delivery window anyone can refund.'},409);
  // E2/E3: one delivery at a time, locked before anything is saved.
  // KV can serve a stale "funded" for ~60s after payment and a second
  // delivery can arrive mid-payment; without this either one could
  // replace the stored work or reopen a paid deal.
  const deliverLock=await settleLockCall(c.env,deal.dealId,'reserve',undefined,'desk-deliver');
  if(!deliverLock.body||deliverLock.body.status!=='RESERVED')
    return c.json({error:deliverLock.body?.existing?.status==='COMPLETED'?'DESK_DELIVER_ALREADY_COMPLETED':'DESK_DELIVER_IN_PROGRESS'},409);
  const unlockDelivery=()=>settleLockCall(c.env,deal.dealId,'release',undefined,'desk-deliver');
  // ROUND-4 FIX #1 (payment ambiguity): a previous delivery may have
  // submitted a payment whose outcome was never resolved (the relayer
  // call broke after broadcast, or the lock finalize failed after a
  // confirmed submit). That attempt is recorded on the deal
  // (deal.paymentAttempt) BEFORE the submit, in the pay branches
  // below. Before accepting new work — which would overwrite the
  // stored deliverable — or paying again, check the VAULT: only an
  // on-chain HELD/NONE proves the payment was NOT sent and clears
  // the attempt. SETTLED/REFUNDED heals the record to its terminal
  // state. Anything else (DISPUTED, or the chain unreadable) refuses
  // the delivery, fail closed: the paid-for work cannot be replaced
  // while a payment is unaccounted for.
  if(deal.paymentAttempt && deal.onChainDealId){
    const chainStatus=await vaultDealStatus(envForDeal(c.env,deal),deal.onChainDealId);
    if(chainStatus===2||chainStatus===3){
      deal.status=chainStatus===2?'released':'refunded';
      deal.healedFromChainAt=Math.floor(Date.now()/1000);
      if(deal.paymentAttemptTxHash && !deal.releaseTxHash) deal.releaseTxHash=deal.paymentAttemptTxHash;
      // Revenue first: if it fails, the attempt stays on the record and reconcile tries again.
      if(chainStatus===2) await recordRevenue(c.env,{dealId:deal.dealId,amountRaw:String(deal.amountRaw),mode:deal.mode==='held'?'held':'instant',taskType:deal.taskType,payer:deal.payer,payee:deal.payee,referrer:deal.referrer??null,txHash:deal.releaseTxHash} as any);
      delete deal.paymentAttempt;
      await saveDeal(c.env,deal);
      if(deal.releaseTxHash) await settleLockCall(c.env,deal.dealId,'finalize',{txHash:deal.releaseTxHash},'desk-deliver');
      else await unlockDelivery();
      return c.json({error:'DEAL_NOT_DELIVERABLE',currentStatus:deal.status,detail:'A previous delivery\'s payment is already settled on-chain; the record was healed from the vault. No new work was accepted.'},409);
    }
    if(chainStatus===1||chainStatus===0){
      // Proven not sent: clear the attempt and let this delivery proceed.
      delete deal.paymentAttempt; delete deal.paymentAmbiguousAt; delete deal.paymentAmbiguousReason; delete deal.paymentAttemptTxHash;
      await saveDeal(c.env,deal);
    } else {
      await unlockDelivery();
      return c.json({error:'PAYMENT_OUTCOME_UNRESOLVED',detail:'A previous delivery submitted a payment whose outcome is unresolved, and the vault does not prove it went unsent. New work is refused and nothing will be paid again until the chain state settles it — the paid-for work cannot be replaced meanwhile.',chainStatus},503);
    }
  }
  // Once a payment may have been sent, only the same work is accepted.
  // The vault saying HELD is not proof: a lagging node says it too.
  const pinnedBefore=!!deal.pinnedWorkHash;
  if(deal.pinnedWorkHash && deal.pinnedWorkHash!==hash){ await unlockDelivery(); return c.json({error:'WORK_PINNED_BY_PAYMENT_ATTEMPT'},409); }
  const schemaErrs=deliverableErrors(deal.expectedSchema,body.deliverablePayload)??[];
  const semErrs=semanticErrors((deal.expectedSchema as any)?.['x-paylane-semantic'],body.deliverablePayload);
  const errors=[...schemaErrs,...semErrs];
  if(errors.length){
    deal.deliverableHash=hash;
    deal.verdict=await buildVerdict(deal,'fail',c.env.RECEIPT_SIGNING_KEY,c.env.RELAYER_PRIVATE_KEY);
    await saveDeal(c.env,deal); await unlockDelivery();
    return c.json({status:'DESK_VERIFY_FAILED',errors,verdict:deal.verdict,note:'Work withheld. Provider may retry within window.'},422);
  }
  // Verify gate (DRAFT): on a gated deal the WORKER runs Verify
  // itself over the locked rules — the seller never submits a result,
  // so it cannot cherry-pick a favorable run. ROUND 4: the gate runs
  // BEFORE the work is stored. Rounds 1–3 stored the work first (the
  // D2 position below), so a delivery whose work FAILED the gate
  // still overwrote the previously saved deliverable — after an
  // ambiguous payment (fix #1) the seller could replace the
  // paid-for work with garbage that merely had to fail politely
  // (reviewer probes P/Q). Now: a definitively failing delivery
  // never touches the stored work or deliverableHash; an
  // unavailable check saves the work and parks (resubmit model);
  // a pass saves the work and pays — still stored BEFORE the
  // payment submit (D2), so a paid deal never has missing work.
  if(deal.verifyRequired){
    const gate=await runDealVerify(c,deal,body.deliverablePayload);
    if(gate.outcome==='unavailable'){
      // Fail closed WITHOUT failing the work. 'verify_unavailable'
      // is a state distinct from 'failed'. ROUND 4: automatic
      // retries are CUT from v1 (Cole's decision) — nothing
      // re-runs the gate in the background. The work is saved,
      // nothing is released, and the SELLER DELIVERS AGAIN once
      // Verify is back; the new delivery is checked fresh. If
      // Verify never recovers, the buyer refunds at the window
      // even if the work was good — that rule is in the
      // seller-facing disclosure (VERIFY_GATED_DISCLOSURE).
      try{
        await c.env.DEALS_KV.put(`deskwork:${deal.dealId}`,JSON.stringify(body.deliverablePayload),{expirationTtl:90*86400});
      }catch{
        await unlockDelivery();
        return c.json({error:'WORK_STORAGE_FAILED',detail:'Deliverable could not be stored; no payment submitted. Retry delivery.'},503);
      }
      deal.deliverableHash=hash;
      deal.verifyStatus='verify_unavailable';
      deal.verifyUnavailableReason=gate.reason;
      delete deal.verifyUnavailableFinal; delete deal.verifyRetryUntil;
      await saveDeal(c.env,deal); await unlockDelivery();
      return c.json({status:'VERIFY_UNAVAILABLE',verifyStatus:'verify_unavailable',detail:'Verify could not run, so nothing was released and the work was NOT marked failed. The work is saved. There is no automatic retry: deliver the work again once Verify is back and it will be checked fresh.',reason:gate.reason},503);
    }
    if(gate.outcome!=='pass'){
      deal.verifyStatus=gate.outcome; // 'failed' | 'needs_review' — neither ever releases
      if(gate.resultHash) deal.verifyResultHash=gate.resultHash;
      deal.verdict=await buildVerdict(deal,'fail',c.env.RECEIPT_SIGNING_KEY,c.env.RELAYER_PRIVATE_KEY);
      await saveDeal(c.env,deal); await unlockDelivery();
      return c.json({status:'DESK_VERIFY_FAILED',verifyStatus:deal.verifyStatus,errors:gate.errors,verdict:deal.verdict,note:'Work withheld — the previously saved deliverable (if any) was NOT replaced. Provider may deliver corrected work within window.'},422);
    }
    deal.verifyStatus='passed'; deal.verifyResultHash=gate.resultHash;
  }
  // D2: store the work BEFORE paying. If storage fails, nobody is
  // paid and the provider can retry; the buyer can never be left
  // with a paid deal and a 404 on collect.
  try{
    await c.env.DEALS_KV.put(`deskwork:${deal.dealId}`,JSON.stringify(body.deliverablePayload),{expirationTtl:90*86400});
  }catch{
    await unlockDelivery();
    return c.json({error:'WORK_STORAGE_FAILED',detail:'Deliverable could not be stored; no payment submitted. Retry delivery.'},503);
  }
  deal.deliverableHash=hash;
  deal.verdict=await buildVerdict(deal,'pass',c.env.RECEIPT_SIGNING_KEY,c.env.RELAYER_PRIVATE_KEY);
  // Pay: held release (settle lock was finalized at fund) or
  // instant verify-then-settle (settle lock as well, taken
  // before the permit — same D3 ordering as desk/fund).
  let txHash:string|undefined;
  if(deal.mode==='held'){
    // ROUND-4 FIX #1 (payment ambiguity): record the payment attempt
    // on the deal BEFORE submitting it — if this write fails, nothing
    // is submitted. Every ambiguous exit below leaves the attempt in
    // place; the pre-delivery vault check (top of this handler) then
    // refuses replacement work until the chain proves the release
    // was not sent. (The bug is also in public main's desk delivery:
    // a plain error return used to free the delivery lock
    // unconditionally, and a finalize failure after a confirmed
    // submit left the deal 'funded' with no trace of the payment —
    // once the lock expired the seller could replace the paid work.)
    deal.paymentAttempt={fn:'release',at:Math.floor(Date.now()/1000),onChainDealId:deal.onChainDealId}; deal.pinnedWorkHash=hash;
    try{ await saveDeal(c.env,deal); }catch{
      await unlockDelivery();
      return c.json({error:'DEAL_STORAGE_FAILED',detail:'The payment attempt could not be recorded; nothing was submitted. Retry delivery.'},503);
    }
    let result:RelayerResult|undefined; let submitError:any=null;
    try{ ({result}=await submitToRelayer(c.env,{fn:'release',params:{dealId:deal.onChainDealId,vault:storedVaultAddress(deal,c.env) as `0x${string}`}})); }
    catch(e){ submitError=e; }
    if(submitError || !result){
      // The submit call itself broke — a connection lost after
      // broadcast is indistinguishable from never sent, so the
      // outcome is UNKNOWN. Keep the delivery lock RESERVED (it
      // self-clears via the DO alarm), flag the attempt, and let
      // the vault check on the next delivery arbitrate. Never
      // unlock here: freeing the lock would let the seller
      // overwrite work that may already be paid.
      deal.paymentAmbiguousAt=Math.floor(Date.now()/1000);
      deal.paymentAmbiguousReason=String(submitError?.message??submitError??'SUBMIT_FAILED').slice(0,200);
      await saveDeal(c.env,deal).catch(()=>{});
      return c.json({error:'RELEASE_OUTCOME_UNKNOWN',detail:'The release submission outcome is unknown (the relayer call broke). The payment attempt is recorded; new work will be refused until the vault proves the release was not sent.'},503);
    }
    if(!result.ok){
      if(result.error==='CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' || result.txHash){
        // Submitted, confirmation unknown — or an error carrying a
        // txHash, which is equally ambiguous. Finalize the lock
        // with the hash and mark pending; reconcile resolves the
        // deal from chain state.
        if(result.txHash) deal.paymentAttemptTxHash=result.txHash;
        await settleLockCall(c.env,deal.dealId,'finalize',{txHash:result.txHash},'desk-deliver');
        deal.status='submitted_pending_confirmation'; deal.pendingSince=Math.floor(Date.now()/1000);
        deal.settlementTxHash=result.txHash; deal.releaseTxHash=result.txHash; deal.desk=true;
        await saveDeal(c.env,deal);
        return pendingConfirmation(c,deal,result.txHash);
      }
      // Definite not-sent: a clean relayer rejection with no txHash
      // (pre-broadcast rejection / simulated revert — nothing was
      // broadcast). Clear the attempt, free the lock, and let the
      // provider deliver again.
      delete deal.paymentAttempt; if(!pinnedBefore) delete deal.pinnedWorkHash;
      await saveDeal(c.env,deal).catch(()=>{});
      await settleLockCall(c.env,deal.dealId,'release',undefined,'desk-deliver');
      return c.json({error:'ON_CHAIN_REVERT',details:publicRelayerError(result.error)},500);
    }
    // Confirmed. Make the outcome durable BEFORE finalizing the
    // lock: if the finalize write fails, the record already carries
    // the attempt + txHash and is marked pending below, so the paid
    // work can never be replaced and reconcile can heal the record.
    txHash=result.txHash; deal.releaseTxHash=txHash; deal.settlementTxHash=txHash; deal.paymentAttemptTxHash=txHash;
    try{
      await settleLockCall(c.env,deal.dealId,'finalize',{txHash},'desk-deliver');
    }catch{
      deal.status='submitted_pending_confirmation'; deal.pendingSince=Math.floor(Date.now()/1000); deal.desk=true;
      await saveDeal(c.env,deal).catch(()=>{});
      return pendingConfirmation(c,deal,txHash);
    }
  } else {
    const raw=await c.env.DEALS_KV.get(`deskauth:${deal.dealId}`); if(!raw){ await unlockDelivery(); return c.json({error:'DESK_AUTH_EXPIRED'},409); }
    const auth=JSON.parse(raw);
    const reserve=await settleLockCall(c.env,deal.dealId,'reserve');
    if(!reserve.body||reserve.body.status!=='RESERVED'){
      await unlockDelivery();
      return c.json({error:reserve.body?.existing?.status==='COMPLETED'?'SETTLE_ALREADY_COMPLETED':'SETTLE_IN_PROGRESS'},409);
    }
    const volume=await reserveDailyVolume(c.env,deal.dealId,deal.amountRaw,deal.dealId);
    if(!volume.ok){ await unlockDelivery(); await settleLockCall(c.env,deal.dealId,'release'); return c.json({error:'DAILY_VOLUME_CAP_EXCEEDED'},400); }
    const permit=await submitPermit(c,deal,auth.permit);
    if(!permit.ok){ await unlockDelivery(); await settleLockCall(c.env,deal.dealId,'release'); await volumeCall(c.env,'volume-release',{id:deal.dealId}); return c.json({error:permit.error},422); }
    // ROUND-4 FIX #1 (payment ambiguity, instant path): the same
    // discipline as the held path — record the attempt BEFORE the
    // submit; ambiguous outcomes keep both locks and the attempt;
    // only a definite not-sent (clean rejection, no txHash) frees
    // them.
    deal.paymentAttempt={fn:'fundAndSettle',at:Math.floor(Date.now()/1000),onChainDealId:deal.onChainDealId}; deal.pinnedWorkHash=hash;
    try{ await saveDeal(c.env,deal); }catch{
      await unlockDelivery(); await settleLockCall(c.env,deal.dealId,'release'); await volumeCall(c.env,'volume-release',{id:deal.dealId});
      return c.json({error:'DEAL_STORAGE_FAILED',detail:'The payment attempt could not be recorded; nothing was submitted. Retry delivery.'},503);
    }
    let result:RelayerResult|undefined; let submitError:any=null;
    try{ ({result}=await submitAfterPermit(c.env,{fn:'fundAndSettle',params:{intent:auth.intent,signature:auth.signature,vault:storedVaultAddress(deal,c.env) as Address}},!!permit.txHash)); }
    catch(e){ submitError=e; }
    if(submitError || !result){
      deal.paymentAmbiguousAt=Math.floor(Date.now()/1000);
      deal.paymentAmbiguousReason=String(submitError?.message??submitError??'SUBMIT_FAILED').slice(0,200);
      await saveDeal(c.env,deal).catch(()=>{});
      return c.json({error:'SETTLE_OUTCOME_UNKNOWN',detail:'The settlement submission outcome is unknown (the relayer call broke). The payment attempt is recorded; new work will be refused until the vault proves the settlement was not sent.'},503);
    }
    if(!result.ok){
      if(result.error==='CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' || result.txHash){
        if(result.txHash) deal.paymentAttemptTxHash=result.txHash;
        await settleLockCall(c.env,deal.dealId,'finalize',{txHash:result.txHash,onChainDealId:deal.onChainDealId});
        await settleLockCall(c.env,deal.dealId,'finalize',{txHash:result.txHash},'desk-deliver');
        await volumeCall(c.env,'volume-finalize',{id:deal.dealId});
        deal.status='submitted_pending_confirmation'; deal.pendingSince=Math.floor(Date.now()/1000);
        deal.settlementTxHash=result.txHash; deal.permitTxHash=permit.txHash??null; deal.desk=true;
        await saveDeal(c.env,deal);
        await c.env.DEALS_KV.delete(`deskauth:${deal.dealId}`);
        return pendingConfirmation(c,deal,result.txHash);
      }
      delete deal.paymentAttempt; if(!pinnedBefore) delete deal.pinnedWorkHash;
      await saveDeal(c.env,deal).catch(()=>{});
      await unlockDelivery(); await settleLockCall(c.env,deal.dealId,'release'); await volumeCall(c.env,'volume-release',{id:deal.dealId});
      return c.json({error:'ON_CHAIN_REVERT',details:publicRelayerError(result.error)},500);
    }
    txHash=result.txHash; deal.settlementTxHash=txHash; deal.permitTxHash=permit.txHash??null; deal.paymentAttemptTxHash=txHash;
    try{
      await settleLockCall(c.env,deal.dealId,'finalize',{txHash:result.txHash,onChainDealId:deal.onChainDealId});
      await settleLockCall(c.env,deal.dealId,'finalize',{txHash:result.txHash},'desk-deliver');
      await volumeCall(c.env,'volume-finalize',{id:deal.dealId});
    }catch{
      // Confirmed on-chain but the lock bookkeeping failed: the
      // record already carries the attempt + txHash; mark pending
      // so reconcile heals it. The paid work cannot be replaced —
      // the deal no longer answers deliveries as desk_authorized.
      deal.status='submitted_pending_confirmation'; deal.pendingSince=Math.floor(Date.now()/1000); deal.desk=true;
      await saveDeal(c.env,deal).catch(()=>{});
      await c.env.DEALS_KV.delete(`deskauth:${deal.dealId}`);
      return pendingConfirmation(c,deal,txHash);
    }
    await c.env.DEALS_KV.delete(`deskauth:${deal.dealId}`);
  }
  deal.status='released'; deal.validatedAt=Math.floor(Date.now()/1000); deal.desk=true;
  await saveDeal(c.env,deal);
  const revenue=await recordRevenue(c.env,{dealId:deal.dealId,amountRaw:deal.amountRaw,mode:deal.mode,taskType:deal.taskType,payer:deal.payer,payee:deal.payee,referrer:deal.referrer??null,chainId:chainIdForRevenue(c.env),txHash});
  return c.json({status:'DESK_RELEASED',dealId:deal.dealId,onChainDealId:deal.onChainDealId,txHash,verdict:deal.verdict,fee:{feeRaw:revenue.feeRaw,bpsCharged:revenue.bpsCharged},next:'Buyer retrieves work via POST /deals/:id/desk/work'});
});
app.post('/deals/:id/desk/work', async(c)=>{
  const gate=await deskGate(c); if(gate) return gate;
  const deal=await loadDeal(c.env,c.req.param('id')); if(!deal) return c.json({error:'UNKNOWN_DEAL'},404);
  if(deal.status!=='released') return c.json({error:'WORK_NOT_RELEASED',currentStatus:deal.status},409);
  const body=await c.req.json().catch(()=>({}));
  if(!(await verifyPartyMessage(deal.payer,deskWorkMessage(deal.dealId),body.buyerSignature)))
    return c.json({error:'BUYER_SIGNATURE_INVALID',detail:`personal_sign "${deskWorkMessage(deal.dealId)}" as buyer`},401);
  const raw=await c.env.DEALS_KV.get(`deskwork:${deal.dealId}`);
  if(!raw) return c.json({error:'WORK_NOT_STORED',detail:'Non-desk deal or work expired; deliverableHash on deal record.'},404);
  return c.json({status:'OK',dealId:deal.dealId,deliverablePayload:JSON.parse(raw),deliverableHash:deal.deliverableHash,verdict:deal.verdict??null});
});
app.get('/deals/:id/verdict', async(c)=>{
  const deal=await loadDeal(c.env,c.req.param('id')); if(!deal) return c.json({error:'UNKNOWN_DEAL'},404);
  if(!deal.verdict) return c.json({error:'VERDICT_NOT_AVAILABLE',currentStatus:deal.status},409);
  return c.json(deal.verdict);
});

// ---------------------------------------------------------------------------
// REMOVED IN ROUND 4 — automatic Verify retries are cut from v1
// (Cole's decision, 2026-12-31). Rounds 1–3 ran a background sweep
// (retryVerifyGatedDeals) that re-ran the gate on deals parked in
// verify_unavailable and paid on recovery; nearly every reviewer
// probe after round 1 found its bugs in that sweep (work swapped
// during a retry, stale reads killing reminders, idle KV-list burn,
// consent skipped on the retry path). v1 has NO automatic retry:
// when Verify cannot run at delivery, the work is saved, the deal
// records verify_unavailable, nothing is released, and the SELLER
// DELIVERS AGAIN once Verify is back — the fresh delivery re-runs
// the gate in the live delivery path, under the delivery lock,
// with consent re-checked. Retries are a v2 note in the spec.
//
// This inert export remains ONLY because the reviewer's unedited
// probe files (test/verify-required-probes*.ts) import the name;
// their retry calls are now no-ops, and the probes whose premise
// was the retry loop itself are flagged as such in the round-4
// report. Nothing in the worker calls this function: no cron, no
// scheduled job, no route. It moves no money and reads no state.
// Delete it together with the probes' retry calls when the probes
// are next revised.
// ---------------------------------------------------------------------------
export async function retryVerifyGatedDeals(_env: Bindings): Promise<void> {
  // Intentionally empty — automatic retries were removed in round 4.
  return;
}

export default app;
