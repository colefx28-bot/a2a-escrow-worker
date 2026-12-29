// Paylane Verify suite (2026-12-28) — POST /mcp-verify read-only MCP.
// Run: npx tsx test/mcp-verify.ts
// Covers: initialize identity/instructions, tools/list is exactly the
// 4 read-only tools with titles+annotations and no payment wording,
// source checks (mocked web), signed results, refusal of empty rules, payment tools are unknown on this endpoint, and
// the full /mcp endpoint still lists its 13 tools (additive only).
declare const process: { exit(code: number): never };
import app from '../src/index';

const kvMap = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kvMap.get(k) ?? null,
  put: async (k: string, v: string) => { kvMap.set(k, v); },
  delete: async (k: string) => { kvMap.delete(k); },
  list: async () => ({ keys: [], list_complete: true })
};
const mockNS = (stub: any): any => ({ idFromName: (n: string) => n, get: () => stub });
const env: any = {
  IDEMPOTENCY_DO: mockNS({ fetch: async () => new Response('{"status":"RESERVED"}') }),
  RELAYER_QUEUE: mockNS({ fetch: async () => new Response('{"ok":true}') }),
  DEAL_EXPIRY: mockNS({ fetch: async () => new Response('{"status":"SCHEDULED"}') }),
  DEALS_KV: mockKV,
  VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d',
  DESK_ENABLED: '1'
};

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}
const rpc = (method: string, params?: unknown, id: unknown = 1) =>
  call('POST', '/mcp-verify', { jsonrpc: '2.0', id, method, params });
const tool = (name: string, args: unknown) => rpc('tools/call', { name, arguments: args });

let passed = 0, failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (err: any) { failed++; console.log(`  FAIL ${name}: ${err.message}`); }
}
function eq(a: any, b: any, msg = '') {
  if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function assert(c: boolean, m: string) { if (!c) throw new Error(m); }

const schema = { type: 'object', required: ['title'], properties: { title: { type: 'string' } }, additionalProperties: false };

await check('verify initialize: paylane-verify identity, read-only instructions', async () => {
  const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  eq(r.status, 200);
  eq(r.json.result.serverInfo.name, 'paylane-verify');
  assert(/Read-only/.test(r.json.result.instructions), 'instructions must say read-only');
  assert(!/USDC|escrow|settle|wallet/i.test(r.json.result.instructions), 'instructions must not pitch payments');
});

await check('verify tools/list: exactly 4 read-only tools, titles+annotations, no payment wording', async () => {
  const r = await rpc('tools/list');
  const tools = r.json.result.tools;
  eq(JSON.stringify(tools.map((t: any) => t.name).sort()),
     JSON.stringify(['check_sources', 'validate_work', 'validation_info', 'verify_result']));
  for (const t of tools) {
    assert(t.title && t.description && t.description.length >= 60, `${t.name}: weak title/description`);
    const a = t.annotations;
    assert(a && a.title === t.title, `${t.name}: annotation title`);
    eq(a.readOnlyHint, true, `${t.name} readOnlyHint`);
    eq(a.destructiveHint, false, `${t.name} destructiveHint`);
    eq(a.idempotentHint, true, `${t.name} idempotentHint`);
    eq(a.openWorldHint, ['validate_work', 'check_sources'].includes(t.name), `${t.name} openWorldHint`);
    assert(!/USDC|escrow|settle_deal|create_deal|fee quote/i.test(t.description), `${t.name}: payment wording in description`);
    for (const [p, spec] of Object.entries<any>(t.inputSchema.properties ?? {})) {
      assert(spec.description, `${t.name}.${p}: missing parameter description`);
    }
  }
});

await check('verify validate_work: valid + invalid + semantic gate, pricing stripped', async () => {
  const ok = await tool('validate_work', { schema, data: { title: 'x' } });
  eq(ok.json.result.isError, false);
  eq(ok.json.result.structuredContent.valid, true);
  assert(/^0x[0-9a-f]{64}$/.test(ok.json.result.structuredContent.signed.result.rulesHash), 'rulesHash');
  assert(!('pricing' in ok.json.result.structuredContent), 'pricing must be stripped');
  assert(!/pricing|escrow/i.test(ok.json.result.content[0].text), 'pricing/escrow in text content');
  const bad = await tool('validate_work', { schema, data: { title: 5 } });
  eq(bad.json.result.structuredContent.valid, false);
  assert(bad.json.result.structuredContent.errors.length >= 1, 'errors present');
  const sem = await tool('validate_work', {
    schema: { type: 'object', properties: { sources: { type: 'array' } } },
    data: { sources: ['not-a-url'] },
    semantic: { citations: { path: '$.sources', min: 2, requireUrl: true, minDistinctDomains: 2 } }
  });
  eq(sem.json.result.structuredContent.valid, false);
  assert(sem.json.result.structuredContent.errors.some((e: any) => e.keyword.startsWith('semantic:')), 'semantic errors present');
});

// ---- the outside web, mocked ----
const seen: string[] = [];
const page = (body: string, type = 'text/html', status = 200) => () => new Response(body, { status, headers: { 'content-type': type } });
const filler = '<p>' + 'Plain paragraph text about nothing in particular. '.repeat(10) + '</p>';
const to = (l: string) => () => new Response(null, { status: 302, headers: { location: l } });
const web: Record<string, () => Response> = {
  'https://real.example.com/a': page(`<h1>Report</h1><script>var x="hidden script words here"</script><p>Prices rose <b>10.5&nbsp;percent</b> in&#32;&ldquo;March&rdquo;, where a < b.</p>${filler}`),
  'https://real.example.com/gone': page('no', 'text/html', 404),
  'https://real.example.com/blocked': page('no', 'text/html', 403),
  'https://real.example.com/pdf': page('%PDF', 'application/pdf'),
  'https://real.example.com/app': page('<div id="root"></div>'),
  'https://real.example.com/huge': page(filler + 'x'.repeat(500_000)),
  'https://real.example.com/hop': to('/a'),
  'https://real.example.com/loop': to('/loop'),
  'https://real.example.com/ssrf': to('http://169.254.169.254/latest/meta-data'),
  'https://down.example.com/': page('outage', 'text/html', 530),
  'https://invented.example.com/': page('dns', 'text/html', 530)
};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any) => {
  const url = String(u); seen.push(url);
  if (url.startsWith('https://cloudflare-dns.com/')) return Response.json({ Status: /invented/.test(url) ? 3 : 0 });
  if (!web[url]) throw new TypeError('fetch failed');
  return web[url]!();
}) as any;
const src = async (...sources: unknown[]) => (await tool('check_sources', { sources })).json.result;
const status = async (s: unknown) => (await src(s)).structuredContent.sources[0].status;
const R = 'https://real.example.com';

await check('sources: real quote confirmed through tags, entities and a redirect', async () => {
  eq(await status({ url: `${R}/a`, quote: 'Prices rose 10.5 percent in "March"' }), 'confirmed');
  eq(await status({ url: `${R}/hop`, quote: 'prices rose 10.5 percent' }), 'confirmed');
  eq(await status({ url: `${R}/a`, quote: 'where a < b. Plain paragraph' }), 'confirmed');
  eq(await status(`${R}/a`), 'reachable');
});
await check('sources: invented page, site and quote all fail; numbers are exact', async () => {
  eq(await status(`${R}/gone`), 'unreachable');
  eq(await status('https://invented.example.com/'), 'unreachable');
  eq(await status({ url: `${R}/a`, quote: 'Prices fell 40 percent' }), 'quote_not_found');
  eq(await status({ url: `${R}/a`, quote: 'Prices rose 105 percent' }), 'quote_not_found');
  eq((await src(`${R}/gone`)).structuredContent.valid, false);
});
await check('sources: cannot-tell is needsReview, never a failure', async () => {
  const q = 'some words that are long enough';
  for (const u of ['/blocked', '/pdf', '/app', '/huge', '/loop']) eq(await status({ url: R + u, quote: q }), 'inconclusive', u);
  eq(await status('https://down.example.com/'), 'inconclusive', 'outage');
  eq(await status('https://throws.example.com/'), 'inconclusive', 'thrown error');
  eq(await status({ url: `${R}/a`, quote: 'hidden script words here' }), 'inconclusive', 'script only');
  const r = (await src(`${R}/blocked`)).structuredContent;
  eq(r.valid, true); eq(r.needsReview, true);
});
await check('sources: private, odd and own addresses are never fetched, even by redirect', async () => {
  seen.length = 0;
  for (const u of ['http://127.0.0.1/', 'http://2130706433/', 'http://[::1]/', 'http://localhost/', 'http://db.internal/', 'https://a.example.com:8443/', 'https://u:p@a.example.com/', 'ftp://a.example.com/', 'http://test/'])
    assert(['unreachable', 'inconclusive'].includes(await status(u)), u);
  eq(seen.length, 0, 'fetches');
  eq(await status(`${R}/ssrf`), 'inconclusive');
  assert(!seen.some((u) => u.includes('169.254')), 'followed redirect to metadata address');
});
await check('sources: page text never returned; limits enforced', async () => {
  const r = await src({ url: `${R}/a`, quote: 'Prices rose 10.5 percent' });
  assert(!/nothing in particular|hidden script/.test(JSON.stringify(r)), 'page content leaked');
  eq((await src(...Array(6).fill(`${R}/a`))).isError, true, 'six sources');
  eq((await src({ url: `${R}/a`, quote: 'a' })).isError, true, 'tiny quote');
});
await check('validate_work: sources_path fails work that cites an invented page', async () => {
  const s = { type: 'object', required: ['sources'], properties: { sources: { type: 'array', minItems: 1 } } };
  const run = async (u: string) => (await tool('validate_work', { schema: s, data: { sources: [u] }, sources_path: '$.sources' })).json.result.structuredContent;
  eq((await run(`${R}/gone`)).valid, false);
  eq((await run(`${R}/a`)).valid, true);
  eq((await tool('validate_work', { schema: s, data: { sources: ['x'] }, sources_path: '$.typo' })).json.result.isError, true);
});
await check('validate_work: rules that accept anything are refused, thin rules warned', async () => {
  for (const s of [{}, { description: 'x' }, { properties: { a: {} } }, { required: [] }, { anyOf: [{}, { type: 'string' }] }, { items: {} }]) {
    const r = await tool('validate_work', { schema: s, data: 1 });
    eq(r.json.result.isError, true, JSON.stringify(s));
    assert(/RULES_ACCEPT_ANYTHING/.test(r.text), 'code');
  }
  const thin = await tool('validate_work', { schema: { type: 'object' }, data: {} });
  eq(thin.json.result.structuredContent.warnings.length, 1);
});
await check('results: unsigned is never authentic; signed verifies; edits and foreign keys fail', async () => {
  const make = async () => (await tool('validate_work', { schema, data: { title: 'x' } })).json.result.structuredContent.signed;
  const ver = async (signed: any) => (await tool('verify_result', { signed })).json.result.structuredContent;
  const plain = await make();
  eq(plain.signature, null); eq((await ver(plain)).authentic, false);
  env.VERIFY_SIGNING_KEY = 'ab'.repeat(32);
  const good = await make();
  const ok = await ver(good); eq(ok.authentic, true); eq(ok.valid, true);
  eq((await ver({ ...good, result: { ...good.result, valid: false } })).authentic, false, 'edited');
  eq((await ver({ ...good, signature: { ...good.signature, value: '!!' } })).authentic, false, 'garbage');
  env.VERIFY_SIGNING_KEY = 'cd'.repeat(32);
  eq((await ver(good)).authentic, false, 'foreign key');
  eq((await call('GET', '/verify/key')).json.publicKey.length, 43);
  env.VERIFY_SIGNING_KEY = 'oops';
  const bad = await call('GET', '/verify/key'); eq(bad.status, 500); assert(!bad.text.includes('oops'), 'key leaked');
  delete env.VERIFY_SIGNING_KEY;
});
await check('limits: a 50-call batch cannot open more than 20 calls of pages', async () => {
  seen.length = 0;
  const msg = (i: number) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'check_sources', arguments: { sources: [`${R}/a`] } } });
  await call('POST', '/mcp-verify', Array.from({ length: 50 }, (_, i) => msg(i)), { 'CF-Connecting-IP': '203.0.113.9' });
  assert(seen.length <= 20, `opened ${seen.length}`); assert(seen.length > 0, 'opened none');
});
globalThis.fetch = realFetch;

await check('verify validation_info: shape + semantic example, no pricing/limits', async () => {
  const r = await tool('validation_info', {});
  eq(r.json.result.isError, false);
  const sc = r.json.result.structuredContent;
  assert(sc.body && sc.semanticExample && sc.sourceStatuses, 'shape + example');
  assert(!('pricing' in sc), 'no pricing');
  assert(!/escrow|fund release/i.test(JSON.stringify(sc)), 'no escrow wording');
});

await check('verify: payment tools do not exist on this endpoint', async () => {
  for (const name of ['create_deal', 'settle_deal', 'release_deal', 'refund_deal', 'get_fees_quote', 'health', 'discover']) {
    const r = await tool(name, {});
    eq(r.json.error?.code, -32602, `${name} must be unknown tool`);
  }
});

await check('verify: ping, notification 202, GET 405, foreign origin 403', async () => {
  eq(JSON.stringify((await rpc('ping')).json.result), '{}');
  eq((await call('POST', '/mcp-verify', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  eq((await call('GET', '/mcp-verify')).status, 405);
  eq((await call('POST', '/mcp-verify', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' })).status, 403);
});

await check('full /mcp unchanged: 13 tools incl. payment tools, paylane identity', async () => {
  const init = await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  eq(init.json.result.serverInfo.name, 'paylane');
  const r = await call('POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  eq(r.json.result.tools.length, 13);
  const names = r.json.result.tools.map((t: any) => t.name);
  for (const n of ['create_deal', 'settle_deal', 'get_fees_quote']) assert(names.includes(n), `${n} still on /mcp`);
});

await check('discovery: agent.json + openapi name /mcp-verify', async () => {
  const a = await call('GET', '/.well-known/agent.json');
  assert(String(a.json.endpoints.mcpVerify).includes('/mcp-verify'), 'agent.json mcpVerify');
  assert(String(a.json.endpoints.mcp).includes('/mcp'), 'agent.json mcp intact');
  const o = await call('GET', '/openapi.json');
  assert(o.json.paths['/mcp-verify']?.post, 'openapi /mcp-verify');
  assert(o.json.paths['/mcp']?.post, 'openapi /mcp intact');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
