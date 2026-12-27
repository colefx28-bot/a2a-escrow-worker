// ERC-8021 transaction attribution (Builder Code) — 2026-12-27.
//
// Paylane's Builder Code is bc_2j2byqhu (registered to the owner
// wallet). ERC-8021 appends a structured suffix to transaction
// calldata; the called contract's ABI decoder ignores trailing bytes
// and off-chain indexers parse the suffix from the end backwards.
//
// Spec (ERC-8021 "Transaction Attribution", draft; eip.tools/eip/8021
// mirror of the ethereum/ERCs PR — eips.ethereum.org does not serve
// it yet). Schema ID 0 (canonical-registry, minimal bytes), wire
// order:
//
//   txData || codes || codesLength(1B) || schemaId(0x00) || ercMarker(16B)
//
// codes is comma-delimited 7-bit ASCII (a code MUST NOT contain a
// comma), codesLength is the byte length of codes including
// delimiters, ercMarker is 0x8021 repeated 8 times. Example from the
// spec: txData||"baseapp"||7||0||0x80218021802180218021802180218021.
// This matches the ox Attribution.toDataSuffix encoding Base's
// Builder Codes tooling emits.
//
// FLAG: attribution is OFF unless BUILDER_CODE_ATTRIBUTION === '1'
// (worker var, not a secret). Default off is deliberate even though
// the spec encoding is unambiguous: trailing-calldata tolerance of
// the deployed vault builds has not been exercised on-chain yet, and
// settle/refund must never break for an attribution nicety. Enable
// only after a Sepolia settle+refund with the flag on confirms the
// vault ignores the suffix. When enabled, the suffix is appended
// BEFORE gas estimation in RelayerQueue, so a vault that rejected
// trailing bytes would fail estimation and nothing would broadcast
// (fail-closed, no funds move) rather than reverting on-chain.
//
// Attribution is analytics only: the suffix is unsigned metadata
// anyone can append; it proves a code was attached, not who sent
// the transaction, and no payout logic may key off it.
import { concatHex, stringToHex, toHex, type Hex } from 'viem';

export const PAYLANE_BUILDER_CODE = 'bc_2j2byqhu';

export const ERC8021_MARKER: Hex = '0x80218021802180218021802180218021';
const SCHEMA_ID_0 = '0x00' as Hex;

/** A code is 7-bit ASCII, non-empty, no comma (the delimiter), and
 *  the joined codes must fit the 1-byte codesLength. */
export function isValidBuilderCode(code: string): boolean {
  return (
    typeof code === 'string' &&
    code.length > 0 &&
    code.length <= 255 &&
    /^[\x21-\x2b\x2d-\x7e]+$/.test(code) // printable ASCII minus comma (0x2c) and space
  );
}

/** ERC-8021 Schema 0 data suffix for the given codes (default:
 *  Paylane's own). Throws on an invalid code — callers on the money
 *  path must treat a throw as refuse-to-submit, never submit
 *  malformed calldata. */
export function erc8021Suffix(codes: string[] = [PAYLANE_BUILDER_CODE]): Hex {
  if (!Array.isArray(codes) || codes.length === 0) {
    throw new Error('ERC8021_NO_CODES: at least one attribution code is required');
  }
  for (const code of codes) {
    if (!isValidBuilderCode(code)) {
      throw new Error(`ERC8021_INVALID_CODE: ${JSON.stringify(code)}`);
    }
  }
  const joined = codes.join(',');
  if (joined.length > 255) {
    throw new Error('ERC8021_CODES_TOO_LONG: joined codes exceed the 1-byte codesLength');
  }
  return concatHex([
    stringToHex(joined),
    toHex(joined.length, { size: 1 }),
    SCHEMA_ID_0,
    ERC8021_MARKER
  ]);
}

/** True when calldata already ends with the ERC-8021 marker. */
export function hasErc8021Suffix(calldata: string): boolean {
  return (
    typeof calldata === 'string' &&
    calldata.toLowerCase().endsWith(ERC8021_MARKER.slice(2))
  );
}

/** Append the Schema 0 suffix to calldata. Idempotent: calldata that
 *  already carries an ERC-8021 suffix is returned unchanged (never
 *  double-append). Throws on non-hex calldata — fail closed. */
export function appendBuilderCodeSuffix(
  calldata: Hex,
  codes: string[] = [PAYLANE_BUILDER_CODE]
): Hex {
  if (typeof calldata !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(calldata)) {
    throw new Error('ERC8021_INVALID_CALLDATA: expected 0x-prefixed even-length hex');
  }
  if (hasErc8021Suffix(calldata)) return calldata;
  return concatHex([calldata, erc8021Suffix(codes)]);
}

/** Parse a Schema 0 suffix off calldata (verification/tests).
 *  Returns the codes, or null for anything that is not a well-formed
 *  Schema 0 suffix — never throws, per the spec's parser guidance. */
export function parseErc8021Suffix(calldata: string): string[] | null {
  try {
    if (typeof calldata !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(calldata)) return null;
    const bytes = calldata.slice(2).toLowerCase();
    const marker = ERC8021_MARKER.slice(2);
    if (!bytes.endsWith(marker)) return null;
    const rest = bytes.slice(0, -marker.length);
    // schemaId (1B) then codesLength (1B), reading backwards.
    if (rest.length < 4) return null;
    const schemaId = parseInt(rest.slice(-2), 16);
    if (schemaId !== 0) return null;
    const codesLength = parseInt(rest.slice(-4, -2), 16);
    const codesHex = rest.slice(0, -4);
    if (codesLength === 0 || codesHex.length < codesLength * 2) return null;
    const codesBytes = codesHex.slice(-codesLength * 2);
    let codes = '';
    for (let i = 0; i < codesBytes.length; i += 2) {
      const b = parseInt(codesBytes.slice(i, i + 2), 16);
      if (b > 0x7f) return null; // codes are 7-bit ASCII
      codes += String.fromCharCode(b);
    }
    const parts = codes.split(',');
    if (parts.some((p) => !isValidBuilderCode(p))) return null;
    return parts;
  } catch {
    return null;
  }
}

/** The opt-in flag. Only the exact string '1' enables attribution;
 *  unset/anything else is off (fail-safe default). */
export function builderCodeAttributionEnabled(env: {
  BUILDER_CODE_ATTRIBUTION?: string;
} | null | undefined): boolean {
  return env?.BUILDER_CODE_ATTRIBUTION === '1';
}

/** Money-path helper: append the Paylane suffix iff the flag is on.
 *  Flag off returns calldata byte-identical. Flag on throws on
 *  malformed calldata instead of submitting something unexpected. */
export function maybeAppendBuilderCode(
  calldata: Hex,
  env: { BUILDER_CODE_ATTRIBUTION?: string } | null | undefined
): Hex {
  if (!builderCodeAttributionEnabled(env)) return calldata;
  return appendBuilderCodeSuffix(calldata);
}
