// DealIntent helpers shared by the HTTP layer, the relayer and the cron.
// Source of truth: repo/src/EscrowVault.sol —
//   DEAL_INTENT_TYPEHASH =
//     keccak256("DealIntent(address buyer,address provider,uint256 amount,bytes32 nonce,uint64 expiry,uint8 mode,uint64 deliveryWindow)")
//   deriveDealId(intent) = keccak256(abi.encode(buyer, provider, amount, nonce, expiry, mode, deliveryWindow))
//   EIP712("A2AEscrowMonopolyEngine", "6")
//
// MODE (2026-12-24, it44 fix 1): the settlement mode is part of the
// signed struct — MODE_INSTANT (0) for fundAndSettle, MODE_HELD (1) for
// fund. A signature for one path is invalid on the other. The LIVE
// Sepolia vault still verifies the old 5-field struct; this 7-field
// shape matches the updated branch contract and goes live with it.
//
// DELIVERY WINDOW (2026-12-25, it44 round 2): `deliveryWindow` (uint64
// seconds, counted from FUNDING) is part of the signed struct. The
// vault sets refundOpensAt = fundedAt + max(deliveryWindow,
// MIN_DELIVERY_WINDOW); expiry is only the funding deadline.
import { encodeAbiParameters, keccak256 } from 'viem';
import type { DealIntent } from '../types';

export const ESCROW_DOMAIN_NAME = 'A2AEscrowMonopolyEngine';
export const ESCROW_DOMAIN_VERSION = '6';

export const MODE_INSTANT = 0;
export const MODE_HELD = 1;

// Upper bound for the signed deliveryWindow (audit fix 2026-12-25):
// the window is buyer-chosen at signing time and the vault sets
// refundOpensAt = fundedAt + max(window, 1h) with no on-chain cap. An
// unbounded window (months/years — or near uint64 max, which overflows
// the vault's refundOpensAt addition and makes fund() itself revert)
// would strand the provider's payout and every worker-side refund
// timer for that whole period. 30 days is the longest delivery window
// the worker will settle.
export const MAX_DELIVERY_WINDOW_SECONDS = 30 * 24 * 60 * 60;

export const DEAL_INTENT_TYPES = {
  DealIntent: [
    { name: 'buyer', type: 'address' },
    { name: 'provider', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expiry', type: 'uint64' },
    { name: 'mode', type: 'uint8' },
    { name: 'deliveryWindow', type: 'uint64' }
  ]
} as const;

/** EIP-712 domain for a DealIntent signature (verifyingContract = vault). */
export function escrowDomain(chainId: number, vaultAddress: `0x${string}`) {
  return {
    name: ESCROW_DOMAIN_NAME,
    version: ESCROW_DOMAIN_VERSION,
    chainId,
    verifyingContract: vaultAddress
  } as const;
}

/** On-chain dealId for a DealIntent — the id release()/refund() take. */
export function deriveDealId(intent: DealIntent): `0x${string}` {  return keccak256(
    encodeAbiParameters(
      [
        { name: 'buyer', type: 'address' },
        { name: 'provider', type: 'address' },
        { name: 'amount', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
        { name: 'expiry', type: 'uint64' },
        { name: 'mode', type: 'uint8' },
        { name: 'deliveryWindow', type: 'uint64' }
      ],
      [
        intent.buyer,
        intent.provider,
        BigInt(intent.amount),
        intent.nonce,
        BigInt(intent.expiry),
        intent.mode,
        BigInt(intent.deliveryWindow ?? '0')
      ]
    )
  );
}

/** Typed-data message form of an intent (BigInts for viem sign/verify). */
export function intentMessage(intent: DealIntent) {
  return {
    buyer: intent.buyer,
    provider: intent.provider,
    amount: BigInt(intent.amount),
    nonce: intent.nonce,
    expiry: BigInt(intent.expiry),
    mode: intent.mode,
    deliveryWindow: BigInt(intent.deliveryWindow ?? '0')
  };
}

const HEX40 = /^0x[a-fA-F0-9]{40}$/;
const HEX32 = /^0x[a-fA-F0-9]{64}$/;

/** Shape-check an untrusted DealIntent body. Returns an error string or null. */
export function validateIntentShape(intent: any): string | null {
  if (!intent || typeof intent !== 'object') return 'MISSING_INTENT';
  if (!HEX40.test(intent.buyer ?? '')) return 'INVALID_INTENT_BUYER';
  if (!HEX40.test(intent.provider ?? '')) return 'INVALID_INTENT_PROVIDER';
  if (typeof intent.amount !== 'string' || !/^\d+$/.test(intent.amount) || BigInt(intent.amount) === 0n) {
    return 'INVALID_INTENT_AMOUNT';
  }
  if (!HEX32.test(intent.nonce ?? '')) return 'INVALID_INTENT_NONCE';
  if (typeof intent.expiry !== 'string' || !/^\d+$/.test(intent.expiry)) return 'INVALID_INTENT_EXPIRY';
  // Mode is signed (2026-12-24): 0 = instant, 1 = held. Accept the JSON
  // number or its decimal-string form; anything else is a shape error.
  if (!(intent.mode === 0 || intent.mode === 1 || intent.mode === '0' || intent.mode === '1')) {
    return 'INVALID_INTENT_MODE';
  }
  // Delivery window is signed (2026-12-25): seconds, counted from
  // funding. Optional in the JSON body — an absent field normalizes to
  // "0" (the vault's MIN_DELIVERY_WINDOW floor) — but when present it
  // must be a non-negative integer in number or decimal-string form.
  if (intent.deliveryWindow !== undefined) {
    const dw = intent.deliveryWindow;
    const ok =
      (typeof dw === 'string' && /^\d+$/.test(dw)) ||
      (typeof dw === 'number' && Number.isInteger(dw) && dw >= 0);
    if (!ok) return 'INVALID_INTENT_DELIVERY_WINDOW';
    if (BigInt(dw as any) > BigInt(MAX_DELIVERY_WINDOW_SECONDS)) return 'INVALID_INTENT_DELIVERY_WINDOW';
  }
  // Referrer is carried alongside the v1 intent (not part of the v1 signed
  // struct). If present it must be a valid address; a mismatch against the
  // deal's recorded referrer is checked by the caller (x402.ts).
  if (intent.referrer !== undefined && !HEX40.test(intent.referrer ?? '')) return 'INVALID_INTENT_REFERRER';
  return null;
}

// ---------------------------------------------------------------------------
// Universal (v2) DealIntent — RECONCILED 2026-11-06 against
// repo/src/UniversalEscrowVault.sol, UPDATED 2026-12-25 (it44 round 2)
// to the V3 typehash (UNIVERSAL_DEAL_INTENT_V3_TYPEHASH):
//   "UniversalDealIntentV3(address buyer,address provider,uint256 amount,
//    bytes32 nonce,uint64 expiry,bytes32 taskType,bytes32 schemaHash,
//    bytes32 parentDealId,uint256[] milestones,address referrer,
//    uint64 deliveryWindow)"
// The type NAME is V3 (V2 retired when `deliveryWindow` was appended,
// the same versioning rule as the V1->V2 referrer bump) — verified
// against the contract source and cross-checked in
// repo/test/UniversalCrossCheck.t.sol. The live vault is v1, so the v1
// settle path in x402.ts does NOT use any of this — it keeps
// signing/verifying the v1 DealIntent above.
// ---------------------------------------------------------------------------
export interface UniversalDealIntent {
  buyer: `0x${string}`;
  provider: `0x${string}`;
  amount: string;
  nonce: `0x${string}`;
  expiry: string;
  taskType: `0x${string}`; // bytes32: keccak256 of the task-type string
  schemaHash: `0x${string}`; // bytes32: keccak256 of the JSON schema
  parentDealId: `0x${string}`; // bytes32, 0x0 for root deals
  milestones: string[]; // atomic amounts, must sum to amount
  referrer: `0x${string}`; // address; zero address = no referrer
  deliveryWindow: string; // uint64 seconds, counted from funding; "0" = 1h floor
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as `0x${string}`;
export const ZERO_BYTES32 = '0x0000000000000000000000000000000000000000000000000000000000000000' as `0x${string}`;

export const UNIVERSAL_DEAL_INTENT_TYPEHASH_STRING =
  'UniversalDealIntentV3(address buyer,address provider,uint256 amount,bytes32 nonce,uint64 expiry,bytes32 taskType,bytes32 schemaHash,bytes32 parentDealId,uint256[] milestones,address referrer,uint64 deliveryWindow)';

export const UNIVERSAL_DEAL_INTENT_TYPES = {
  UniversalDealIntentV3: [
    { name: 'buyer', type: 'address' },
    { name: 'provider', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expiry', type: 'uint64' },
    { name: 'taskType', type: 'bytes32' },
    { name: 'schemaHash', type: 'bytes32' },
    { name: 'parentDealId', type: 'bytes32' },
    { name: 'milestones', type: 'uint256[]' },
    { name: 'referrer', type: 'address' },
    { name: 'deliveryWindow', type: 'uint64' }
  ]
} as const;

/** Typed-data message form of a Universal intent (BigInts for viem). */
export function universalIntentMessage(intent: UniversalDealIntent) {
  return {
    buyer: intent.buyer,
    provider: intent.provider,
    amount: BigInt(intent.amount),
    nonce: intent.nonce,
    expiry: BigInt(intent.expiry),
    taskType: intent.taskType,
    schemaHash: intent.schemaHash,
    parentDealId: intent.parentDealId,
    milestones: intent.milestones.map((m) => BigInt(m)),
    referrer: intent.referrer,
    deliveryWindow: BigInt(intent.deliveryWindow ?? '0')
  };
}

/** On-chain dealId for a Universal intent — mirrors the v2 contract's
 *  deriveDealId (keccak256 of abi.encode of all fields, milestones as
 *  keccak256 of the packed array), with referrer and deliveryWindow
 *  appended — matches the contract's deriveDealId exactly (verified
 *  2026-11-06; V3 shape cross-checked 2026-12-25). */
export function deriveUniversalDealId(intent: UniversalDealIntent): `0x${string}` {
  return keccak256(
    encodeAbiParameters(
      [
        { name: 'buyer', type: 'address' },
        { name: 'provider', type: 'address' },
        { name: 'amount', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
        { name: 'expiry', type: 'uint64' },
        { name: 'taskType', type: 'bytes32' },
        { name: 'schemaHash', type: 'bytes32' },
        { name: 'parentDealId', type: 'bytes32' },
        { name: 'milestonesHash', type: 'bytes32' },
        { name: 'referrer', type: 'address' },
        { name: 'deliveryWindow', type: 'uint64' }
      ],
      [
        intent.buyer,
        intent.provider,
        BigInt(intent.amount),
        intent.nonce,
        BigInt(intent.expiry),
        intent.taskType,
        intent.schemaHash,
        intent.parentDealId,
        keccak256(
          encodeAbiParameters(
            intent.milestones.map(() => ({ name: 'm', type: 'uint256' })),
            intent.milestones.map((m) => BigInt(m))
          )
        ),
        intent.referrer,
        BigInt(intent.deliveryWindow ?? '0')
      ]
    )
  );
}

// ---------------------------------------------------------------------------
// Buyer release approvals (H1 fix, 2026-12-24) and dispute raises.
//
// ReleaseApproval / MilestoneReleaseApproval are WORKER-LEVEL signatures:
// the vaults' release functions are onlyOwner and take no buyer signature,
// so these exist purely as the worker's authorization gate — a release is
// submitted to the relayer only when the deal's BUYER has signed approval
// for that release over the ON-CHAIN deal id, under the same EIP-712
// domain as the deal intent (escrowDomain(chainId, vault)). Before this,
// anyone holding a schema-valid deliverable could trigger a release —
// including the provider releasing its own deal — because the deliverable
// schema is public via GET /deals/:id. The signature is what makes the
// release the buyer's act.
//
// DisputeRaise mirrors the v2 contract's DISPUTE_RAISE_TYPEHASH
// ("DisputeRaise(bytes32 dealId,address raiser)") — that one IS verified
// on-chain by raiseDisputeWithSig: the recovered signer must equal
// `raiser`, and `raiser` must be the deal's buyer or provider.
// ---------------------------------------------------------------------------
export const RELEASE_APPROVAL_TYPES = {
  ReleaseApproval: [{ name: 'dealId', type: 'bytes32' }]
} as const;

export const MILESTONE_RELEASE_APPROVAL_TYPES = {
  MilestoneReleaseApproval: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'milestoneIndex', type: 'uint256' }
  ]
} as const;

// SplitReleaseApproval (audit fix 2026-12-25): the plain
// ReleaseApproval binds ONLY the dealId — replaying one against
// /release-split let whoever held a buyer's generic release approval
// redirect the ENTIRE payout to arbitrary recipients/amounts. The
// split approval additionally binds keccak256 hashes of the exact
// recipients array and amounts array being paid, so an approval is
// valid for one specific split and nothing else.
export const SPLIT_RELEASE_APPROVAL_TYPES = {
  SplitReleaseApproval: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'recipientsHash', type: 'bytes32' },
    { name: 'amountsHash', type: 'bytes32' }
  ]
} as const;

export const DISPUTE_RAISE_TYPES = {
  DisputeRaise: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'raiser', type: 'address' }
  ]
} as const;

export function releaseApprovalMessage(onChainDealId: `0x${string}`) {
  return { dealId: onChainDealId };
}

export function milestoneReleaseApprovalMessage(onChainDealId: `0x${string}`, milestoneIndex: number | bigint) {
  return { dealId: onChainDealId, milestoneIndex: BigInt(milestoneIndex) };
}

/** Hash of the recipients array, as bound into SplitReleaseApproval. */
export function splitRecipientsHash(recipients: string[]): `0x${string}` {
  return keccak256(encodeAbiParameters([{ type: 'address[]' }], [recipients as `0x${string}`[]]));
}

/** Hash of the amounts array (atomic decimal strings), as bound into SplitReleaseApproval. */
export function splitAmountsHash(amounts: string[]): `0x${string}` {
  return keccak256(encodeAbiParameters([{ type: 'uint256[]' }], [amounts.map((a) => BigInt(a))]));
}

export function splitReleaseApprovalMessage(
  onChainDealId: `0x${string}`,
  recipients: string[],
  amounts: string[]
) {
  return {
    dealId: onChainDealId,
    recipientsHash: splitRecipientsHash(recipients),
    amountsHash: splitAmountsHash(amounts)
  };
}

export function disputeRaiseMessage(onChainDealId: `0x${string}`, raiser: `0x${string}`) {
  return { dealId: onChainDealId, raiser };
}

/** Build a Universal intent from a worker deal record. taskType/schemaHash
 *  are hashed to bytes32 exactly as the v2 contract expects (keccak256 of
 *  the UTF-8 string / canonical JSON). Milestones default to [amount]
 *  (single-slice deal) when the deal has none. */
export function buildUniversalDealIntent(deal: {
  payer: string;
  payee: string;
  amountRaw: string;
  taskType?: string;
  schemaHash?: string;
  parentDealId?: string;
  milestones?: string[];
  referrer?: string | null;
  deliveryWindow?: string;
  expiry?: string;
  nonce?: `0x${string}`;
}): UniversalDealIntent {
  const textEncoder = new TextEncoder();
  const taskTypeHash = deal.taskType
    ? keccak256(textEncoder.encode(deal.taskType))
    : ZERO_BYTES32;
  return {
    buyer: deal.payer.toLowerCase() as `0x${string}`,
    provider: deal.payee.toLowerCase() as `0x${string}`,
    amount: deal.amountRaw,
    nonce: deal.nonce ?? ZERO_BYTES32,
    expiry: deal.expiry ?? '0',
    taskType: taskTypeHash as `0x${string}`,
    schemaHash: (deal.schemaHash ?? ZERO_BYTES32) as `0x${string}`,
    parentDealId: (deal.parentDealId ?? ZERO_BYTES32) as `0x${string}`,
    milestones: deal.milestones ?? [deal.amountRaw],
    referrer: (deal.referrer ?? ZERO_ADDRESS) as `0x${string}`,
    deliveryWindow: deal.deliveryWindow ?? '0'
  };
}

/** KV TTL (seconds) for a deal record: must outlive the deal expiry,
 *  the signed delivery window (refundOpensAt can be fundedAt+30d) and
 *  the 14d dispute horizon, plus a day of slack. The old
 *  expirySeconds+1d deleted records weeks before their refund window
 *  opened, and several background paths re-put records with NO TTL,
 *  making them permanent (security review 2026-12-27). */
export function dealRecordTtlSeconds(deal: any): number {
  const windowSecs = Number(deal?.deliveryWindow ?? deal?.intent?.deliveryWindow ?? 0) || 0;
  const disputeSecs = deal?.status === 'disputed' ? 14 * 86400 : 0;
  return Math.max(deal?.expirySeconds ?? 3600, windowSecs, disputeSecs) + 86400;
}
