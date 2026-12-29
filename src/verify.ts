// Paylane Verify REST routes behind the /mcp-verify tools. Holds no wallet,
// deal or payment code and stores nothing.
//   POST /verify/work     schema + rules, optionally the cited sources
//   POST /verify/sources  cited sources only
//   POST /verify/result   is this result ours and unaltered?
//   GET  /verify/key      public key for checking results offline
import { Hono } from 'hono';
import { canonicalHash, canonicalJson } from './utils/canonical';
import { deliverableErrors, schemaProblem } from './utils/schema';
import { getPath, semanticErrors, semanticProblem } from './utils/semantic';
import { checkSources, MAX_SOURCES, parseSources, type SourceResult } from './utils/sources';

export const RESULT_SCHEMA = 'paylane.verify-result/v1';
const MAX_RULES_CHARS = 16_384;
type Env = { VERIFY_SIGNING_KEY?: string; RELAYER_PRIVATE_KEY?: string; RECEIPT_SIGNING_KEY?: string };

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const hex = (k?: string) => (k ?? '').trim().toLowerCase().replace(/^0x/, '');

/** Ed25519 pair from the VERIFY_SIGNING_KEY secret (32-byte hex seed).
 *  null = not set, results are unsigned. Throws when set but unusable. */
async function signingKeys(env: Env): Promise<{ priv: CryptoKey; pub: CryptoKey; publicKey: string } | null> {
  const seed = hex(env.VERIFY_SIGNING_KEY);
  if (!seed) return null;
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error('VERIFY_SIGNING_KEY must be 64 hex characters');
  if (seed === hex(env.RELAYER_PRIVATE_KEY) || seed === hex(env.RECEIPT_SIGNING_KEY)) throw new Error('VERIFY_SIGNING_KEY must not reuse another key');
  const der = Uint8Array.from(('302e020100300506032b657004220420' + seed).match(/../g)!, (h) => parseInt(h, 16));
  const alg = { name: 'Ed25519' };
  const priv = (await crypto.subtle.importKey('pkcs8', der, alg, true, ['sign'])) as CryptoKey;
  const jwk = (await crypto.subtle.exportKey('jwk', priv)) as JsonWebKey;
  const pub = (await crypto.subtle.importKey('raw', unb64url(jwk.x!), alg, true, ['verify'])) as CryptoKey;
  return { priv, pub, publicKey: jwk.x! };
}
const signedBytes = (result: Record<string, unknown>) => new TextEncoder().encode(canonicalJson(result));

async function seal(env: Env, fields: Record<string, unknown>) {
  const result = { schema: RESULT_SCHEMA, checkedAt: new Date().toISOString(), ...fields };
  const keys = await signingKeys(env);
  return {
    result,
    resultHash: canonicalHash(result),
    signature: keys ? { algorithm: 'Ed25519', publicKey: keys.publicKey, value: b64url(await crypto.subtle.sign({ name: 'Ed25519' }, keys.priv, signedBytes(result))) } : null
  };
}

/** Can this schema reject anything at all? Looks through nesting, so
 *  {properties:{a:{}}} counts as empty. */
function constrains(s: any): boolean {
  if (typeof s === 'boolean') return !s;
  if (!s || typeof s !== 'object') return false;
  const vals = (o: any): any[] => (o && typeof o === 'object' ? Object.values(o) : []);
  return (
    ['type', 'enum', 'const', '$ref', 'not', 'pattern', 'format', 'multipleOf', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'maxItems', 'maxProperties', 'contains'].some((k) => k in s) ||
    ['minLength', 'minItems', 'minProperties'].some((k) => s[k] > 0) ||
    s.uniqueItems === true || s.required?.length > 0 ||
    [s.additionalProperties, s.additionalItems, s.propertyNames, s.then, s.else].some(constrains) ||
    (Array.isArray(s.items) ? s.items.some(constrains) : constrains(s.items)) ||
    [...vals(s.properties), ...vals(s.patternProperties), ...vals(s.allOf)].some(constrains) ||
    vals(s.dependencies).some((d) => (Array.isArray(d) ? d.length > 0 : constrains(d))) ||
    (s.anyOf?.length > 0 && s.anyOf.every(constrains)) || s.oneOf?.length > 0
  );
}
/** Rules that cannot fail anything prove nothing, so refuse them. */
export function rulesProblem(schema: any, semantic: any): string | null {
  const rules = (o: any) => !!o && typeof o === 'object' && Object.values(o).some((v) => !!v && typeof v === 'object' && Object.keys(v).length > 0);
  return constrains(schema) || rules(semantic) || rules(schema?.['x-paylane-semantic'])
    ? null
    : 'These rules accept anything, so a pass would mean nothing. Say what the work must contain, for example {"type":"object","required":["answer"]}.';
}
/** Weak spots worth telling the caller about; the check still runs. */
export function rulesWarnings(schema: any): string[] {
  const w: string[] = [];
  const props = schema?.properties;
  if ((schema?.type === 'object' || props) && !(Array.isArray(schema?.required) && schema.required.length > 0)) w.push('No field is required, so work with every field missing would pass.');
  for (const name of schema?.required ?? []) if (!props?.[name]) w.push(`"${name}" is required but any value passes, including an empty one.`);
  return w.slice(0, 10);
}

const FAILS = new Set(['unreachable', 'quote_not_found']);
const summarize = (sources: SourceResult[]) => ({
  failed: sources.filter((s) => FAILS.has(s.status)).length,
  inconclusive: sources.filter((s) => s.status === 'inconclusive').length
});

export function createVerifyApp(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const answer = async (c: any, make: () => Promise<unknown>) => {
    try { return c.json(await make()); } catch (e: any) {
      console.error('verify signing misconfigured:', e?.message ?? String(e));
      return c.json({ error: 'RESULT_SIGNING_MISCONFIGURED' }, 500);
    }
  };

  app.post('/verify/work', async (c) => {
    const b: any = await c.req.json().catch(() => null);
    if (!b?.schema || typeof b.schema !== 'object' || !('data' in b)) return c.json({ error: 'MISSING_FIELDS', detail: 'Send {schema, data}; semantic and sourcesPath are optional.' }, 400);
    if (JSON.stringify(b.schema).length > MAX_RULES_CHARS || JSON.stringify(b.semantic ?? null).length > MAX_RULES_CHARS) return c.json({ error: 'RULES_TOO_LARGE', maxChars: MAX_RULES_CHARS }, 400);
    const bad = schemaProblem(b.schema);
    if (bad) return c.json({ error: 'INVALID_SCHEMA', detail: bad }, 400);
    const badSem = semanticProblem(b.semantic);
    if (badSem) return c.json({ error: 'INVALID_SEMANTIC_RULES', detail: badSem }, 400);
    const weak = rulesProblem(b.schema, b.semantic);
    if (weak) return c.json({ error: 'RULES_ACCEPT_ANYTHING', detail: weak }, 400);
    let sources: SourceResult[] | undefined;
    if (b.sourcesPath !== undefined) {
      if (typeof b.sourcesPath !== 'string') return c.json({ error: 'INVALID_SOURCES_PATH', detail: 'sourcesPath is a path such as $.sources.' }, 400);
      const found = getPath(b.data, b.sourcesPath).flat();
      const list = parseSources(found);
      if (typeof list === 'string') return c.json({ error: 'INVALID_SOURCES', detail: `At ${b.sourcesPath}: ${list}` }, 400);
      sources = await checkSources(list, new URL(c.req.url).hostname);
    }
    const errors = [...(deliverableErrors(b.schema, b.data) ?? []), ...semanticErrors(b.semantic, b.data)];
    const s = sources ? summarize(sources) : { failed: 0, inconclusive: 0 };
    return answer(c, async () => ({
      valid: errors.length === 0 && s.failed === 0,
      needsReview: s.inconclusive > 0,
      errors,
      ...(sources ? { sources } : {}),
      warnings: rulesWarnings(b.schema),
      signed: await seal(c.env, {
        kind: 'work', valid: errors.length === 0 && s.failed === 0, needsReview: s.inconclusive > 0,
        rulesHash: canonicalHash({ schema: b.schema, semantic: b.semantic ?? null, sourcesPath: b.sourcesPath ?? null }),
        dataHash: canonicalHash(b.data ?? null), errorCount: errors.length, ...(sources ? { sources } : {})
      })
    }));
  });

  app.post('/verify/sources', async (c) => {
    const b: any = await c.req.json().catch(() => null);
    const list = parseSources(b?.sources);
    if (typeof list === 'string') return c.json({ error: 'INVALID_SOURCES', detail: list }, 400);
    const sources = await checkSources(list, new URL(c.req.url).hostname);
    const s = summarize(sources);
    return answer(c, async () => ({
      valid: s.failed === 0, needsReview: s.inconclusive > 0, sources,
      signed: await seal(c.env, { kind: 'sources', valid: s.failed === 0, needsReview: s.inconclusive > 0, inputHash: canonicalHash(list), sources })
    }));
  });

  app.post('/verify/result', async (c) => {
    const b: any = await c.req.json().catch(() => null);
    const signed = b?.signed;
    if (!signed?.result || typeof signed.result !== 'object') return c.json({ error: 'MISSING_FIELDS', detail: 'Send {signed} exactly as the check returned it.' }, 400);
    return answer(c, async () => {
      const unaltered = canonicalHash(signed.result) === signed.resultHash;
      const keys = await signingKeys(c.env);
      let authentic = false;
      let reason = 'NOT_SIGNED: the hash only shows the text matches itself. Anyone could have written this result.';
      if (signed.signature) {
        reason = 'SIGNATURE_NOT_VALID_FOR_THIS_SERVICE';
        if (!keys) reason = 'THIS_SERVICE_HAS_NO_SIGNING_KEY';
        else if (typeof signed.signature.value === 'string') {
          try { authentic = await crypto.subtle.verify({ name: 'Ed25519' }, keys.pub, unb64url(signed.signature.value), signedBytes(signed.result)); } catch { authentic = false; }
          authentic = authentic && unaltered;
          if (authentic) reason = 'ISSUED_BY_THIS_SERVICE_AND_UNALTERED';
        }
      }
      return { authentic, unaltered, reason, ...(authentic ? { valid: signed.result.valid, checkedAt: signed.result.checkedAt } : {}) };
    });
  });

  app.get('/verify/key', (c) => answer(c, async () => {
    const keys = await signingKeys(c.env);
    return { algorithm: 'Ed25519', publicKey: keys?.publicKey ?? null, encoding: 'base64url', signedMessage: 'UTF-8 canonical JSON of `result` (keys sorted, no whitespace)', note: keys ? undefined : 'No signing key is set: results are unsigned.' };
  }));
  return app;
}

export const VERIFY_INFO = {
  body: { schema: 'JSON Schema (draft-07), max 16384 characters. Must actually constrain the work.', data: 'the JSON work to check', semantic: 'optional rules, see example', sourcesPath: `optional path to an array of URLs or {url, quote} in the work (max ${MAX_SOURCES}); each page is opened` },
  sourceStatuses: { confirmed: 'page loads and contains the quote', reachable: 'page loads; no quote was given to check', quote_not_found: 'page loads but the quote is not on it (fails)', unreachable: 'page or site does not exist (fails)', inconclusive: 'could not tell: blocked, timed out, PDF, too large, or needs JavaScript. Not evidence of a fake; have a person look' },
  returns: 'valid, needsReview, errors, sources, warnings, signed',
  limits: 'Fixed rules, not judgement: a pass means the work follows the rules, not that it is true or good. A page can change after it was checked; checkedAt says when.'
};
