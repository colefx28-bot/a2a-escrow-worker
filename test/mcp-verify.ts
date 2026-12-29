// Paylane Verify suite (2026-12-28) — POST /mcp-verify read-only MCP.
// Run: npx tsx test/mcp-verify.ts
// Covers: initialize identity/instructions, tools/list is exactly the
// 3 read-only tools with titles+annotations and no payment wording,
// validate_work / verify_receipt / validation_info round-trips with
// pricing stripped, payment tools are unknown on this endpoint, and
// the full /mcp endpoint still lists its 13 tools (additive only).
declare const process: { exit(code: number): never };
import app from '../src/index';
import { buildReceipt } from '../src/utils/receipt';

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

await check('verify tools/list: exactly 3 read-only tools, titles+annotations, no payment wording', async () => {
  const r = await rpc('tools/list');
  const tools = r.json.result.tools;
  eq(JSON.stringify(tools.map((t: any) => t.name).sort()),
     JSON.stringify(['validate_work', 'validation_info', 'verify_receipt']));
  for (const t of tools) {
    assert(t.title && t.description && t.description.length >= 60, `${t.name}: weak title/description`);
    const a = t.annotations;
    assert(a && a.title === t.title, `${t.name}: annotation title`);
    eq(a.readOnlyHint, true, `${t.name} readOnlyHint`);
    eq(a.destructiveHint, false, `${t.name} destructiveHint`);
    eq(a.idempotentHint, true, `${t.name} idempotentHint`);
    eq(a.openWorldHint, false, `${t.name} openWorldHint`);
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
  assert(/^0x[0-9a-f]{64}$/.test(ok.json.result.structuredContent.schemaHash), 'schemaHash');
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
  assert(sem.json.result.structuredContent.semanticErrors.length >= 1, 'semanticErrors present');
});

await check('verify verify_receipt: hash ok, tamper detected, pricing stripped', async () => {
  const receipt: any = buildReceipt(
    { dealId: '0x' + '11'.repeat(32), mode: 'instant', payer: '0x' + 'aa'.repeat(20), payee: '0x' + 'bb'.repeat(20), amountRaw: '1000000', expectedSchema: schema, deliverableHash: '0x' + '22'.repeat(32), settlementTxHash: '0x' + '33'.repeat(32) },
    { chainId: 8453, vault: env.VAULT_ADDRESS, origin: 'http://test' });
  const ok = await tool('verify_receipt', { receipt });
  eq(ok.json.result.isError, false);
  eq(ok.json.result.structuredContent.hashOk, true);
  assert(!('pricing' in ok.json.result.structuredContent), 'pricing must be stripped');
  const bad = await tool('verify_receipt', { receipt: { ...receipt, amountUsdc: '999.000000' } });
  eq(bad.json.result.structuredContent.hashOk, false);
});

await check('verify validation_info: shape + semantic example, no pricing/limits', async () => {
  const r = await tool('validation_info', {});
  eq(r.json.result.isError, false);
  const sc = r.json.result.structuredContent;
  assert(sc.body && sc.semantic && sc.semantic.example, 'shape + example');
  assert(!('pricing' in sc) && !('limits' in sc), 'pricing/limits stripped');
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
