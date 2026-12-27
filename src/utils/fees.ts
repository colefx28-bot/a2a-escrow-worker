// Shared fee module — Paylane monetization (worker 7.1.0-monetized).
//
// SINGLE SOURCE OF TRUTH for every fee quoted or recorded by the worker.
// Every settlement path, quote endpoint, deal-creation response and revenue
// record goes through quoteFee() / quoteDisputeFee() here — never inline
// bps math anywhere else. The contract side (UniversalEscrowVault, separate
// work) must match these numbers exactly; if it lands different numbers the
// parent reconciles — this file is the worker's side of that contract.
//
// FEE TABLE (implemented here; live on Base mainnet since 2026-12-27,
// Sepolia testnet also supported; NOT audited):
//   Schedule decided 2026-12-23 (Cole), replacing the old 250/100 instant
//   and 300/150 held tables:
//   Instant deals (default < 25 USDC): 150 bps flat (no size tier).
//   Held deals (default >= 25 USDC; ANY amount when the caller passes
//     mode:"held" at creation):       200 bps < 100 USDC, 150 bps >= 100 USDC
//     (the tier is picked from the DEAL TOTAL, never from a milestone
//      slice: see G7.)
//   Minimum fee (updated 2026-12-24): 0.001 USDC (1,000 atomic) on the
//     instant path, 0.01 USDC (10,000 atomic) on the held path, applied
//     after the volume discount; capped at the settled amount itself, so
//     a sub-minimum settlement pays its full amount as the fee and never
//     more. Premium agents still pay 0 — the minimum never applies to
//     them. The dispute fee has NO minimum (matches the contract, which
//     computes it separately).
//   Volume discounts (buyer lifetime settled volume, gross, before fees):
//     >= 10,000 USDC lifetime  -> -50 bps
//     >= 100,000 USDC lifetime -> -100 bps
//     Floor: 25 bps (discounts never take the rate below 25 bps).
//   Premium agents: 0 fee (bpsCharged 0). The flat monthly premium fee is
//     collected OFF-CHAIN (Stripe/billing) — there is no on-chain
//     subscription payment and this module knows nothing about billing.
//   Referrer: 20% of the fee (referrerShare), 80% to the fee sink.
//     No referrer -> feeSinkShare is 100% of the fee.
//   Dispute fee: flat 100 bps of the deal amount, charged ONLY on dispute
//     resolution (mode 'dispute'). Normal refunds are free (fee 0).
//   Fees are taken ONLY at settlement. Funding a held deal takes no fee.
//   Refunds return full principal.
//
// GUESSES / ASSUMPTIONS (flagged for parent reconciliation — the task spec
// did not pin these down; the contract agent may have chosen differently):
//   G1. Volume discounts apply to BOTH instant and held base rates.
//   G2. Volume thresholds are on lifetime GROSS settled volume (before fees),
//       measured BEFORE the current deal (the current deal does not discount
//       itself); volume is tracked in KV (`volume:<buyer>`) and updated when
//       a revenue record is written.
//   G3. The discount is applied after the held/instant base rate is picked,
//       then clamped to the 25 bps floor.
//   G4. Premium waives SETTLEMENT fees only. It does NOT waive the dispute
//       fee (quoteDisputeFee ignores premium) — a disputed premium deal
//       still pays 100 bps on dispute resolution.
//   G5. The dispute fee is NOT volume-discounted and is NEVER shared with a
//       referrer (contract: resolveDispute emits FeeSplit with referrerShare
//       0). RECONCILED 2026-11-06. On a release resolution the dispute fee
//       stacks on top of the normal held fee (see revenue.ts recordRevenue).
//   G6. Rounding is floor division throughout: fee = amount*bps/10000,
//       referrerShare = fee*2000/10000 (dust stays with the fee sink).
//   G7. FEE TIER IS ON THE DEAL TOTAL (decided 2026-11-10, mirrors the
//       v2 contract). The held tier (low vs high bps) is picked from the
//       deal total, never from a milestone slice or a dispute remainder:
//       a sub-100-USDC slice of a >= 100 USDC deal pays the high tier.
//       (Instant has no tier since 2026-12-23 — flat 150 bps.) The
//       fee AMOUNT is still computed on the amount actually settled (the
//       slice / the remainder). quoteFee() takes an optional 6th arg
//       `tierAmount` for this; recordRevenue() takes `dealTotalRaw`.
//       Split fees are charged ONCE on the deal total (tier and amount
//       are the same there). The old per-slice rule is gone — any test or
//       quote still assuming it is stale, not a regression.
//   G8. Self-referral is normalized away at deal creation (POST /deals):
//       buyer or provider as referrer, or the zero address, counts as no
//       referrer, so the deal, the signed intent, and the revenue record
//       all agree. Any other valid address may be a referrer. One
//       referrer only — no referral chains, no multi-level splits.

export const BPS_DENOM = 10_000n;

// Held tier threshold: 100 USDC, atomic units (6 decimals). Instant has
// no tier (flat rate since 2026-12-23). TIER_THRESHOLD_ATOMIC is kept as
// a backwards-compatible alias of the held threshold.
export const HELD_TIER_THRESHOLD_ATOMIC = 100_000_000n;
export const TIER_THRESHOLD_ATOMIC = HELD_TIER_THRESHOLD_ATOMIC;

// Base schedules (decided 2026-12-23).
export const INSTANT_BPS = 150;
export const HELD_BPS_LOW = 200;
export const HELD_BPS_HIGH = 150;

// Minimum fee (updated 2026-12-24): 0.001 USDC on the instant path,
// 0.01 USDC on the held path — capped at the settled amount either way.
// Never applies to premium (0-fee) quotes or the dispute fee.
export const MIN_FEE_INSTANT_ATOMIC = 1_000n;
export const MIN_FEE_HELD_ATOMIC = 10_000n;
// Backwards-compatible alias: the held minimum (the larger of the two),
// matching the contracts' MIN_FEE alias.
export const MIN_FEE_ATOMIC = MIN_FEE_HELD_ATOMIC;

// Volume tiers (lifetime gross settled volume, atomic units).
export const VOLUME_TIER_10K_ATOMIC = 10_000_000_000n; // 10,000 USDC
export const VOLUME_TIER_100K_ATOMIC = 100_000_000_000n; // 100,000 USDC
export const VOLUME_DISCOUNT_10K_BPS = 50;
export const VOLUME_DISCOUNT_100K_BPS = 100;
export const FEE_FLOOR_BPS = 25;

// Referrer takes 20% of the fee; the fee sink keeps the rest.
export const REFERRER_SHARE_BPS = 2_000; // 2000/10000 = 20%

// Flat dispute fee, charged only when a dispute is resolved.
export const DISPUTE_FEE_BPS = 100;

export interface FeeQuote {
  /** Fee in atomic USDC units, decimal string. */
  fee: string;
  /** Amount the provider receives, atomic units, decimal string. */
  net: string;
  /** Referrer's cut of the fee, atomic units, decimal string ('0' if none). */
  referrerShare: string;
  /** Fee sink's cut of the fee, atomic units, decimal string. */
  feeSinkShare: string;
  /** Effective basis points actually charged (0 for premium). */
  bpsCharged: number;
}

function toBigInt(v: string | bigint | number | undefined, fallback = 0n): bigint {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (/^\d+$/.test(v)) return BigInt(v);
  throw new Error(`INVALID_ATOMIC_AMOUNT: ${String(v)}`);
}

/** Base rate before volume discount / premium, from the held flag + size. */
export function baseBpsFor(amount: string | bigint, held: boolean): number {
  const gross = toBigInt(amount as any);
  if (held) return gross < HELD_TIER_THRESHOLD_ATOMIC ? HELD_BPS_LOW : HELD_BPS_HIGH;
  return INSTANT_BPS;
}

/** Volume discount in bps for a lifetime gross settled volume (atomic). */
export function volumeDiscountBps(buyerVolume: string | bigint | undefined): number {
  const vol = toBigInt(buyerVolume as any);
  if (vol >= VOLUME_TIER_100K_ATOMIC) return VOLUME_DISCOUNT_100K_BPS;
  if (vol >= VOLUME_TIER_10K_ATOMIC) return VOLUME_DISCOUNT_10K_BPS;
  return 0;
}

function splitFee(fee: bigint, hasReferrer: boolean): { referrerShare: bigint; feeSinkShare: bigint } {
  if (!hasReferrer || fee === 0n) return { referrerShare: 0n, feeSinkShare: fee };
  const referrerShare = (fee * BigInt(REFERRER_SHARE_BPS)) / BigInt(BPS_DENOM);
  return { referrerShare, feeSinkShare: fee - referrerShare };
}

/**
 * The one fee function. amount/buyerVolume are atomic USDC (decimal
 * strings or bigints). held selects the 200/150 schedule (tier at
 * 100 USDC); instant is a flat 150. isPremium zeroes the fee.
 * hasReferrer splits the fee 80/20.
 *
 * Minimum fee: after the bps computation, a non-premium fee below the
 * path minimum (MIN_FEE_INSTANT_ATOMIC instant / MIN_FEE_HELD_ATOMIC
 * held) is raised to that minimum, capped at `amount` itself (mirrors
 * the contracts' computeFee / _feeFor exactly). bpsCharged still
 * reports the bps rate; the minimum is an amount floor, not a rate
 * change.
 *
 * Tier rule (2026-11-10): the tier is picked from `tierAmount` when
 * given, otherwise from `amount`. Pass the DEAL TOTAL as `tierAmount`
 * when quoting a milestone slice or a dispute remainder of a larger
 * deal — the fee is computed on `amount`, the rate comes from the total.
 *
 * VAULT VERSION (M4 fix, 2026-12-25): volume discounts, premium and
 * the referrer split exist ONLY in the v2 vault
 * (UniversalEscrowVault). The v1 vault (EscrowVault) implements the
 * base schedule alone — its computeFee has no volume, premium or
 * referrer inputs. Callers MUST pass vaultVersion 'v1' whenever the
 * configured VAULT_ADDRESS is the v1 vault; the v2-only inputs are
 * then ignored entirely, so a quote or revenue record can never
 * diverge from what the v1 contract will actually charge. Default
 * stays 'v2' for direct/unit use of the full schedule.
 */
export function quoteFee(
  amount: string | bigint,
  held: boolean,
  buyerVolume?: string | bigint,
  isPremium?: boolean,
  hasReferrer?: boolean,
  tierAmount?: string | bigint,
  vaultVersion: 'v1' | 'v2' = 'v2'
): FeeQuote {
  const gross = toBigInt(amount as any);
  if (gross <= 0n) throw new Error('INVALID_AMOUNT_MUST_BE_POSITIVE');
  if (vaultVersion === 'v1') {
    isPremium = false;
    buyerVolume = undefined;
    hasReferrer = false;
  }
  if (isPremium) {
    return { fee: '0', net: gross.toString(), referrerShare: '0', feeSinkShare: '0', bpsCharged: 0 };
  }
  const base = baseBpsFor(tierAmount !== undefined ? tierAmount : gross, held);
  const discount = volumeDiscountBps(buyerVolume);
  const bpsCharged = Math.max(base - discount, FEE_FLOOR_BPS);
  const minFee = held ? MIN_FEE_HELD_ATOMIC : MIN_FEE_INSTANT_ATOMIC;
  let fee = (gross * BigInt(bpsCharged)) / BPS_DENOM;
  if (fee < minFee) {
    fee = gross < minFee ? gross : minFee;
  }
  const { referrerShare, feeSinkShare } = splitFee(fee, !!hasReferrer);
  return {
    fee: fee.toString(),
    net: (gross - fee).toString(),
    referrerShare: referrerShare.toString(),
    feeSinkShare: feeSinkShare.toString(),
    bpsCharged
  };
}

/**
 * Dispute-resolution fee: flat 100 bps of the amount still held. No volume
 * discount, no premium waiver (see G4/G5), and NEVER shared with a referrer
 * (contract rule — FeeSplit referrerShare is 0 on disputed deals).
 * Only ever used for mode 'dispute' revenue records. hasReferrer is accepted
 * for signature compatibility and ignored.
 */
export function quoteDisputeFee(amount: string | bigint, _hasReferrer?: boolean): FeeQuote {
  const gross = toBigInt(amount as any);
  if (gross <= 0n) throw new Error('INVALID_AMOUNT_MUST_BE_POSITIVE');
  const fee = (gross * BigInt(DISPUTE_FEE_BPS)) / BPS_DENOM;
  return {
    fee: fee.toString(),
    net: (gross - fee).toString(),
    referrerShare: '0',
    feeSinkShare: fee.toString(),
    bpsCharged: DISPUTE_FEE_BPS
  };
}

/** Zero-fee quote for normal refunds (full principal returned). */
export function quoteZeroFee(amount: string | bigint): FeeQuote {
  const gross = toBigInt(amount as any);
  return { fee: '0', net: gross.toString(), referrerShare: '0', feeSinkShare: '0', bpsCharged: 0 };
}

/** Exact USDC decimal string (6 dp) for an atomic amount. No floats. */
export function atomicToUsdc(atomic: string | bigint): string {
  const v = toBigInt(atomic as any);
  const whole = v / 1_000_000n;
  const frac = v % 1_000_000n;
  return `${whole.toString()}.${frac.toString().padStart(6, '0')}`;
}

/** Parse a USDC decimal string ('2.5') or number to atomic units. */
export function usdcToAtomic(usdc: string | number): bigint {
  if (typeof usdc === 'number') {
    if (!Number.isFinite(usdc) || usdc <= 0) throw new Error('INVALID_USDC_AMOUNT');
    return BigInt(Math.round(usdc * 1_000_000));
  }
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(usdc.trim());
  if (!m) throw new Error('INVALID_USDC_AMOUNT');
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
}
