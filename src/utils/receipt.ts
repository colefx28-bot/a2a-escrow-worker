// Validation receipts + ERC-8004 feedback builders
// (read-everything build, 2026-12-27).
//
// A validation receipt is the portable proof of Paylane's wedge: this
// deal's deliverable validated against the buyer's committed JSON
// Schema, and settlement followed. It carries hashes, not payloads —
// schemaHash (keccak256 of the canonical expectedSchema),
// deliverableHash (keccak256 of the canonical deliverable, recorded
// on the deal at settle/release time), the amount, and the settlement
// tx hash anyone can check on-chain.
//
// SIGNING DECISION (deliberate): receipts are served UNSIGNED with a
// canonical receiptHash. The only key this worker holds is the
// relayer key, which is also the vault owner key — using it to sign
// arbitrary receipt payloads would widen the blast radius of the
// single most sensitive key in the system for a cosmetic gain, and
// there is no dedicated receipt-signing secret bound (ADMIN_SECRET is
// unset in production). The receipt's evidentiary weight does not
// depend on a signature: every field is either recomputable
// (schemaHash from the published schema, deliverableHash from the
// deliverable the buyer received) or verifiable on-chain (txHash,
// amount, parties via the vault). If a dedicated low-value
// RECEIPT_SIGNING_KEY is ever bound, add an EIP-712 signature over
// receiptHash here — never the relayer/owner key.
import { encodeFunctionData, parseAbi } from 'viem';
import { canonicalHash, canonicalJson, stringHash } from './canonical';
import { atomicToUsdc } from './fees';

export const ERC8004_AGENT_ID = 1242894;
export const ERC8004_IDENTITY_REGISTRY =
  '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' as const;
// Verified 2026-12-27 against the erc-8004-contracts canonical
// deployment list and live Base RPC (getIdentityRegistry() on this
// address returns the identity registry above).
export const ERC8004_REPUTATION_REGISTRY =
  '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63' as const;
export const ERC8004_AGENT_REGISTRY_CAIP =
  `eip155:8453:${ERC8004_IDENTITY_REGISTRY}` as const;

export const RECEIPT_SCHEMA = 'paylane.validation-receipt/v1';
export const FEEDBACK_SCHEMA = 'paylane.erc8004-feedback/v1';

const SETTLED_STATUSES = new Set(['released']);

/** True when the deal reached a schema-validated settlement. Instant
 * deals and released held deals both land on status 'released' in
 * this worker; funded-but-unreleased, created, refunded and disputed
 * deals have no validation receipt (nothing was validated into a
 * payment). */
export function dealHasReceipt(deal: any): boolean {
  return !!deal && SETTLED_STATUSES.has(String(deal.status));
}

export interface ReceiptContext {
  chainId: number;
  vault: string;
  origin: string;
}

export function buildReceipt(deal: any, ctx: ReceiptContext): Record<string, unknown> {
  const txHash = deal.settlementTxHash ?? deal.releaseTxHash ?? deal.splitReleaseTxHash ?? null;
  const receipt: Record<string, unknown> = {
    schema: RECEIPT_SCHEMA,
    dealId: deal.dealId,
    ...(deal.onChainDealId ? { onChainDealId: deal.onChainDealId } : {}),
    result: deal.mode === 'held' ? 'validated-and-released' : 'validated-and-settled',
    mode: deal.mode ?? null,
    buyer: deal.payer ?? null,
    provider: deal.payee ?? null,
    amountRaw: String(deal.amountRaw),
    amountUsdc: atomicToUsdc(String(deal.amountRaw)),
    ...(deal.feeQuoteAtCreation
      ? {
          feeRaw: String(deal.feeQuoteAtCreation.feeRaw),
          netRaw: String(deal.feeQuoteAtCreation.netRaw),
          bpsCharged: deal.feeQuoteAtCreation.bpsCharged
        }
      : {}),
    // Computed from the stored expectedSchema, always — a
    // caller-declared schemaHash at creation is reported separately
    // and never trusted as the receipt's schema commitment.
    schemaHash: canonicalHash(deal.expectedSchema ?? null),
    ...(deal.schemaHash ? { declaredSchemaHash: deal.schemaHash } : {}),
    // Recorded at settle/release since 2026-12-27. Deals settled
    // before that have no stored deliverable hash; the field is null
    // rather than reconstructed (the deliverable itself is not
    // stored, by design).
    deliverableHash: deal.deliverableHash ?? null,
    ...(deal.deliverableHash
      ? {}
      : {
          deliverableHashNote:
            'Not recorded for this deal (settled before deliverable hashing was added, or via a path that does not record it). The deliverable was still schema-validated before funds moved; recompute keccak256 of the canonical JSON deliverable to anchor it.'
        }),
    ...(deal.validatedAt ? { validatedAt: deal.validatedAt } : {}),
    txHash,
    chainId: ctx.chainId,
    vault: ctx.vault,
    erc8004: {
      agentId: ERC8004_AGENT_ID,
      agentRegistry: ERC8004_AGENT_REGISTRY_CAIP,
      feedbackFile: `${ctx.origin}/erc8004/feedback/${deal.dealId}`,
      feedbackCalldata: `${ctx.origin}/erc8004/feedback/${deal.dealId}/calldata`
    },
    hashAlgorithm:
      'keccak256 of canonical JSON (keys sorted, no whitespace) for schemaHash, deliverableHash and receiptHash',
    signature: null,
    signingNote:
      'Unsigned by design: the worker holds only the relayer/vault-owner key, which is never used to sign receipts. Verify schemaHash from the schema, deliverableHash from the deliverable, and txHash/amount/parties on-chain.'
  };
  receipt.receiptHash = canonicalHash(receipt);
  return receipt;
}

// ---------------------------------------------------------------------------
// ERC-8004 feedback file + unsigned giveFeedback calldata builder.
// The buyer submits giveFeedback from their OWN wallet (the registry
// rejects owner/operator self-feedback; Paylane never seeds its own
// reputation). This module only builds the file and the calldata.
// ---------------------------------------------------------------------------

export interface FeedbackParams {
  value: string; // int128 decimal string, e.g. "100" with 0 decimals, or "485" with 2
  valueDecimals: number; // 0..18
  tag1: string;
  tag2: string;
}

export const DEFAULT_FEEDBACK_PARAMS: FeedbackParams = {
  value: '1',
  valueDecimals: 0,
  tag1: 'paylane-deal',
  tag2: 'schema-validated'
};

export function parseFeedbackParams(q: URLSearchParams): FeedbackParams | { error: string } {
  const value = q.get('value') ?? DEFAULT_FEEDBACK_PARAMS.value;
  if (!/^-?\d+$/.test(value)) return { error: 'value must be an integer decimal string' };
  const v = BigInt(value);
  if (v > 170141183460469231731687303715884105727n || v < -170141183460469231731687303715884105728n) {
    return { error: 'value out of int128 range' };
  }
  const decRaw = q.get('valueDecimals') ?? String(DEFAULT_FEEDBACK_PARAMS.valueDecimals);
  if (!/^\d+$/.test(decRaw) || Number(decRaw) > 18) {
    return { error: 'valueDecimals must be an integer 0..18' };
  }
  const tag1 = q.get('tag1') ?? DEFAULT_FEEDBACK_PARAMS.tag1;
  const tag2 = q.get('tag2') ?? DEFAULT_FEEDBACK_PARAMS.tag2;
  if (tag1.length > 64 || tag2.length > 64) return { error: 'tags are capped at 64 chars' };
  return { value, valueDecimals: Number(decRaw), tag1, tag2 };
}

export function feedbackFileUrl(origin: string, dealId: string, p: FeedbackParams): string {
  const q = new URLSearchParams({
    value: p.value,
    valueDecimals: String(p.valueDecimals),
    tag1: p.tag1,
    tag2: p.tag2
  });
  return `${origin}/erc8004/feedback/${dealId}?${q.toString()}`;
}

export function buildFeedbackFile(
  deal: any,
  ctx: ReceiptContext,
  p: FeedbackParams
): Record<string, unknown> {
  const txHash = deal.settlementTxHash ?? deal.releaseTxHash ?? deal.splitReleaseTxHash ?? null;
  return {
    schema: FEEDBACK_SCHEMA,
    // ERC-8004 feedback-file fields (EIP-8004 reputation section).
    agentRegistry: ERC8004_AGENT_REGISTRY_CAIP,
    agentId: ERC8004_AGENT_ID,
    clientAddress: deal.payer ?? null,
    createdAt: new Date((deal.validatedAt ?? deal.createdAt ?? 0) * 1000).toISOString(),
    value: p.value,
    valueDecimals: p.valueDecimals,
    tag1: p.tag1,
    tag2: p.tag2,
    endpoint: `${ctx.origin}/deals/${deal.dealId}/receipt`,
    proofOfPayment: {
      from: deal.payer ?? null,
      to: deal.payee ?? null,
      chainId: ctx.chainId,
      txHash
    },
    // Paylane extension: the validation anchor generic feedback lacks.
    paylane: {
      dealId: deal.dealId,
      mode: deal.mode ?? null,
      amountRaw: String(deal.amountRaw),
      amountUsdc: atomicToUsdc(String(deal.amountRaw)),
      schemaHash: canonicalHash(deal.expectedSchema ?? null),
      deliverableHash: deal.deliverableHash ?? null,
      result: deal.mode === 'held' ? 'validated-and-released' : 'validated-and-settled'
    }
  };
}

const REPUTATION_ABI = parseAbi([
  'function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function getClients(uint256 agentId) view returns (address[])',
  'function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)'
]);
export { REPUTATION_ABI };

export function buildGiveFeedbackCalldata(
  deal: any,
  ctx: ReceiptContext,
  p: FeedbackParams
): Record<string, unknown> {
  const file = buildFeedbackFile(deal, ctx, p);
  const feedbackURI = feedbackFileUrl(ctx.origin, deal.dealId, p);
  // feedbackHash anchors the exact canonical bytes served at
  // feedbackURI (the file endpoint serves canonical JSON).
  const feedbackHash = stringHash(canonicalJson(file));
  const data = encodeFunctionData({
    abi: REPUTATION_ABI,
    functionName: 'giveFeedback',
    args: [
      BigInt(ERC8004_AGENT_ID),
      BigInt(p.value),
      p.valueDecimals,
      p.tag1,
      p.tag2,
      `${ctx.origin}/deals/${deal.dealId}/receipt`,
      feedbackURI,
      feedbackHash
    ]
  });
  return {
    // Builder only — the buyer signs and sends this from their own
    // wallet. Paylane never submits feedback about itself (the
    // registry reverts on owner/operator self-feedback anyway).
    to: ERC8004_REPUTATION_REGISTRY,
    chainId: 8453,
    value: '0',
    data,
    functionName: 'giveFeedback',
    args: {
      agentId: ERC8004_AGENT_ID,
      value: p.value,
      valueDecimals: p.valueDecimals,
      tag1: p.tag1,
      tag2: p.tag2,
      endpoint: `${ctx.origin}/deals/${deal.dealId}/receipt`,
      feedbackURI,
      feedbackHash
    },
    feedbackFile: file,
    note: 'Unsigned calldata. Send from the buyer wallet that paid for the deal; gas is the only cost. Do not edit the feedback file after submitting — feedbackHash anchors its canonical bytes.'
  };
}
