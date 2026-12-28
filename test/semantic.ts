// Semantic validation suite. Run: npx tsx test/semantic.ts
declare const process: { exit(code: number): never };
import app from '../src/index';
import { semanticErrors, semanticProblem } from '../src/utils/semantic';
import { deliverableErrors, schemaProblem } from '../src/utils/schema';
const kvMap = new Map<string, string>();
const mockNS = (stub: any): any => ({ idFromName: (n: string) => n, get: () => stub });
const env: any = {
  IDEMPOTENCY_DO: mockNS({ fetch: async () => new Response('{"status":"RESERVED"}') }),
  RELAYER_QUEUE: mockNS({ fetch: async () => new Response('{"ok":true}') }),
  DEAL_EXPIRY: mockNS({ fetch: async () => new Response('{"status":"SCHEDULED"}') }),
  DEALS_KV: { get: async (k: string) => kvMap.get(k) ?? null, put: async (k: string, v: string) => { kvMap.set(k, v); }, list: async () => ({ keys: [], list_complete: true }) },
  VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d'
};
async function call(path: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://test${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env);
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
let passed = 0, failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e: any) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
}
const assert = (c: boolean, m: string) => { if (!c) throw new Error(m); };
const now = Math.floor(Date.now() / 1000);
const rules = {
  citations: { path: '$.sources', min: 2, minDistinctDomains: 2 },
  freshness: { path: '$.asOf', maxAgeSeconds: 86400 },
  numericRanges: [{ path: '$.confidence', min: 0, max: 1 }],
  crossField: [{ type: 'sumEquals', paths: ['$.parts[*]'], target: '$.total', tolerance: 0.01 }, { type: 'lte', paths: ['$.low', '$.high'] }],
  minLength: [{ path: '$.summary', minWords: 5 }],
  requiredTerms: [{ path: '$.summary', terms: ['risks'] }]
};
const good = { sources: ['https://a.com/x', { url: 'https://b.org/y' }], asOf: new Date(now * 1000).toISOString(), confidence: 0.8, parts: [1, 2], total: 3, low: 1, high: 2, summary: 'one two three four risks here' };
const bad = { ...good, sources: ['https://a.com/x', 'https://a.com/y'], asOf: now - 999999, confidence: 2, total: 99, low: 5, summary: 'thin' };

await check('good deliverable passes all semantic gates', () => assert(semanticErrors(rules, good, now).length === 0, JSON.stringify(semanticErrors(rules, good, now))));
await check('bad deliverable fails citations/freshness/range/cross/min/terms', () => {
  const kws = new Set(semanticErrors(rules, bad, now).map((e) => e.keyword));
  for (const k of ['semantic:citations', 'semantic:freshness', 'semantic:numericRange', 'semantic:crossField', 'semantic:minLength', 'semantic:requiredTerms']) assert(kws.has(k), k);
});
await check('rule shape validation rejects junk', () => {
  assert(semanticProblem({ nope: 1 }) !== null, 'unknown');
  assert(semanticProblem({ citations: { path: '$.x', min: 0 } }) !== null, 'min');
  assert(semanticProblem(rules) === null, 'good rules');
});
await check('embedded x-paylane-semantic gates deliverableErrors (deal paths)', () => {
  const schema = { type: 'object', 'x-paylane-semantic': rules };
  assert(schemaProblem(schema) === null, 'schema ok');
  assert(deliverableErrors(schema, good) === null, 'good passes');
  assert((deliverableErrors(schema, bad) ?? []).length >= 5, 'bad blocked');
  assert(schemaProblem({ type: 'object', 'x-paylane-semantic': { bogus: 1 } }) !== null, 'bad rules rejected at creation');
});
await check('POST /validate semantic param + GET docs example', async () => {
  const schema = { type: 'object' };
  const ok = await call('/validate', { schema, data: good, semantic: rules });
  assert(ok.json.valid === true, JSON.stringify(ok.json));
  const no = await call('/validate', { schema, data: bad, semantic: rules });
  assert(no.json.valid === false && no.json.semanticErrors.length >= 5, JSON.stringify(no.json));
  const junk = await call('/validate', { schema, data: good, semantic: { bogus: 1 } });
  assert(junk.status === 400, 'junk 400');
  const docs = await call('/validate');
  assert(!!docs.json.semantic?.example?.citations, 'docs example');
});
console.log(`semantic: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
