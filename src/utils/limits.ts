// Safety caps — worker-var configurable limits enforced at deal creation
// (POST /deals). Both caps are ALWAYS on: there is no disable value, and an
// unset / unparsable / non-positive var falls back to the conservative
// default rather than turning the cap off (a typo in the dashboard must
// never silently uncap the worker).
//
//   MAX_DEAL_USDC          per-deal maximum amount        (default 100 USDC)
//   DAILY_VOLUME_CAP_USDC  rolling 24h settled-volume cap (default 500 USDC)
//
//   MIN_DEAL_USDC          smallest deal accepted         (default 0.50 USDC)
//
// Vars are USDC decimal strings ('100', '250.5') as set in wrangler.jsonc
// `vars` or the Cloudflare dashboard. The daily cap is counted in one
// Durable Object (IdempotencyDO 'daily-volume:v1'): volume is reserved
// atomically at settle/fund, so parallel requests cannot pass together.
// Deal creation only reads that figure, as an early warning. Nothing
// here scans KV, so cost does not grow with the number of deals. A
// refund does not restore headroom until its entry ages out (24h).

import { usdcToAtomic } from './fees';

export const DEFAULT_MAX_DEAL_USDC = '100';
export const DEFAULT_DAILY_VOLUME_CAP_USDC = '500';
/** The held fee floor is 0.01 USDC: at 0.50 that is 2%, the normal rate. */
export const DEFAULT_MIN_DEAL_USDC = '0.50';

export interface SafetyCaps {
  /** Per-deal maximum, atomic USDC. */
  maxDealAtomic: bigint;
  /** Rolling 24h settled-volume cap, atomic USDC. */
  dailyVolumeCapAtomic: bigint;
  /** Smallest deal accepted, atomic USDC. */
  minDealAtomic: bigint;
}

type CapsEnv = {
  MIN_DEAL_USDC?: string;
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
    dailyVolumeCapAtomic: parseCapAtomic(env.DAILY_VOLUME_CAP_USDC, DEFAULT_DAILY_VOLUME_CAP_USDC),
    minDealAtomic: parseCapAtomic(env.MIN_DEAL_USDC, DEFAULT_MIN_DEAL_USDC)
  };
}

/** Volume committed over the trailing 24h (reserved + settled + funded),
 *  read from the daily-volume Durable Object that enforces the cap.
 *  null when it cannot be read: callers must not report that as zero. */
export async function getCommittedVolume(env: { IDEMPOTENCY_DO?: DurableObjectNamespace }): Promise<bigint | null> {
  if (!env.IDEMPOTENCY_DO) return null;
  try {
    const stub = env.IDEMPOTENCY_DO.get(env.IDEMPOTENCY_DO.idFromName('daily-volume:v1'));
    const res = await stub.fetch('https://idempotency.internal/volume-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    const body = (await res.json()) as { committedRaw?: string };
    return /^\d+$/.test(String(body?.committedRaw ?? '')) ? BigInt(body.committedRaw as string) : null;
  } catch {
    return null;
  }
}
