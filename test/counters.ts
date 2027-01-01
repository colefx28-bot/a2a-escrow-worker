// KV cost must not grow with history, and reconcile must not list KV.
// Run: npx tsx test/counters.ts
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeAbiParameters } from 'viem';
import app from '../src/index';
import { reconcilePendingConfirmations } from '../src/reconcile';
import { IdempotencyDO } from '../src/IdempotencyDO';
import { canonicalHash } from '../src/utils/canonical';
import { deskAuthorizeMessage, deskDeliverMessage, deskWorkMessage } from '../src/utils/desk';

const kv = new Map<string, string>();
let kvPutFails: (key: string) => boolean = () => false;
// Real KV may serve an old value for up to ~60s after a write.
const stale = new Map<string, string>();
const ops = { get: 0, list: 0 };
const KV: any = {
  get: async (k: string) => (ops.get++, stale.has(k) ? stale.get(k)! : kv.get(k) ?? null),
  put: async (k: string, v: string) => { if (kvPutFails(k)) throw new Error('KV put limit exceeded'); kv.set(k, v); },
  delete: async (k: string) => { kv.delete(k); },
  list: async (o: any = {}) => (ops.list++, { keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? '')).map((name) => ({ name })), list_complete: true })
};
function memState(): any {
  const m = new Map<string, any>();
  return { storage: {
    get: async (k: string) => structuredClone(m.get(k)), put: async (k: string, v: any) => { m.set(k, structuredClone(v)); },
    delete: async (k: string) => m.delete(k), setAlarm: async () => {}, deleteAlarm: async () => {},
    list: async (o: any = {}) => new Map([...m].filter(([k]) => k.startsWith(o.prefix ?? '')))
  } };
}
const locks = new Map<string, IdempotencyDO>();
const ns = (fetchFor: (id: string) => any): any => ({ idFromName: (n: string) => n, get: (id: string) => ({ fetch: fetchFor(id) }) });
let calls: any[] = [];
const OK = { ok: true, txHash: `0x${'ab'.repeat(32)}` };
const TIMEOUT = { ok: false, txHash: `0x${'cd'.repeat(32)}`, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' };
let reply: (b: any) => any = () => OK;
const env: any = {
  IDEMPOTENCY_DO: ns((id) => (u: string, i: any) => {
    if (!locks.has(id)) locks.set(id, new IdempotencyDO(memState()));
    return locks.get(id)!.fetch(new Request(u, i));
  }),
  RELAYER_QUEUE: ns(() => async (_: string, i: any) => {
    const b = JSON.parse(i.body); calls.push(b); await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify(reply(b)));
  }),
  DEAL_EXPIRY: ns(() => async () => new Response('{}')),
  DEALS_KV: KV, VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d', DESK_ENABLED: '1'
};
const call = async (method: string, path: string, body?: unknown) => {
  const r = await app.fetch(new Request(`https://test${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: r.status, json: (await r.json()) as any };
};
const buyer = privateKeyToAccount(generatePrivateKey());
const provider = privateKeyToAccount(generatePrivateKey());
const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const WORK = { answer: 'real work' };
const create = async (mode = 'held') => {
  reply = () => OK; kvPutFails = () => false; calls = []; stale.clear();
  // Fresh volume DO per deal, so the $500 daily cap never masks a result.
  locks.delete('daily-volume:v1');
  return (await call('POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '2000000', mode, expectedSchema: SCHEMA })).json;
};
const signed = async (d: any, over: any = {}) => {
  const intent = { ...d.sign.dealIntent.message, ...over };
  return { intent, signature: await buyer.signTypedData({ ...d.sign.dealIntent, message: intent } as any) };
};
const consent = async (d: any) => ({ deskAuthorization: await buyer.signMessage({ message: deskAuthorizeMessage(d.dealId, stored(d.dealId).rulesHash, stored(d.dealId).verifyRequired === true) }) });
const fund = async (d: any, over?: any) => call('POST', `/deals/${d.dealId}/desk/fund`, { ...(await signed(d, over)), ...(await consent(d)) });
const deliver = async (id: string, w: unknown) =>
  call('POST', `/deals/${id}/desk/deliver`, { deliverablePayload: w, providerSignature: await provider.signMessage({ message: deskDeliverMessage(id, canonicalHash(w as any)) }) });
const collect = async (id: string) =>
  call('POST', `/deals/${id}/desk/work`, { buyerSignature: await buyer.signMessage({ message: deskWorkMessage(id) }) });
const sent = (fn: string) => calls.filter((c) => c.fn === fn).length;
const stored = (id: string) => JSON.parse(kv.get(`deal:${id}`)!);

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`  PASS ${name}`); } catch (e: any) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
}
const must = (c: unknown, m: string) => { if (!c) throw new Error(m); };

// Reconcile against a chain with no receipts, where the vault reports `status`.
async function reconcileWithVaultStatus(status: number) {
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (_: any, i: any) => {
    const q = JSON.parse(i.body);
    const one = (x: any) => ({ jsonrpc: '2.0', id: x.id, result: x.method === 'eth_call' ? encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint64' }, { type: 'uint8' }], [buyer.address, provider.address, 2000000n, 1n, status]) : null });
    return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)), { headers: { 'content-type': 'application/json' } });
  };
  try { await reconcilePendingConfirmations(env); } finally { globalThis.fetch = realFetch; }
}
const cost = async (fn: () => Promise<unknown>) => { ops.get = ops.list = 0; await fn(); return { ...ops }; };
function history(n: number) {
  for (let i = 0; i < n; i++) {
    const id = `0x${i.toString(16).padStart(64, '0')}`;
    kv.set(`deal:${id}`, JSON.stringify({ dealId: id, status: 'released', mode: 'held', amountRaw: '1000000', createdAt: Math.floor(Date.now() / 1000), expirySeconds: 3600 }));
    kv.set(`revenue:${id}`, JSON.stringify({ dealId: id, amountRaw: '1000000', feeRaw: '1', feeSinkShare: '1', referrerShare: '0', settledAt: Math.floor(Date.now() / 1000), mode: 'held', payer: '0x1', payee: '0x2' }));
  }
}
await check('create, fund and deliver never list KV, and cost the same with 1,000 past deals', async () => {
  const run = async () => { let d: any; return {
    create: await cost(async () => { d = await create(); }), fund: await cost(() => fund(d)), deliver: await cost(() => deliver(d.dealId, WORK)) }; };
  const empty = await run(); history(1000); const full = await run();
  console.log('       KV ops', JSON.stringify(full));
  must(JSON.stringify(empty) === JSON.stringify(full), `grew: ${JSON.stringify(empty)} -> ${JSON.stringify(full)}`);
  must(Object.values(full).every((o) => o.list === 0), 'uses KV list');
});
await check('one deal\'s revenue reads only its own record', async () => {
  const c = await cost(() => call('GET', `/revenue/0x${'0'.repeat(64)}`)); must(c.get <= 2, `${c.get} reads`);
});
await check('idle reconcile touches KV zero times; the hourly full scan still lists', async () => {
  locks.delete('pending:v1');
  const idle = await cost(() => reconcilePendingConfirmations(env)); must(idle.get + idle.list === 0, JSON.stringify(idle));
  const full = await cost(() => reconcilePendingConfirmations(env, { fullScan: true })); must(full.list >= 1, 'no full scan');
});
await check('a pending deal is indexed, resolved without a KV list, then dropped from the index', async () => {
  const d = await create(); reply = (b) => (b.fn === 'fund' ? TIMEOUT : OK); await fund(d);
  kv.set(`deal:${d.dealId}`, JSON.stringify({ ...stored(d.dealId), pendingSince: 1 }));
  const c = await cost(() => reconcileWithVaultStatus(1)); must(c.list === 0 && stored(d.dealId).status === 'funded', `${JSON.stringify(c)} ${stored(d.dealId).status}`);
  const index = async () => ((await (await env.IDEMPOTENCY_DO.get('pending:v1').fetch('https://i/pending-list', { method: 'POST', body: '{}' })).json()) as any).pending.length;
  await reconcileWithVaultStatus(1); must((await index()) === 1, 'dropped while KV may still be stale');
  const realNow = Date.now; Date.now = () => realNow() + 301_000; try { await reconcileWithVaultStatus(1); } finally { Date.now = realNow; }
  must((await index()) === 0, 'never dropped');
});
await check('counter unavailable: funding fails closed', async () => {
  const d = await create(); const real = env.IDEMPOTENCY_DO;
  env.IDEMPOTENCY_DO = { idFromName: (n: string) => n, get: (id: string) => id.startsWith('daily-volume') ? { fetch: async () => new Response('{}', { status: 500 }) } : real.get(id) };
  try { must((await fund(d)).status !== 200 && sent('fund') === 0, 'funded without a cap check'); } finally { env.IDEMPOTENCY_DO = real; }
});
console.log(failed ? `${failed} FAILED` : 'all passed'); process.exit(failed ? 1 : 0);
