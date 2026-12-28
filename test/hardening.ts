// HTTP hardening suite (2026-12-27) — run: npm run test:hardening
// Covers the live-audit defects + hardening pass: request ids,
// structured errors, malformed-JSON 400s, fee-cap quote guard,
// JSON 404/405 + Allow, security/rate/cache headers, ETag
// conditional GET, security.txt, health depth/redaction/coalescing,
// MCP batch cap + request-id forwarding, schema validator caching.
// In-process, mocked KV/DOs, no network (health RPC is pointed at an
// unroutable configured endpoint; assertions hold whether the
// built-in fallbacks answer or not).
declare const process: { exit(code: number): never };
import app from '../src/index';
import { deliverableErrors, schemaProblem, schemaValidatorCacheStats } from '../src/utils/schema';

const kvMap = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kvMap.get(k) ?? null,
  put: async (k: string, v: string) => { kvMap.set(k, v); },
  list: async (opts: any = {}) => {
    const prefix = opts.prefix ?? '';
    const keys = [...kvMap.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    return { keys, list_complete: true };
  }
};
function mockNS(stub: any): any {
  return { idFromName: (n: string) => n, get: (_id: any) => stub };
}
const env: any = {
  IDEMPOTENCY_DO: mockNS({ fetch: async () => new Response(JSON.stringify({ status: 'RESERVED' })) }),
  RELAYER_QUEUE: mockNS({ fetch: async () => new Response(JSON.stringify({ ok: true })) }),
  DEAL_EXPIRY: mockNS({ fetch: async () => new Response(JSON.stringify({ status: 'SCHEDULED' })) }),
  DEALS_KV: mockKV,
  VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d'
};

async function call(method: string, path: string, body?: string, headers: Record<string, string> = {}, useEnv: any = env) {
  const res = await app.fetch(
    new Request(`https://test${path}`, {
      method,
      body,
      headers: { 'Content-Type': 'application/json', ...headers }
    }),
    useEnv
  );
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* text/html */ }
  return { status: res.status, json, text, headers: res.headers };
}

let passed = 0, failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (err: any) { failed++; console.log(`  FAIL ${name}: ${err.message}`); }
}
function eq(actual: unknown, expected: unknown, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`);
}
function ok(cond: unknown, what: string) {
  if (!cond) throw new Error(what);
}

await check('request id: generated, echoed when sane, replaced when not', async () => {
  const gen = await call('GET', '/registry');
  ok(gen.headers.get('x-request-id'), 'generated id header');
  const echo = await call('POST', '/deals', '{}', { 'X-Request-Id': 'client-req-42' });
  eq(echo.headers.get('x-request-id'), 'client-req-42', 'echoed header');
  eq(echo.json.requestId, 'client-req-42', 'error body requestId matches header');
  const bad = await call('GET', '/registry', undefined, { 'X-Request-Id': 'bad id with spaces!!' });
  ok(bad.headers.get('x-request-id') !== 'bad id with spaces!!', 'insane id not reflected');
});

await check('security headers on API, dashboard and error responses', async () => {
  for (const [m, p] of [['GET', '/registry'], ['GET', '/dashboard'], ['GET', '/nope'], ['OPTIONS', '/deals']] as const) {
    const r = await call(m, p);
    eq(r.headers.get('x-content-type-options'), 'nosniff', `${p} nosniff`);
    eq(r.headers.get('x-frame-options'), 'DENY', `${p} frame`);
    ok(r.headers.get('strict-transport-security')?.includes('max-age='), `${p} hsts on https`);
    ok(r.headers.get('content-security-policy'), `${p} csp`);
    ok(r.headers.get('referrer-policy'), `${p} referrer`);
    ok(r.headers.get('x-request-id'), `${p} request id`);
  }
  const dash = await call('GET', '/dashboard');
  ok(dash.headers.get('content-security-policy')?.includes("script-src 'unsafe-inline'"), 'dashboard CSP allows its inline script');
  const api = await call('GET', '/registry');
  ok(api.headers.get('content-security-policy')?.startsWith("default-src 'none'"), 'API CSP strict');
  const httpRes = await app.fetch(new Request('http://test/registry'), env);
  eq(httpRes.headers.get('strict-transport-security'), null, 'no HSTS claim over plain http');
});

await check('cache discipline: no-store default, static discovery cacheable', async () => {
  eq((await call('GET', '/fees/quote?amount=1000000')).headers.get('cache-control'), 'no-store', 'fees no-store');
  eq((await call('GET', '/nope')).headers.get('cache-control'), 'no-store', 'error no-store');
  ok((await call('GET', '/registry')).headers.get('cache-control')?.includes('max-age=60'), 'registry cacheable');
  eq((await call('GET', '/dashboard/data')).headers.get('cache-control'), 'public, max-age=0, must-revalidate', 'dashboard/data revalidates');
});

await check('ETag conditional GET: discovery + dashboard/data 304', async () => {
  const first = await call('GET', '/.well-known/agent.json');
  const etag = first.headers.get('etag');
  ok(etag, 'etag present');
  const second = await call('GET', '/.well-known/agent.json', undefined, { 'If-None-Match': etag! });
  eq(second.status, 304, 'conditional status');
  eq(second.text, '', '304 empty body');
  eq(second.headers.get('etag'), etag, '304 etag preserved');
  const stale = await call('GET', '/.well-known/agent.json', undefined, { 'If-None-Match': '"deadbeef"' });
  eq(stale.status, 200, 'non-matching etag serves body');
  const d1 = await call('GET', '/dashboard/data');
  const d2 = await call('GET', '/dashboard/data', undefined, { 'If-None-Match': d1.headers.get('etag')! });
  eq(d2.status, 304, 'dashboard/data unchanged aggregates 304 despite generatedAt');
});

await check('malformed JSON -> 400 INVALID_JSON on POST routes, never 500', async () => {
  for (const p of ['/deals', '/v2/x402/settle', '/validate', '/receipts/verify', '/services', '/verify-escrow', '/deals/0xabc/release', '/admin/premium']) {
    const r = await call('POST', p, '{not json');
    eq(r.status, 400, `${p} status`);
    eq(r.json.error, 'INVALID_JSON', `${p} code`);
    ok(r.json.requestId, `${p} requestId`);
  }
  const empty = await call('POST', '/deals', '');
  eq(empty.status, 400, 'empty body status');
  eq(empty.json.error, 'INVALID_JSON', 'empty body code');
  const arr = await call('POST', '/deals', '[1,2]');
  eq(arr.status, 400, 'array body status');
  eq(arr.json.error, 'INVALID_BODY', 'array body code');
  const scalar = await call('POST', '/deals', '42');
  eq(scalar.json.error, 'INVALID_BODY', 'scalar body code');
  // MCP keeps its JSON-RPC parse error, with the request id in data.
  const mcp = await call('POST', '/mcp', '{not json');
  eq(mcp.status, 400, 'mcp parse status');
  eq(mcp.json.error.code, -32700, 'mcp parse code');
  eq(mcp.json.error.data.requestId, mcp.headers.get('x-request-id'), 'mcp error.data.requestId');
});

await check('oversize body -> structured 413, oversize URL/header bounded', async () => {
  const big = await call('POST', '/deals', 'x'.repeat(1_100_000));
  eq(big.status, 413, '413 status');
  eq(big.json.error, 'PAYLOAD_TOO_LARGE', '413 code');
  ok(big.json.requestId, '413 requestId');
  const longUrl = await call('GET', '/services?q=' + 'a'.repeat(9000));
  eq(longUrl.status, 414, '414 status');
  eq(longUrl.json.error, 'URI_TOO_LONG', '414 code');
  const bigHeader = await call('POST', '/x402/settle', '{}', { 'X-PAYMENT': 'a'.repeat(20_000) });
  eq(bigHeader.status, 431, '431 status');
});

await check('unknown route JSON 404; wrong method 405 + Allow', async () => {
  const nf = await call('GET', '/definitely-not-a-route');
  eq(nf.status, 404, '404 status');
  eq(nf.json.error, 'NOT_FOUND', '404 code');
  ok(nf.headers.get('content-type')?.includes('application/json'), '404 json');
  const del = await call('DELETE', '/health');
  eq(del.status, 405, 'DELETE /health 405');
  eq(del.json.error, 'METHOD_NOT_ALLOWED', '405 code');
  ok(del.headers.get('allow')?.includes('GET'), 'Allow header');
  const getDeals = await call('GET', '/deals');
  eq(getDeals.status, 405, 'GET /deals 405');
  ok(getDeals.headers.get('allow')?.includes('POST'), 'Allow POST');
  const put = await call('PUT', '/registry', '{}');
  eq(put.status, 405, 'PUT /registry 405');
  const postUnknown = await call('POST', '/definitely-not-a-route', '{not json');
  eq(postUnknown.status, 404, 'malformed JSON to unknown route is still 404');
  const putBad = await call('PUT', '/registry', '{not json');
  eq(putBad.status, 405, 'malformed JSON to wrong-method route is still 405');
});

await check('fees quote: over-cap rejected, codes normalized, at-cap ok', async () => {
  const over = await call('GET', '/fees/quote?amountUsdc=999999&mode=instant');
  eq(over.status, 422, 'over-cap status');
  eq(over.json.error, 'DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT', 'over-cap code matches deal creation');
  eq(over.json.maxDealUsdc, '100.000000', 'cap reported');
  const atCap = await call('GET', '/fees/quote?amount=100000000&held=true');
  eq(atCap.status, 200, 'at-cap quote ok');
  const mode = await call('GET', '/fees/quote?amountUsdc=10&mode=banana');
  eq(mode.json.error, 'INVALID_MODE_MUST_BE_INSTANT_OR_HELD', 'mode code normalized');
  const amt = await call('GET', '/fees/quote?amount=abc');
  eq(amt.json.error, 'INVALID_AMOUNT', 'amount code normalized');
  const slice = await call('GET', '/fees/quote?amount=5000000&held=true&dealTotal=200000000');
  eq(slice.status, 200, 'slice quote still served');
  ok(Array.isArray(slice.json.warnings) && slice.json.warnings[0].includes('DEAL_TOTAL_EXCEEDS_MAX_DEAL_LIMIT'), 'dealTotal over cap warns');
});

await check('rate-limit headers present and decrement; 429 carries Retry-After', async () => {
  const ip = { 'CF-Connecting-IP': '203.0.113.7' };
  const r1 = await call('GET', '/fees/quote?amount=1000000', undefined, ip);
  eq(r1.headers.get('x-ratelimit-limit'), '120', 'limit header');
  const rem1 = Number(r1.headers.get('x-ratelimit-remaining'));
  const r2 = await call('GET', '/fees/quote?amount=1000000', undefined, ip);
  eq(Number(r2.headers.get('x-ratelimit-remaining')), rem1 - 1, 'remaining decrements');
  ok(Number(r2.headers.get('x-ratelimit-reset')) > 0, 'reset header');
  // Exhaust a small bucket: /deals POST limit is 30/min/IP.
  const ip2 = { 'CF-Connecting-IP': '203.0.113.8' };
  let last: any = null;
  for (let i = 0; i < 32; i++) last = await call('POST', '/deals', '{}', ip2);
  eq(last.status, 429, '429 after limit');
  eq(last.json.error, 'RATE_LIMITED', '429 code');
  ok(Number(last.headers.get('retry-after')) >= 1, 'Retry-After present');
  eq(last.headers.get('x-ratelimit-remaining'), '0', 'remaining floored at 0');
});

await check('security.txt served (well-known + root)', async () => {
  for (const p of ['/.well-known/security.txt', '/security.txt']) {
    const r = await call('GET', p);
    eq(r.status, 200, `${p} status`);
    ok(r.text.includes('Contact: mailto:Cole@pay-lane.com'), `${p} contact`);
    ok(r.text.includes('Expires:'), `${p} expires`);
  }
});

await check('MCP batch cap + request id forwarded into tool error body', async () => {
  const batch = await call('POST', '/mcp', JSON.stringify(Array(51).fill({ jsonrpc: '2.0', id: 1, method: 'ping' })));
  eq(batch.status, 400, 'batch cap status');
  eq(batch.json.error.code, -32600, 'batch cap code');
  const tool = await call(
    'POST',
    '/mcp',
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_deal_status', arguments: { deal_id: '0x' + '00'.repeat(32) } } }),
    { 'X-Request-Id': 'mcp-req-1' }
  );
  eq(tool.headers.get('x-request-id'), 'mcp-req-1', 'outer id');
  ok(tool.text.includes('mcp-req-1'), 'inner REST error body carries same request id');
});

await check('health depth: summary/caps/computedAt, configured RPC redacted, coalesced', async () => {
  const healthEnv = {
    ...env,
    BASE_RPC_URL: 'https://rpc.example.com/v2/SECRETKEY123?apiKey=SECRETKEY123'
  };
  const results = await Promise.all(
    Array.from({ length: 4 }, () => call('GET', '/health', undefined, {}, healthEnv))
  );
  const bodies = results.map((r) => r.text);
  ok(bodies.every((b) => b === bodies[0]), 'concurrent health calls share one computation');
  ok(!bodies[0].includes('SECRETKEY123'), 'configured RPC credential never echoed');
  const j = results[0].json;
  eq(typeof j.ready, 'boolean', 'ready present');
  eq(j.ready, j.problems.length === 0, 'ready still means zero problems');
  ok(j.checks.summary && 'config' in j.checks.summary && 'rpc' in j.checks.summary, 'summary present');
  eq(j.checks.caps.maxDealUsdc, '100.000000', 'caps detail');
  ok(j.checks.computedAt, 'computedAt present');
  ok(j.checks.rpcAttemptTimeoutMs > 0, 'rpc timeout detail');
  eq(results[0].headers.get('cache-control'), 'no-store', 'health not cacheable by intermediaries');
});

await check('schema validator cache: reuse, correctness, bounded stats', () => {
  const schema = { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] };
  const before = schemaValidatorCacheStats();
  eq(deliverableErrors(schema, { done: true }), null, 'valid deliverable');
  ok(deliverableErrors(schema, { done: 'yes' }) !== null, 'invalid deliverable still rejected');
  eq(deliverableErrors(schema, { done: false }), null, 'cached validator still correct');
  const after = schemaValidatorCacheStats();
  ok(after.hits > before.hits, 'cache hit recorded');
  eq(schemaProblem(schema), null, 'schemaProblem ok');
  eq(schemaProblem(schema), null, 'schemaProblem cached ok');
  ok(schemaProblem({ type: 'nope' }) !== null, 'invalid schema still rejected');
  ok(after.validators <= 64, 'cache bounded');
});

console.log(`\nhardening: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
