// Canonical JSON + keccak256 hashing for validation receipts and
// ERC-8004 feedback files (read-everything build, 2026-12-27).
//
// Canonical form: object keys sorted lexicographically (UTF-16 code
// unit order, same as Array.prototype.sort default), arrays in order,
// no whitespace, strings/numbers/booleans/null via JSON.stringify.
// Numbers must be finite; bigint is rejected (callers pass atomic
// amounts as decimal strings, as everywhere else in this worker).
// The same canonicalization is used for schemaHash, deliverableHash,
// receiptHash and feedbackHash so any third party can recompute every
// hash in a receipt from the published inputs alone.
import { keccak256, toBytes } from 'viem';

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error('canonicalJson: non-finite number');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return (
      '{' +
      keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') +
      '}'
    );
  }
  throw new Error(`canonicalJson: unsupported type ${t}`);
}

/** keccak256 of the canonical JSON encoding, 0x-prefixed hex. */
export function canonicalHash(value: unknown): `0x${string}` {
  return keccak256(toBytes(canonicalJson(value)));
}

/** keccak256 of a raw UTF-8 string, 0x-prefixed hex. */
export function stringHash(s: string): `0x${string}` {
  return keccak256(toBytes(s));
}
