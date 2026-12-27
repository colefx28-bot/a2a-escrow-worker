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
// canonical receiptHash unless a dedicated low-value
// RECEIPT_SIGNING_KEY secret is bound. The relayer key is also the
// vault owner key — using it to sign arbitrary receipt payloads
// would widen the blast radius of the single most sensitive key in
// the system for a cosmetic gain, so it is NEVER used here (the
// route refuses if the receipt key equals the relayer key). The
// receipt's evidentiary weight does not depend on a signature:
// every field is either recomputable (schemaHash from the published
// schema, deliverableHash from the deliverable the buyer received)
// or verifiable on-chain (txHash, amount, parties via the vault).
//
// RECEIPT SIGNING (code path added 2026-12-27, inert until the
// secret is bound): ECDSA secp256k1 via viem (already a dependency),
// EIP-712 typed data over receiptHash — chosen over HMAC because
// anyone can verify against the published signer address without
// sharing a secret. RECEIPT_SIGNING_KEY must be a dedicated key
// holding no funds and no contract authority; compromise lets an
// attacker forge receipt signatures only, and rotation is one
// `wrangler secret put`. Absent/empty secret => unsigned behavior,
// byte-identical to before. Present-but-malformed => the route
// fails closed (500 RECEIPT_SIGNING_MISCONFIGURED), never a silent
// downgrade to unsigned.
import { encodeFunctionData, parseAbi, verifyTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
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

export function buildReceipt(
  deal: any,
  ctx: ReceiptContext,
  opts: { signer?: string } = {}
): Record<string, unknown> {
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
    // Always null in the receiptHash preimage; when a dedicated
    // RECEIPT_SIGNING_KEY is bound, signReceipt() replaces this with
    // the signature block AFTER hashing. Recompute receiptHash as
    // canonicalHash(receipt minus receiptHash, signature normalized
    // to null) — identical for signed and unsigned receipts.
    signature: null,
    signingNote: opts.signer
      ? `Signed by dedicated receipt-signing key ${opts.signer} (EIP-712 over receiptHash; never the relayer/vault-owner key). Verify the signature against that signer, schemaHash from the schema, deliverableHash from the deliverable, and txHash/amount/parties on-chain.`
      : 'Unsigned by design: no dedicated receipt-signing key is bound, and the relayer/vault-owner key is never used to sign receipts. Verify schemaHash from the schema, deliverableHash from the deliverable, and txHash/amount/parties on-chain.'
  };
  receipt.receiptHash = canonicalHash(receipt);
  return receipt;
}

// ---------------------------------------------------------------------------
// Receipt signing (dedicated RECEIPT_SIGNING_KEY only — see header).
// ---------------------------------------------------------------------------

export const RECEIPT_SIGNATURE_SCHEME = 'eip712-secp256k1/v1';
const RECEIPT_EIP712_TYPES = {
  Receipt: [{ name: 'receiptHash', type: 'bytes32' }]
} as const;

function receiptDomain(chainId: number) {
  return { name: 'Paylane Validation Receipt', version: '1', chainId } as const;
}

/** Validate a candidate RECEIPT_SIGNING_KEY and return its signer
 *  address. Throws on anything malformed (not 0x+64 hex, zero key,
 *  out of curve range) — callers fail closed, never fall back. */
export function receiptSignerAddress(key: string): `0x${string}` {
  if (typeof key !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('RECEIPT_SIGNING_KEY_MALFORMED: expected 0x-prefixed 32-byte hex');
  }
  // privateKeyToAccount throws for zero / >= curve-order keys.
  return privateKeyToAccount(key as `0x${string}`).address;
}

/** Sign a built receipt (buildReceipt with opts.signer set to this
 *  key's address, so signingNote matches). Returns a copy with the
 *  signature block filled in; receiptHash is unchanged. */
export async function signReceipt(
  receipt: Record<string, unknown>,
  key: string
): Promise<Record<string, unknown>> {
  const signer = receiptSignerAddress(key); // throws if malformed
  const receiptHash = receipt.receiptHash;
  if (typeof receiptHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(receiptHash)) {
    throw new Error('RECEIPT_HASH_MISSING: sign only a buildReceipt() output');
  }
  const account = privateKeyToAccount(key as `0x${string}`);
  const signature = await account.signTypedData({
    domain: receiptDomain(Number(receipt.chainId)),
    types: RECEIPT_EIP712_TYPES,
    primaryType: 'Receipt',
    message: { receiptHash: receiptHash as `0x${string}` }
  });
  return {
    ...receipt,
    signature: {
      scheme: RECEIPT_SIGNATURE_SCHEME,
      signer,
      signature,
      signedField: 'receiptHash',
      domain: receiptDomain(Number(receipt.chainId)),
      types: RECEIPT_EIP712_TYPES,
      primaryType: 'Receipt'
    }
  };
}

/** Verify a receipt end to end: receiptHash recomputes from the
 *  canonical preimage AND (when a signature block is present) the
 *  EIP-712 signature recovers to signature.signer — and to
 *  expectedSigner when given. Unsigned receipts verify hash-only
 *  and report signed:false. Never throws on malformed input. */
export async function verifyReceipt(
  receipt: any,
  expectedSigner?: string
): Promise<{ hashOk: boolean; signed: boolean; signatureOk: boolean | null; signer: string | null }> {
  try {
    if (!receipt || typeof receipt !== 'object') {
      return { hashOk: false, signed: false, signatureOk: null, signer: null };
    }
    const { receiptHash, ...rest } = receipt;
    const hashOk =
      typeof receiptHash === 'string' &&
      canonicalHash({ ...rest, signature: null }) === receiptHash;
    const sig = receipt.signature;
    if (!sig || typeof sig !== 'object') {
      return { hashOk, signed: false, signatureOk: null, signer: null };
    }
    const signer = typeof sig.signer === 'string' ? sig.signer : null;
    let signatureOk = false;
    if (
      hashOk &&
      signer &&
      typeof sig.signature === 'string' &&
      /^0x[0-9a-fA-F]+$/.test(sig.signature) &&
      (!expectedSigner || signer.toLowerCase() === expectedSigner.toLowerCase())
    ) {
      signatureOk = await verifyTypedData({
        address: signer as `0x${string}`,
        domain: receiptDomain(Number(receipt.chainId)),
        types: RECEIPT_EIP712_TYPES,
        primaryType: 'Receipt',
        message: { receiptHash: receiptHash as `0x${string}` },
        signature: sig.signature as `0x${string}`
      }).catch(() => false);
    }
    return { hashOk, signed: true, signatureOk, signer };
  } catch {
    return { hashOk: false, signed: false, signatureOk: null, signer: null };
  }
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
