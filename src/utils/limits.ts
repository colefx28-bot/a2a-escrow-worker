// Safety caps — worker-var configurable limits enforced at deal creation
// (POST /deals). Both caps are ALWAYS on: there is no disable value, and an
// unset / unparsable / non-positive var falls back to the conservative
// default rather than turning the cap off (a typo in the dashboard must
// never silently uncap the worker).
//
//   MAX_DEAL_USDC          per-deal maximum amount        (default 100 USDC)
//   DAILY_VOLUME_CAP_USDC  rolling 24h settled-volume cap (default 500 USDC)
//
// Vars are USDC decimal strings ('100', '250.5') as set in wrangler.jsonc
// `vars` or the Cloudflare dashboard. The daily cap counts GROSS settled
// volume from revenue records with settledAt in the trailing 24h — the
// same records GET /revenue aggregates — PLUS in-flight commitments
// (deals created in the window that have not settled or refunded yet;
// see getCommittedVolumeLast24h, added 2026-12-25 after the settled-only
// count proved bypassable by create-then-flood). Refunds and
// dispute-resolutions that refunded the buyer are excluded from the
// settled part (that money went back; it is not settled volume —
// mirrors the countVolume rule in revenue.ts). Milestone/split partial
// records carry their slice amount, so summing records yields true
// settled volume. Enforcement happens at CREATION and is RE-CHECKED at
// settle: a deal is rejected when committedLast24h + its amount would
// exceed the cap.

import { usdcToAtomic } from './fees';
import { listRevenueRecords } from './revenue';

export const DEFAULT_MAX_DEAL_USDC = '100';
export const DEFAULT_DAILY_VOLUME_CAP_USDC = '500';

export interface SafetyCaps {
  /** Per-deal maximum, atomic USDC. */
  maxDealAtomic: bigint;
  /** Rolling 24h settled-volume cap, atomic USDC. */
  dailyVolumeCapAtomic: bigint;
}

type CapsEnv = {
  DEALS_KV: KVNamespace;
  MAX_DEAL_USDC?: string;
  DAILY_VOLUME_CAP_USDC?: string;
};

function parseCapAtomic(raw: string | number | undefined, fallbackUsdc: string): bigint {
  const fallback = usdcToAtomic(fallbackUsdc);
  if (raw === undefined || raw === null || raw === '') return fallback;
  try {
    const v = usdcToAtomic(raw as any);
    return v > 0n ? v : fallback;
  } catch {
    return fallback;
  }
}

/** Resolve the effective caps from env vars (defaults when unset/invalid). */
export function getSafetyCaps(env: CapsEnv): SafetyCaps {
  return {
    maxDealAtomic: parseCapAtomic(env.MAX_DEAL_USDC, DEFAULT_MAX_DEAL_USDC),
    dailyVolumeCapAtomic: parseCapAtomic(env.DAILY_VOLUME_CAP_USDC, DEFAULT_DAILY_VOLUME_CAP_USDC)
  };
}

/** Gross settled volume (atomic USDC) over the trailing 24h, refunds excluded. */
export async function getSettledVolumeLast24h(env: CapsEnv, nowSeconds: number): Promise<bigint> {
  const cutoff = nowSeconds - 86400;
  const records = await listRevenueRecords(env);
  let total = 0n;
  for (const r of records) {
    if (r.settledAt < cutoff) continue;
    if (r.mode === 'refund') continue;
    if (r.mode === 'dispute' && r.resolution === 'refund') continue;
    // A malformed record must not throw here: this runs on the cap
    // path of every deal creation/settle, so one corrupt KV value
    // would 500 the whole worker (security review 2026-12-27).
    if (!/^\d+$/.test(String(r.amountRaw ?? ''))) continue;
    total += BigInt(r.amountRaw);
  }
  return total;
}

const IN_FLIGHT_STATUSES = new Set(['created', 'submitted_pending_confirmation', 'funded']);

/**
 * Committed volume (audit fix 2026-12-25): settled volume PLUS the
 * amounts of deals created in the trailing 24h that are still in
 * flight (created / submitted_pending_confirmation / funded). The
 * settled-only count was bypassable: an attacker could create any
 * number of max-size deals while settled volume was 0 (creation
 * checked settled only) and then settle them all — 100 x 100 USDC
 * created deals = 10,000 USDC settled against a 500 USDC daily cap.
 * Counting in-flight commitments at creation AND re-checking at
 * settle closes the create-then-flood route. Over-counting is
 * possible in a narrow race (a deal whose revenue record landed while
 * its KV status still reads in-flight); that fails CLOSED (a deal
 * near the cap is rejected), never open. `excludeDealId` removes one
 * deal from the in-flight sum (the settle recheck passes the deal
 * being settled, whose amount the caller adds explicitly).
 */
export async function getCommittedVolumeLast24h(
  env: CapsEnv,
  nowSeconds: number,
  excludeDealId?: string,
  // Security review 2026-12-27: unfunded 'created' deals no longer
  // count toward the cap by default at the call sites that pass
  // includeCreated=false — deal creation is unauthenticated, so
  // counting created deals let anyone exhaust the $500/day cap for
  // everyone with 5 fake $100 creations (no signature, no funds).
  // The cap is now enforced atomically at settle time by the
  // daily-volume DO reservation (IdempotencyDO volume-*); this KV
  // figure is the floor fed into that reservation, so it counts
  // settled revenue + FUNDED in-flight deals only.
  includeCreated = true
): Promise<bigint> {
  let total = await getSettledVolumeLast24h(env, nowSeconds);
  const cutoff = nowSeconds - 86400;
  let cursor: string | undefined;
  do {
    const listResult = await env.DEALS_KV.list({ prefix: 'deal:0x', cursor, limit: 1000 });
    cursor = listResult.list_complete ? undefined : listResult.cursor;
    for (const key of listResult.keys) {
      if (excludeDealId && key.name === `deal:${excludeDealId}`) continue;
      const raw = await env.DEALS_KV.get(key.name);
      if (!raw) continue;
      let deal: any;
      try {
        deal = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!IN_FLIGHT_STATUSES.has(deal.status)) continue;
      if (!includeCreated && deal.status === 'created') continue;
      if (typeof deal.createdAt !== 'number' || deal.createdAt < cutoff) continue;
      try {
        total += BigInt(deal.amountRaw);
      } catch {
        continue;
      }
    }
  } while (cursor);
  return total;
}
