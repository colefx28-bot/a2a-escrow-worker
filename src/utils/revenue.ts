// Revenue recording + buyer volume / premium lookups (KV only, no DB).
//
// Revenue records are written AFTER the relayer confirms success — never on
// failure or while a settlement is pending confirmation. Every record is
// keyed `revenue:<dealId>`; partial releases disambiguate with a suffix
// (`revenue:<dealId>:milestone:<index>`, `revenue:<dealId>:split`) because
// one deal can settle in several slices and a bare `revenue:<dealId>` key
// would overwrite. GET /revenue/:dealId aggregates all keys sharing the
// `revenue:<dealId>` prefix.
//
// Buyer lifetime volume (`volume:<buyer>`) is cumulative GROSS settled
// volumeRaw, updated when a revenue record is written — but only for
// payouts to a provider (instant / held / milestone / split / dispute
// resolved to release). Refunds and dispute-resolved refunds add nothing:
// the money went back to the buyer, it is not settled volume.
// (see fees.ts G2; flag if the contract side counts it differently.)
//
// Premium flags live at `premium:<buyer>` ('1' / '0').

import { atomicToUsdc, quoteDisputeFee, quoteFee, quoteZeroFee } from './fees';

export type RevenueMode = 'instant' | 'held' | 'milestone' | 'split' | 'dispute' | 'refund';

export interface RevenueRecord {
  dealId: string;
  amountRaw: string;
  feeRaw: string;
  feeSinkShare: string;
  referrerShare: string;
  referrer: string | null;
  mode: RevenueMode;
  taskType: string;
  payer: string;
  payee: string;
  settledAt: number; // unix seconds
  chainId: number;
  bpsCharged: number;
  txHash?: string;
  milestoneIndex?: number;
  resolution?: 'release' | 'refund'; // dispute records only
}

export interface RecordRevenueInput {
  dealId: string;
  amountRaw: string;
  mode: RevenueMode;
  taskType?: string;
  payer: string;
  payee: string;
  referrer?: string | null;
  chainId?: number;
  txHash?: string;
  milestoneIndex?: number;
  resolution?: 'release' | 'refund';
  /** Override the KV key suffix (e.g. ':milestone:0'). Defaults per mode. */
  keySuffix?: string;
  /**
   * Deal total (atomic) for tier selection. The fee amount is always
   * computed on amountRaw, but the TIER comes from the deal total
   * (2026-11-10, mirrors the v2 contract): pass the deal's amountRaw
   * for milestone / dispute-release records, where amountRaw is only
   * the slice / remainder. Omit for whole-deal records (tier = amount).
   */
  dealTotalRaw?: string;
  /** Set false to skip the buyer-volume update (refunds). Default: mode != 'refund'. */
  countVolume?: boolean;
  settledAt?: number;
}

type KVEnv = { DEALS_KV: KVNamespace; VAULT_ADDRESS?: string };

// M4 fix (2026-12-25): revenue must be recorded with the fee the
// CONFIGURED vault actually charges. The v1 vault implements only the
// base schedule, so on a v1 configuration the v2-only volume/premium/
// referrer inputs are suppressed inside quoteFee (see fees.ts). Keep
// this address in sync with V1_VAULT_ADDRESS in src/x402.ts.
const V1_VAULT_ADDRESSES = [
  '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f', // Sepolia
  '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d' // Base mainnet
];

const SEPOLIA_VAULT_ADDRESSES = [
  '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f', // v1 Sepolia
  '0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb' // v2 Sepolia
];

/** Chain id for a record when the caller omits it: follows the
 *  configured vault. The old hardcoded 84532 default mislabeled
 *  mainnet cron/DO refund records as Sepolia (security review
 *  2026-12-27). Unknown/absent vault stays Sepolia (fail-safe label,
 *  matching the read-client default in utils/rpc.ts). */
function chainIdOf(env: KVEnv): number {
  const v = (env.VAULT_ADDRESS ?? '').toLowerCase();
  if (!v) return 84532;
  return SEPOLIA_VAULT_ADDRESSES.some((a) => a.toLowerCase() === v) ? 84532 : 8453;
}

function vaultVersionOf(env: KVEnv): 'v1' | 'v2' {
  const v = (env.VAULT_ADDRESS ?? '').toLowerCase();
  return V1_VAULT_ADDRESSES.some((a) => a.toLowerCase() === v) ? 'v1' : 'v2';
}

function revenueKey(input: RecordRevenueInput): string {
  if (input.keySuffix !== undefined) return `revenue:${input.dealId}${input.keySuffix}`;
  if (input.mode === 'milestone' && input.milestoneIndex !== undefined) {
    return `revenue:${input.dealId}:milestone:${input.milestoneIndex}`;
  }
  if (input.mode === 'split') return `revenue:${input.dealId}:split`;
  return `revenue:${input.dealId}`;
}

export async function getBuyerVolume(env: KVEnv, buyer: string): Promise<bigint> {
  const raw = await env.DEALS_KV.get(`volume:${buyer.toLowerCase()}`);
  if (!raw || !/^\d+$/.test(raw)) return 0n;
  return BigInt(raw);
}

export async function isPremiumBuyer(env: KVEnv, buyer: string): Promise<boolean> {
  const raw = await env.DEALS_KV.get(`premium:${buyer.toLowerCase()}`);
  return raw === '1' || raw === 'true';
}

async function addBuyerVolume(env: KVEnv, buyer: string, amountRaw: string): Promise<bigint> {
  const current = await getBuyerVolume(env, buyer);
  const next = current + BigInt(amountRaw);
  await env.DEALS_KV.put(`volume:${buyer.toLowerCase()}`, next.toString());
  return next;
}

/**
 * Write a revenue record after a confirmed settlement. Idempotent on the
 * KV key: a second call for the same key returns the existing record
 * WITHOUT double-counting buyer volume. Returns the record written (or
 * the existing one).
 */
export async function recordRevenue(env: KVEnv, input: RecordRevenueInput): Promise<RevenueRecord> {
  const key = revenueKey(input);
  const existing = await env.DEALS_KV.get(key);
  if (existing) return JSON.parse(existing) as RevenueRecord;

  const held = input.mode === 'held' || input.mode === 'milestone' || input.mode === 'split';
  let quote;
  if (input.mode === 'refund') {
    quote = quoteZeroFee(input.amountRaw);
  } else if (input.mode === 'dispute') {
    // RECONCILED 2026-11-06 with the v2 contract's resolveDispute:
    // release -> normal held fee (volume/premium-adjusted) + 100 bps dispute
    // fee; refund -> dispute fee only. The dispute fee is NEVER shared with
    // a referrer. input.amountRaw here is the amount STILL HELD (remainder).
    const dFee = quoteDisputeFee(input.amountRaw);
    if (input.resolution === 'release') {
      const buyerVolume = await getBuyerVolume(env, input.payer);
      const premium = await isPremiumBuyer(env, input.payer);
      // Tier on the deal total (dealTotalRaw), fee amount on the remainder.
      const normal = quoteFee(input.amountRaw, true, buyerVolume, premium, false, input.dealTotalRaw, vaultVersionOf(env));
      const totalFee = BigInt(normal.fee) + BigInt(dFee.fee);
      quote = {
        fee: totalFee.toString(),
        net: (BigInt(input.amountRaw) - totalFee).toString(),
        referrerShare: '0',
        feeSinkShare: totalFee.toString(),
        bpsCharged: normal.bpsCharged
      };
    } else {
      quote = { ...dFee, referrerShare: '0', feeSinkShare: dFee.fee };
    }
  } else {
    const buyerVolume = await getBuyerVolume(env, input.payer);
    const premium = await isPremiumBuyer(env, input.payer);
    // Tier on the deal total when given (milestone slices), else on the amount.
    quote = quoteFee(input.amountRaw, held, buyerVolume, premium, !!input.referrer, input.dealTotalRaw, vaultVersionOf(env));
  }

  const record: RevenueRecord = {
    dealId: input.dealId,
    amountRaw: input.amountRaw,
    feeRaw: quote.fee,
    feeSinkShare: quote.feeSinkShare,
    referrerShare: quote.referrerShare,
    referrer: input.referrer ? input.referrer.toLowerCase() : null,
    mode: input.mode,
    taskType: input.taskType ?? 'any',
    payer: input.payer.toLowerCase(),
    payee: input.payee.toLowerCase(),
    settledAt: input.settledAt ?? Math.floor(Date.now() / 1000),
    chainId: input.chainId ?? chainIdOf(env),
    bpsCharged: quote.bpsCharged,
    ...(input.txHash ? { txHash: input.txHash } : {}),
    ...(input.milestoneIndex !== undefined ? { milestoneIndex: input.milestoneIndex } : {}),
    ...(input.resolution ? { resolution: input.resolution } : {})
  };

  await env.DEALS_KV.put(key, JSON.stringify(record));
  try{_revCache.delete(env.DEALS_KV as any);}catch{}

  // Buyer lifetime volume: only provider payouts count (see header).
  const countVolume =
    input.countVolume ?? (input.mode !== 'refund' && !(input.mode === 'dispute' && input.resolution === 'refund'));
  if (countVolume) {
    await addBuyerVolume(env, input.payer, input.amountRaw);
    const dk=`buyerday:${input.payer.toLowerCase()}:${Math.floor(record.settledAt/86400)}`;
    const cur=await env.DEALS_KV.get(dk); await env.DEALS_KV.put(dk,((cur&&/^\d+$/.test(cur)?BigInt(cur):0n)+BigInt(input.amountRaw)).toString(),{expirationTtl:172800});
  }
  return record;
}

/** Normal refund: full principal back, zero fee — still recorded, so the
 *  refund is auditable and GET /revenue/:dealId shows feeRaw '0'. */
export async function recordZeroFeeRefund(
  env: KVEnv,
  input: Omit<RecordRevenueInput, 'mode'>
): Promise<RevenueRecord> {
  return recordRevenue(env, { ...input, mode: 'refund', countVolume: false });
}

/** List all revenue records (paginated KV list, prefix `revenue:`). */
const _revCache=new WeakMap<object,{at:number,records:RevenueRecord[]}>();
export async function listRevenueRecords(env: KVEnv): Promise<RevenueRecord[]> {
  const _c=_revCache.get(env.DEALS_KV as any); if(_c && Date.now()-_c.at<60000) return _c.records;
  const out: RevenueRecord[] = [];
  let cursor: string | undefined;
  do {
    const page: Awaited<ReturnType<KVNamespace['list']>> = await env.DEALS_KV.list({
      prefix: 'revenue:',
      cursor,
      limit: 1000
    });
    cursor = page.list_complete ? undefined : page.cursor;
    for (const k of page.keys) {
      const raw = await env.DEALS_KV.get(k.name);
      if (!raw) continue;
      try {
        const rec = JSON.parse(raw) as RevenueRecord;
        // Shape-check before it reaches BigInt() sums in the caps /
        // revenue paths: one malformed record must not 500 every
        // cap check and dashboard read (security review 2026-12-27).
        if (
          typeof rec?.settledAt !== 'number' ||
          !/^\d+$/.test(String(rec?.amountRaw ?? '')) ||
          !/^\d+$/.test(String(rec?.feeRaw ?? '')) ||
          !/^\d+$/.test(String(rec?.feeSinkShare ?? '')) ||
          !/^\d+$/.test(String(rec?.referrerShare ?? ''))
        ) {
          continue;
        }
        out.push(rec);
      } catch {
        // Skip a corrupt record rather than failing the whole dashboard.
      }
    }
  } while (cursor);
  _revCache.set(env.DEALS_KV as any,{at:Date.now(),records:out});
  return out;
}

/** All revenue records for one deal (base key + any :milestone:/:split suffix). */
export async function getRevenueForDeal(env: KVEnv, dealId: string): Promise<RevenueRecord[]> {
  const records = await listRevenueRecords(env);
  return records
    .filter((r) => r.dealId === dealId)
    .sort((a, b) => a.settledAt - b.settledAt);
}

export interface RevenueBucket {
  deals: number;
  volumeRaw: string;
  volumeUsdc: string;
  feesRaw: string;
  feesUsdc: string;
}

export function bucketize(records: RevenueRecord[]): RevenueBucket {
  let volume = 0n;
  let fees = 0n;
  for (const r of records) {
    volume += BigInt(r.amountRaw);
    fees += BigInt(r.feeRaw);
  }
  return {
    deals: records.length,
    volumeRaw: volume.toString(),
    volumeUsdc: atomicToUsdc(volume),
    feesRaw: fees.toString(),
    feesUsdc: atomicToUsdc(fees)
  };
}

export function groupBy(records: RevenueRecord[], keyFn: (r: RevenueRecord) => string): Record<string, RevenueBucket> {
  const groups = new Map<string, RevenueRecord[]>();
  for (const r of records) {
    const k = keyFn(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  const out: Record<string, RevenueBucket> = {};
  for (const [k, rs] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    out[k] = bucketize(rs);
  }
  return out;
}
