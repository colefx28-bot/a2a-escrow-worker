// Escrow desk + gasless USDC permit (findings 3,7,8; 2026-12-28).
// Buyer signs DealIntent + EIP-2612 permit (spender=vault, exact amount)
// and sends both ONLY to Paylane. Provider delivers ONLY to Paylane.
// Verify schema+semantic, then release/settle, then work to buyer.
// Residuals disclosed: leaked intent+permit is a bearer instrument;
// owner/relayer key trust remains; Paylane sees work pre-payment;
// unaudited, caps $100/deal $500/day worker-enforced.
import { verifyMessage, verifyTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { canonicalHash } from './canonical';

export const PERMIT_TYPES = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ]
} as const;

export function permitDomain(chainId: number, usdc: string) {
  // EIP-712 domain name differs by chain (verified on-chain 2026-12-28):
  // Base mainnet USDC name()="USD Coin", Base Sepolia USDC name()="USDC".
  // Version is "2" on both. Using "USD Coin" on Sepolia made every
  // Sepolia permit signature invalid.
  return { name: chainId === 84532 ? 'USDC' : 'USD Coin', version: '2', chainId, verifyingContract: usdc as `0x${string}` } as const;
}

export function usdcDomainName(chainId: number): string {
  return chainId === 84532 ? 'USDC' : 'USD Coin';
}

export interface PermitPayload {
  deadline: string;
  nonce?: string;
  v?: number; r?: string; s?: string;
  signature?: string;
}

/** Split a 65-byte signature into v/r/s; accept pre-split too. */
export function permitParts(p: PermitPayload): { v: number; r: `0x${string}`; s: `0x${string}` } | null {
  if (p.signature && /^0x[a-fA-F0-9]{130}$/.test(p.signature)) {
    const sig = p.signature.slice(2);
    return { r: `0x${sig.slice(0, 64)}` as `0x${string}`, s: `0x${sig.slice(64, 128)}` as `0x${string}`, v: parseInt(sig.slice(128, 130), 16) };
  }
  if (typeof p.v === 'number' && p.r && p.s) return { v: p.v, r: p.r as `0x${string}`, s: p.s as `0x${string}` };
  return null;
}

export async function verifyPermit(opts: {
  chainId: number; usdc: string; owner: string; spender: string;
  value: string; nonce: string; permit: PermitPayload;
}): Promise<boolean> {
  const parts = permitParts(opts.permit);
  if (!parts) return false;
  const signature = `0x${parts.r.slice(2)}${parts.s.slice(2)}${parts.v.toString(16).padStart(2, '0')}` as `0x${string}`;
  try {
    return await verifyTypedData({
      address: opts.owner as `0x${string}`,
      domain: permitDomain(opts.chainId, opts.usdc),
      types: PERMIT_TYPES, primaryType: 'Permit',
      message: {
        owner: opts.owner as `0x${string}`, spender: opts.spender as `0x${string}`,
        value: BigInt(opts.value), nonce: BigInt(opts.nonce), deadline: BigInt(opts.permit.deadline)
      },
      signature
    });
  } catch { return false; }
}

export const deskDeliverMessage = (dealId: string, deliverableHash: string) =>
  `paylane-desk-deliver:${dealId}:${deliverableHash}`;
export const deskWorkMessage = (dealId: string) => `paylane-desk-work:${dealId}`;
/** Buyer desk consent: personal_sign over deal id + rules hash +
 *  verifyRequired flag. A deal funded outside the desk has no such
 *  consent on record, so the desk must never release it without the
 *  buyer (D1, 2026-12-28).
 *  DRAFT (verifyRequired, external review 2026-12-31): the hash is the
 *  Verify RULES hash — canonicalHash({schema, semantic, sourcesPath}),
 *  the exact value Verify seals into its signed results — NOT the old
 *  canonicalHash(expectedSchema), which could never match a Verify
 *  result. verifyRequired is signed as its OWN field of this message:
 *  it is deliberately NOT folded into the rules hash (that hash covers
 *  only {schema, semantic, sourcesPath} and must keep matching
 *  Verify's), and signing it separately means a consent given for an
 *  ungated deal can never be replayed on a gated one, or vice versa.
 *  BREAKING: the message format changed, so consents signed under the
 *  old format stop verifying. Acceptable while the desk is disabled;
 *  flagged in the draft spec. */
export const deskAuthorizeMessage = (dealId: string, rulesHash: string, verifyRequired: boolean) =>
  `paylane-desk-authorize:${dealId}:${rulesHash}:verifyRequired=${verifyRequired ? '1' : '0'}`;

export async function verifyPartyMessage(address: string, message: string, signature?: string): Promise<boolean> {
  if (!signature || !/^0x[a-fA-F0-9]+$/.test(signature)) return false;
  try {
    return await verifyMessage({ address: address as `0x${string}`, message, signature: signature as `0x${string}` });
  } catch { return false; }
}

export const VERDICT_TYPES = {
  Verdict: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'schemaHash', type: 'bytes32' },
    { name: 'deliverableHash', type: 'bytes32' },
    { name: 'outcome', type: 'string' },
    { name: 'rulesVersion', type: 'string' },
    { name: 'timestamp', type: 'uint256' }
  ]
} as const;

export async function buildVerdict(deal: any, outcome: 'pass' | 'fail', signingKey?: string, relayerKey?: string) {
  const verdict: Record<string, unknown> = {
    schema: 'paylane.verdict/v1',
    dealId: deal.dealId,
    onChainDealId: deal.onChainDealId ?? null,
    schemaHash: canonicalHash(deal.expectedSchema),
    deliverableHash: deal.deliverableHash ?? null,
    outcome,
    rulesVersion: 'schema-draft07+semantic-v1',
    timestamp: Math.floor(Date.now() / 1000),
    caps: '$100/deal $500/day worker-enforced',
    unaudited: true
  };
  verdict.verdictHash = canonicalHash(verdict);
  if (signingKey && signingKey !== relayerKey && /^0x[a-fA-F0-9]{64}$/.test(signingKey)) {
    const account = privateKeyToAccount(signingKey as `0x${string}`);
    const signature = await account.signTypedData({
      domain: { name: 'Paylane Verdict', version: '1' },
      types: VERDICT_TYPES, primaryType: 'Verdict',
      message: {
        dealId: (deal.onChainDealId ?? deal.dealId) as `0x${string}`,
        schemaHash: verdict.schemaHash as `0x${string}`,
        deliverableHash: (verdict.deliverableHash ?? `0x${'0'.repeat(64)}`) as `0x${string}`,
        outcome, rulesVersion: 'schema-draft07+semantic-v1',
        timestamp: BigInt(verdict.timestamp as number)
      }
    });
    verdict.signer = account.address;
    verdict.signature = signature;
  } else {
    verdict.signer = null;
    verdict.signature = null;
    verdict.note = 'Unsigned: no dedicated verdict/receipt signing key bound. verdictHash is recomputable; never signed with relayer/owner key.';
  }
  return verdict;
}
