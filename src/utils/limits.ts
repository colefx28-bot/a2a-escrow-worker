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
// same records GET /revenue aggregates. Refunds and dispute-resolutions
// that refunded the buyer are excluded (that money went back; it is not
// settled volume — mirrors the countVolume rule in revenue.ts).
// Milestone/split partial records carry their slice amount, so summing
// records yields true settled volume. Enforcement happens at CREATION:
// a new deal is rejected when settledLast24h + its amount would exceed
// the cap. No reservation is written for a created-but-unsettled deal.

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
    total += BigInt(r.amountRaw);
  }
  return total;
}
