// A2A interface suite (2026-12-28, a2acards #179) — run: npm run test:a2a
// Covers HTTP+JSON POST /message:send + GET /tasks/{id} and JSON-RPC
// SendMessage/GetTask at POST /a2a (and /), mapped onto the real
// /deals + /validate routes. In-process, mocked KV/DOs, no network:
// deal creation is pre-registration only (no funds, no chain calls).
declare const process: { exit(code: number): never };
import app from '../src/index';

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

async function call(method: string, path: string, body?: unknown, rawBody?: string) {
  const res = await app.fetch(
    new Request(`https://test${path}`, {
      method,
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
      headers: { 'Content-Type': 'application/json' }
    }),
    env
  );
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, json, text };
}

let passed = 0, failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (err: any) { failed++; console.log(`  FAIL ${name}: ${err.message}`); }
}
function eq(actual: unknown, expected: unknown, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function ok(cond: unknown, what: string) {
  if (!cond) throw new Error(what);
}

const PAYER = '0x1111111111111111111111111111111111111111';
const PAYEE = '0x2222222222222222222222222222222222222222';
const SCHEMA = { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] };
const msg = (parts: any[], extra: any = {}) => ({
  message: { messageId: 'm-1', role: 'user', parts, ...extra }
});
const dealData = { payer: PAYER, payee: PAYEE, amountRaw: '1000000', expectedSchema: SCHEMA };

let dealId = '';

await check('message:send plain text -> agent Message naming required fields, no task fabricated', async () => {
  const r = await call('POST', '/message:send', msg([{ kind: 'text', text: 'hello, what can you do?' }]));
  eq(r.status, 200, 'status');
  eq(r.json.kind, undefined, 'no kind');
  eq(r.json.message.role, 'ROLE_AGENT', 'role');
  const text = r.json.message.parts.find((p: any) => p.text !== undefined)?.text ?? '';
  ok(text.includes('payer') && text.includes('expectedSchema'), 'names required fields');
  ok(text.includes('no funds move'), 'honest about funds');
  const data = r.json.message.parts.find((p: any) => p.data !== undefined)?.data;
  eq(JSON.stringify(data.actions.createDeal.requiredDataFields), JSON.stringify(['payer', 'payee', 'amountRaw', 'expectedSchema']), 'required fields data');
});

await check('message:send partial deal fields -> Message naming the missing ones', async () => {
  const r = await call('POST', '/message:send', msg([{ kind: 'data', data: { payer: PAYER, amountRaw: '5' } }]));
  eq(r.status, 200, 'status');
  eq(r.json.kind, undefined, 'no kind');
  const data = r.json.message.parts.find((p: any) => p.data !== undefined)?.data;
  eq(JSON.stringify(data.missingFields), JSON.stringify(['payee', 'expectedSchema']), 'missing fields');
});

await check('message:send complete deal data -> Task id=dealId TASK_STATE_INPUT_REQUIRED, deal really stored', async () => {
  const r = await call('POST', '/message:send', msg([{ kind: 'data', data: dealData }]));
  eq(r.status, 200, 'status');
  eq(r.json.kind, undefined, 'no kind');
  ok(/^0x[0-9a-f]{64}$/.test(r.json.task.id), 'task id is dealId');
  dealId = r.json.task.id;
  eq(r.json.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'state');
  ok(r.json.task.status.message.parts[0].text.includes('no funds have moved'), 'honest state note');
  const artifact = r.json.task.artifacts?.[0];
  eq(artifact.name, 'paylane-deal', 'artifact');
  eq(artifact.parts[0].data.dealId, dealId, 'artifact deal');
  eq(artifact.parts[0].data.status, 'created', 'deal status created');
  ok(JSON.stringify(artifact.parts[1].data.nextSteps).includes('/v2/x402/settle'), 'next steps name settle');
  ok(kvMap.has(`deal:${dealId}`), 'deal persisted in KV');
});

await check('GET /tasks/{dealId} -> same task; /v1 alias works', async () => {
  const r = await call('GET', `/tasks/${dealId}`);
  eq(r.status, 200, 'status');
  eq(r.json.kind, undefined, 'no kind');
  eq(r.json.id, dealId, 'id');
  eq(r.json.status.state, 'TASK_STATE_INPUT_REQUIRED', 'state');
  const v1 = await call('GET', `/v1/tasks/${dealId}`);
  eq(v1.status, 200, 'v1 status');
  eq(v1.json.id, dealId, 'v1 id');
});

await check('GET /tasks/{unknown} -> 404 TaskNotFound -32001 (deal-shaped and not)', async () => {
  for (const id of ['nope', '0x' + 'ab'.repeat(32)]) {
    const r = await call('GET', `/tasks/${id}`);
    eq(r.status, 404, `status ${id}`);
    eq(r.json.error.code, -32001, `code ${id}`);
    eq(r.json.error.data.type, 'TaskNotFoundError', 'type');
  }
});

await check('message:send validate action -> real verdict Message (valid + invalid)', async () => {
  const good = await call('POST', '/message:send', msg([{ kind: 'data', data: { action: 'validate', schema: SCHEMA, data: { done: true } } }]));
  eq(good.status, 200, 'status');
  eq(good.json.kind, undefined, 'no kind');
  eq(good.json.message.parts.find((p: any) => p.data !== undefined).data.valid, true, 'valid');
  const bad = await call('POST', '/message:send', msg([{ kind: 'data', data: { action: 'validate', schema: SCHEMA, data: { done: 'yes' } } }]));
  eq(bad.json.message.parts.find((p: any) => p.data !== undefined).data.valid, false, 'invalid');
});

await check('message:send invalid deal (self-deal) -> -32602, no deal created', async () => {
  const before = [...kvMap.keys()].filter((k) => k.startsWith('deal:')).length;
  const r = await call('POST', '/message:send', msg([{ kind: 'data', data: { ...dealData, payee: PAYER } }]));
  eq(r.status, 400, 'status');
  eq(r.json.error.code, -32602, 'code');
  eq(r.json.error.data.upstream.error, 'INVALID_PARTY_ADDRESSES', 'upstream error preserved');
  eq([...kvMap.keys()].filter((k) => k.startsWith('deal:')).length, before, 'no new deal');
});

await check('message:send malformed JSON -> -32700; missing message -> -32602', async () => {
  const bad = await call('POST', '/message:send', undefined, '{nope');
  eq(bad.status, 400, 'parse status');
  eq(bad.json.error.code, -32700, 'parse code');
  const empty = await call('POST', '/message:send', {});
  eq(empty.status, 400, 'empty status');
  eq(empty.json.error.code, -32602, 'empty code');
});

await check('JSON-RPC SendMessage + GetTask at /a2a; aliases message/send + tasks/get', async () => {
  const send = await call('POST', '/a2a', {
    jsonrpc: '2.0', id: 1, method: 'SendMessage',
    params: msg([{ kind: 'data', data: { ...dealData, amountRaw: '2000000', mode: 'held' } }])
  });
  eq(send.status, 200, 'status');
  eq(send.json.id, 1, 'rpc id');
  eq(send.json.result.kind, undefined, 'no kind'); ok(send.json.result.task.id, 'task id');
  eq(send.json.result.task.status.state, 'TASK_STATE_INPUT_REQUIRED', 'state');
  const heldId = send.json.result.task.id;
  const get = await call('POST', '/a2a', { jsonrpc: '2.0', id: 'g', method: 'GetTask', params: { id: heldId } });
  eq(get.json.result.id, heldId, 'get id');
  const alias = await call('POST', '/a2a', { jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: dealId } });
  eq(alias.json.result.id, dealId, 'alias get');
  const aliasSend = await call('POST', '/', {
    jsonrpc: '2.0', id: 3, method: 'message/send',
    params: msg([{ kind: 'text', text: 'hi' }])
  });
  eq(aliasSend.json.result.message.role, 'ROLE_AGENT', 'root rpc message/send');
});

await check('JSON-RPC errors: unknown task -32001, cancel/list/stream -32004, push -32003, unknown method -32601', async () => {
  const cases: Array<[string, any, number]> = [
    ['GetTask', { id: 'missing' }, -32001],
    ['CancelTask', { id: dealId }, -32004],
    ['ListTasks', {}, -32004],
    ['SendStreamingMessage', msg([{ kind: 'text', text: 'x' }]), -32004],
    ['CreateTaskPushNotificationConfig', {}, -32003],
    ['GetExtendedAgentCard', {}, -32004],
    ['BogusMethod', {}, -32601]
  ];
  for (const [method, params, code] of cases) {
    const r = await call('POST', '/a2a', { jsonrpc: '2.0', id: method, method, params });
    eq(r.json.error?.code, code, `${method} code`);
    eq(r.json.id, method, `${method} id echoed`);
  }
});

await check('HTTP cancel/list -> -32004 UnsupportedOperation', async () => {
  const cancel = await call('POST', `/tasks/${dealId}:cancel`, {});
  eq(cancel.json.error?.code, -32004, 'cancel code');
  const list = await call('GET', '/tasks');
  eq(list.json.error?.code, -32004, 'list code');
});

await check('message addressed to existing taskId reports its state', async () => {
  const r = await call('POST', '/message:send', msg([{ kind: 'text', text: 'status?' }], { taskId: dealId }));
  eq(r.json.kind, undefined, 'no kind');
  eq(r.json.task.id, dealId, 'id');
});

await check('agent card declares both bindings truthfully; openapi + agent.json list A2A', async () => {
  const card = await call('GET', '/.well-known/agent-card.json');
  const ifaces = card.json.supportedInterfaces;
  eq(ifaces[0].protocolBinding, 'HTTP+JSON', 'http binding first');
  ok(ifaces.some((i: any) => i.protocolBinding === 'JSONRPC' && i.url.endsWith('/a2a')), 'jsonrpc binding declared');
  ok(card.json.description.includes('/message:send'), 'description names message:send');
  ok(!card.json.description.includes('not A2A'), 'no stale not-A2A claim');
  eq(card.json.capabilities.streaming, false, 'streaming false');
  const oa = await call('GET', '/openapi.json');
  ok(oa.json.paths['/message:send']?.post, 'openapi message:send');
  ok(oa.json.paths['/tasks/{taskId}']?.get, 'openapi tasks');
  ok(oa.json.paths['/a2a']?.post, 'openapi a2a');
  ok(oa.json.paths['/validate']?.post && oa.json.paths['/validate']?.get, 'openapi validate');
  ok(oa.json.paths['/receipts/verify']?.post, 'openapi receipts verify');
  ok(oa.json.paths['/.well-known/agent-card.json']?.get, 'openapi agent card');
  ok(oa.json.paths['/message:stream']?.post, 'openapi stream');
  ok(card.json.description.toLowerCase().includes('unaudited'), 'card unaudited');
  eq(card.json.provider.organization, 'Low Level Logic Labs LLC', 'card LLC');
  const stream = await call('POST', '/message:stream', msg([{ text: 'x' }]));
  eq(stream.json.error?.code, -32004, 'stream -32004');
  const aj = await call('GET', '/.well-known/agent.json');
  ok(String(aj.json.endpoints.a2aMessageSend).includes('/message:send'), 'agent.json a2a endpoint');
});

console.log(`\na2a: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
