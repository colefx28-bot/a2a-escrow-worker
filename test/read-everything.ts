// Read-everything suite (2026-12-27) — run: npm run test:read-everything
// Covers: remote MCP POST /mcp (initialize/tools/list/tools/call/ping,
// Origin validation, annotations), validation receipts, ERC-8004
// feedback file + giveFeedback calldata builder, discovery
// truth-ledger routes, CORS expose headers. In-process, mocked
// bindings, no network (ERC-8004 RPC routes are not called here —
// they need live Base RPC; builders are pure and tested directly).
declare const process: { exit(code: number): never };
import app from '../src/index';
import { canonicalHash, canonicalJson, stringHash } from '../src/utils/canonical';
import {
  buildGiveFeedbackCalldata,
  buildReceipt,
  parseFeedbackParams
} from '../src/utils/receipt';
import { decodeFunctionData, parseAbi } from 'viem';

const kvMap = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kvMap.get(k) ?? null,
  put: async (k: string, v: string) => { kvMap.set(k, v); },
  list: async () => ({ keys: [], list_complete: true })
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

const SETTLED_ID = '0x' + 'ab'.repeat(32);
const CREATED_ID = '0x' + 'cd'.repeat(32);
const schema = { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] };
const deliverable = { done: true };
kvMap.set(`deal:${SETTLED_ID}`, JSON.stringify({
  dealId: SETTLED_ID,
  payer: '0x1111111111111111111111111111111111111111',
  payee: '0x2222222222222222222222222222222222222222',
  amountRaw: '1000000',
  expectedSchema: schema,
  mode: 'instant',
  status: 'released',
  settlementTxHash: '0x' + 'ef'.repeat(32),
  deliverableHash: canonicalHash(deliverable),
  validatedAt: 1798000000,
  createdAt: 1797999000,
  expirySeconds: 3600,
  feeQuoteAtCreation: { feeRaw: '15000', netRaw: '985000', bpsCharged: 150 }
}));
kvMap.set(`deal:${CREATED_ID}`, JSON.stringify({
  dealId: CREATED_ID, payer: '0x1111111111111111111111111111111111111111',
  payee: '0x2222222222222222222222222222222222222222', amountRaw: '1000000',
  expectedSchema: schema, mode: 'instant', status: 'created', createdAt: 1797999000, expirySeconds: 3600
}));

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const req = new Request(`http://test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const res = await app.fetch(req, env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}
const rpc = (method: string, params?: unknown, id: unknown = 1) =>
  call('POST', '/mcp', { jsonrpc: '2.0', id, method, params });

let passed = 0, failed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (err: any) { failed++; failures.push(name); console.log(`  FAIL ${name}: ${err.message}`); }
}
function eq(a: any, b: any, msg = '') {
  if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function includes(h: string, n: string) { if (!h.includes(n)) throw new Error(`expected text to include ${JSON.stringify(n)}`); }

async function main_() {
  // --- MCP protocol ---------------------------------------------------
  await check('mcp initialize: negotiates version, serverInfo, instructions', async () => {
    const r = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    eq(r.status, 200);
    eq(r.json.result.protocolVersion, '2025-03-26');
    eq(r.json.result.serverInfo.name, 'paylane');
    includes(r.json.result.instructions, 'never signs');
    includes(r.json.result.instructions, 'NOT externally audited');
  });
  await check('mcp initialize: unknown version falls back to latest supported', async () => {
    const r = await rpc('initialize', { protocolVersion: '1999-01-01' });
    eq(r.json.result.protocolVersion, '2025-06-18');
  });
  await check('mcp ping + notification 202', async () => {
    const r = await rpc('ping');
    eq(JSON.stringify(r.json.result), '{}');
    const n = await call('POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
    eq(n.status, 202);
  });
  await check('mcp tools/list: 13 tools, annotations + param descriptions on all', async () => {
    const r = await rpc('tools/list');
    const tools = r.json.result.tools;
    eq(tools.length, 13);
    const names = tools.map((t: any) => t.name).sort();
    eq(JSON.stringify(names), JSON.stringify(['create_deal','discover','get_deal_status','get_fees_quote','get_provider_profile','get_provider_reputation','get_revenue','get_revenue_for_deal','health','refund_deal','release_deal','search_services','settle_deal']));
    for (const t of tools) {
      if (!t.title || !t.description || t.description.length < 60) throw new Error(`${t.name}: weak title/description`);
      const a = t.annotations;
      if (!a || typeof a.readOnlyHint !== 'boolean' || typeof a.destructiveHint !== 'boolean' ||
          typeof a.idempotentHint !== 'boolean' || typeof a.openWorldHint !== 'boolean' || !a.title) {
        throw new Error(`${t.name}: annotations incomplete`);
      }
      for (const [p, spec] of Object.entries<any>(t.inputSchema.properties ?? {})) {
        if (!spec.description) throw new Error(`${t.name}.${p}: missing parameter description`);
      }
    }
    const byName = Object.fromEntries(tools.map((t: any) => [t.name, t]));
    eq(byName.health.annotations.readOnlyHint, true);
    eq(byName.settle_deal.annotations.destructiveHint, true);
    eq(byName.settle_deal.annotations.readOnlyHint, false);
    eq(byName.create_deal.annotations.idempotentHint, false);
  });
  await check('mcp tools/call get_fees_quote: $1 instant = $0.015 fee (sub-$5 math)', async () => {
    const r = await rpc('tools/call', { name: 'get_fees_quote', arguments: { amount: '1000000' } });
    eq(r.json.result.isError, false);
    eq(r.json.result.structuredContent.feeUsdc, '0.015000');
    eq(r.json.result.content[0].type, 'text');
  });
  await check('mcp tools/call discover + get_deal_status round-trip', async () => {
    const d = await rpc('tools/call', { name: 'discover', arguments: {} });
    eq(d.json.result.structuredContent.name, 'Paylane');
    const g = await rpc('tools/call', { name: 'get_deal_status', arguments: { deal_id: SETTLED_ID } });
    eq(g.json.result.structuredContent.deal.status, 'released');
  });
  await check('mcp tools/call unknown tool + worker error isError', async () => {
    const u = await rpc('tools/call', { name: 'nope', arguments: {} });
    eq(u.json.error.code, -32602);
    const g = await rpc('tools/call', { name: 'get_deal_status', arguments: { deal_id: '0x' + '00'.repeat(32) } });
    eq(g.json.result.isError, true);
    eq(g.json.result.structuredContent.error, 'UNKNOWN_DEAL');
  });
  await check('mcp origin validation: foreign origin 403, same origin + no origin OK', async () => {
    const bad = await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' });
    eq(bad.status, 403);
    const same = await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'http://test' });
    eq(same.status, 200);
  });
  await check('mcp GET/DELETE 405 stateless; bad protocol header 400', async () => {
    eq((await call('GET', '/mcp')).status, 405);
    eq((await call('DELETE', '/mcp')).status, 405);
    const bad = await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'MCP-Protocol-Version': '1999-01-01' });
    eq(bad.status, 400);
  });

  // --- Receipt --------------------------------------------------------
  await check('receipt: settled deal shape + recomputable hashes', async () => {
    const r = await call('GET', `/deals/${SETTLED_ID}/receipt`);
    eq(r.status, 200);
    eq(r.json.schema, 'paylane.validation-receipt/v1');
    eq(r.json.result, 'validated-and-settled');
    eq(r.json.schemaHash, canonicalHash(schema));
    eq(r.json.deliverableHash, canonicalHash(deliverable));
    eq(r.json.amountRaw, '1000000');
    eq(r.json.amountUsdc, '1.000000');
    eq(r.json.txHash, '0x' + 'ef'.repeat(32));
    eq(r.json.signature, null);
    includes(r.json.signingNote, 'never used to sign receipts');
    const { receiptHash, ...rest } = r.json;
    eq(receiptHash, canonicalHash(rest), 'receiptHash recomputes');
  });
  await check('receipt: unsettled 409, unknown 404', async () => {
    eq((await call('GET', `/deals/${CREATED_ID}/receipt`)).status, 409);
    eq((await call('GET', `/deals/${'0x' + '00'.repeat(32)}/receipt`)).status, 404);
  });
  await check('canonical JSON: key order independent', () => {
    eq(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });

  // --- ERC-8004 feedback builders ------------------------------------
  await check('feedback file: canonical bytes, proofOfPayment, anchors', async () => {
    const r = await call('GET', `/erc8004/feedback/${SETTLED_ID}?value=100&valueDecimals=0&tag1=starred&tag2=schema-validated`);
    eq(r.status, 200);
    eq(r.text, canonicalJson(r.json), 'served bytes are canonical');
    eq(r.json.agentId, 1242894);
    eq(r.json.clientAddress, '0x1111111111111111111111111111111111111111');
    eq(r.json.proofOfPayment.txHash, '0x' + 'ef'.repeat(32));
    eq(r.json.proofOfPayment.chainId, 8453);
    eq(r.json.paylane.schemaHash, canonicalHash(schema));
    eq(r.json.paylane.deliverableHash, canonicalHash(deliverable));
  });
  await check('giveFeedback calldata: decodes, hash anchors file, builder-only', async () => {
    const r = await call('GET', `/erc8004/feedback/${SETTLED_ID}/calldata?value=100&tag1=starred`);
    eq(r.status, 200);
    eq(r.json.to, '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63');
    eq(r.json.value, '0');
    const abi = parseAbi(['function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)']);
    const decoded = decodeFunctionData({ abi, data: r.json.data });
    eq(decoded.functionName, 'giveFeedback');
    eq(decoded.args[0], 1242894n);
    eq(decoded.args[1], 100n);
    eq(decoded.args[7], stringHash(canonicalJson(r.json.feedbackFile)));
    includes(r.json.note, 'Unsigned calldata');
  });
  await check('feedback params validation + unsettled 409', async () => {
    eq((await call('GET', `/erc8004/feedback/${SETTLED_ID}?value=abc`)).status, 400);
    eq((await call('GET', `/erc8004/feedback/${SETTLED_ID}?valueDecimals=19`)).status, 400);
    eq((await call('GET', `/erc8004/feedback/${CREATED_ID}`)).status, 409);
    const p = parseFeedbackParams(new URLSearchParams('value=-5'));
    if ('error' in p) throw new Error('negative int128 value should parse');
  });

  // --- Discovery truth-ledger ----------------------------------------
  await check('llms-full.txt: comparison copy honest, no banned claims', async () => {
    const r = await call('GET', '/llms-full.txt');
    eq(r.status, 200);
    includes(r.text, 'Silence settles there. Schema settles here.');
    includes(r.text, 'without on-chain proof verification');
    includes(r.text, 'Above $5 their 1% is cheaper');
    includes(r.text, 'NOT externally audited');
    if (/milestone exclusiv/i.test(r.text) && !/never claim/i.test(r.text)) throw new Error('milestone exclusivity claim');
    if (/\baudited\b/i.test(r.text.replace(/NOT externally audited|not externally audited|Not externally audited/g, ''))) {
      throw new Error('unqualified audited claim');
    }
  });
  await check('sdk-manifest.json: truth ledger shape', async () => {
    const r = await call('GET', '/sdk-manifest.json');
    eq(r.status, 200);
    eq(r.json.audited, false);
    eq(r.json.fees.instantBps, 150);
    eq(r.json.caps.maxDealUsdc, '100.000000');
    eq(r.json.surfaces.mcpRemote.transport, 'streamable-http');
    eq(r.json.surfaces.x402.bazaarListed, false);
    eq(r.json.surfaces.erc8004.agentId, 1242894);
    if (!Array.isArray(r.json.limitations) || r.json.limitations.length < 5) throw new Error('limitations missing');
  });
  await check('.well-known/x402: v1 honest, no bazaar claim', async () => {
    const r = await call('GET', '/.well-known/x402');
    eq(r.json.x402Version, 1);
    eq(r.json.resources[0].accepts[0].scheme, 'exact');
    eq(r.json.resources[0].accepts[0].network, 'base');
    includes(r.json.note, 'not live');
  });
  await check('openapi.json: 3.1 with core paths', async () => {
    const r = await call('GET', '/openapi.json');
    eq(r.json.openapi, '3.1.0');
    for (const p of ['/deals', '/deals/{dealId}/receipt', '/v2/x402/settle', '/mcp', '/erc8004/reputation']) {
      if (!r.json.paths[p]) throw new Error(`missing path ${p}`);
    }
  });
  await check('CORS: expose payment headers + preflight', async () => {
    const r = await call('GET', '/registry');
    eq(r.headers.get('access-control-allow-origin'), '*');
    includes(r.headers.get('access-control-expose-headers') ?? '', 'PAYMENT-REQUIRED');
    const pre = await call('OPTIONS', '/deals');
    eq(pre.status, 204);
    includes(pre.headers.get('access-control-allow-headers') ?? '', 'X-PAYMENT');
  });
  await check('agent.json advertises mcp + receipt + erc8004 endpoints', async () => {
    const r = await call('GET', '/.well-known/agent.json');
    includes(r.json.endpoints.mcp, '/mcp');
    includes(r.json.endpoints.dealReceipt, '/receipt');
    includes(r.json.endpoints.erc8004Reputation, '/erc8004/reputation');
  });
  await check('buildReceipt pure: held result label', () => {
    const deal = JSON.parse(kvMap.get(`deal:${SETTLED_ID}`)!);
    deal.mode = 'held'; deal.releaseTxHash = deal.settlementTxHash; delete deal.settlementTxHash;
    const receipt = buildReceipt(deal, { chainId: 8453, vault: env.VAULT_ADDRESS, origin: 'http://test' });
    eq(receipt.result, 'validated-and-released');
    const cd = buildGiveFeedbackCalldata(deal, { chainId: 8453, vault: env.VAULT_ADDRESS, origin: 'http://test' },
      { value: '1', valueDecimals: 0, tag1: 'paylane-deal', tag2: 'schema-validated' });
    eq(cd.chainId, 8453);
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}
main_().catch((err) => { console.error('read-everything suite crashed:', err); process.exit(1); });
