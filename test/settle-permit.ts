// Settle permit regressions: POST /v2/x402/settle must honor body.permit.
// Real app + real IdempotencyDO, mock relayer, stubbed RPC reads, no
// network, no real money. Desk is DISABLED in this env on purpose: the
// Sepolia practice run (2026-12-31) settled with the desk off, and the
// buyer's permit was silently ignored by this route — funding only
// worked while a manual approve's allowance lasted, then fund()
// reverted on-chain (RESULTS.md, settle permit finding).
// Run: npx tsx test/settle-permit.ts
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import app from '../src/index';
import { IdempotencyDO } from '../src/IdempotencyDO';
import { PERMIT_TYPES, permitDomain } from '../src/utils/desk';

const kv = new Map<string, string>();
const KV: any = {
  get: async (k: string) => kv.get(k) ?? null,
  put: async (k: string, v: string) => { kv.set(k, v); },
  delete: async (k: string) => { kv.delete(k); },
  list: async (o: any = {}) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? '')).map((name) => ({ name })), list_complete: true })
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
let reply: (b: any) => any = () => OK;
const VAULT = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const env: any = {
  IDEMPOTENCY_DO: ns((id) => (u: string, i: any) => {
    if (!locks.has(id)) locks.set(id, new IdempotencyDO(memState()));
    return locks.get(id)!.fetch(new Request(u, i));
  }),
  RELAYER_QUEUE: ns(() => async (_: string, i: any) => {
    const b = JSON.parse(i.body); calls.push(b); await new Promise((r) => setTimeout(r, 5));
    return new Response(JSON.stringify(reply(b)));
  }),
  DEAL_EXPIRY: ns(() => async () => new Response('{}')),
  DEALS_KV: KV, VAULT_ADDRESS: VAULT, DESK_ENABLED: '0'
};
const call = async (method: string, path: string, body?: unknown) => {
  const r = await app.fetch(new Request(`https://test${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: r.status, json: (await r.json()) as any };
};
const buyer = privateKeyToAccount(generatePrivateKey());
const provider = privateKeyToAccount(generatePrivateKey());
const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const WORK = { answer: 'real work' };
const sent = () => calls.map((c) => c.fn);
const stored = (id: string) => JSON.parse(kv.get(`deal:${id}`)!);

// USDC read stubs (same pattern as test/desk-routes-2.ts): allowance,
// balance and permit nonce are answered by selector; the values are
// per-test state.
let allowanceNow = 0n;
let balanceNow = 1000000n;
async function withRpc<T>(fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (_: any, i: any) => {
    const q = JSON.parse(i.body);
    const one = (x: any) => {
      const data = x?.params?.[0]?.data ?? '0x';
      const sel = typeof data === 'string' ? data.slice(0, 10) : '0x';
      const v = sel === '0xdd62ed3e' ? allowanceNow : sel === '0x7ecebe00' ? 0n : balanceNow;
      return { jsonrpc: '2.0', id: x?.id ?? 1, result: `0x${v.toString(16).padStart(64, '0')}` };
    };
    return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)), { headers: { 'content-type': 'application/json' } });
  };
  try { return await fn(); } finally { globalThis.fetch = realFetch; }
}

const create = async (mode = 'held') => {
  reply = () => OK; calls = [];
  locks.delete('daily-volume:v1'); // fresh volume DO per deal
  return (await call('POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode, expectedSchema: SCHEMA })).json;
};
const signed = async (d: any) => {
  const intent = { ...d.sign.dealIntent.message };
  return { intent, signature: await buyer.signTypedData({ ...d.sign.dealIntent, message: intent } as any) };
};
const permitFor = async (d: any, signer = buyer) => {
  const deadline = d.sign.dealIntent.message.expiry;
  const signature = await signer.signTypedData({
    domain: permitDomain(8453, USDC), types: PERMIT_TYPES, primaryType: 'Permit',
    message: { owner: buyer.address, spender: VAULT, value: 1000000n, nonce: 0n, deadline: BigInt(deadline) }
  } as any);
  return { deadline, nonce: '0', signature };
};
const settle = async (d: any, permit?: any, extra: any = {}) => {
  const s = await signed(d);
  return withRpc(() => call('POST', '/v2/x402/settle', { dealId: d.dealId, ...s, ...(permit ? { permit } : {}), ...extra }));
};

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`  PASS ${name}`); } catch (e: any) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
}
const must = (c: unknown, m: string) => { if (!c) throw new Error(m); };

await check('S1 held settle with permit and NO standing allowance submits permit BEFORE fund', async () => {
  allowanceNow = 0n; const d = await create('held');
  const r = await settle(d, await permitFor(d));
  must(r.status === 200 && r.json.x402Status === 'FUNDED_PENDING_RELEASE', `HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
  must(JSON.stringify(sent()) === JSON.stringify(['permit', 'fund']), `relayer calls: ${sent()}`);
  const p = calls[0].params;
  must(p.owner.toLowerCase() === buyer.address.toLowerCase() && p.spender.toLowerCase() === VAULT.toLowerCase() && String(p.value) === '1000000', `permit params: ${JSON.stringify(p).slice(0, 160)}`);
  must(stored(d.dealId).permitTxHash === OK.txHash, 'permit tx hash not recorded on the deal');
});

await check('S2 instant settle with permit and NO standing allowance submits permit BEFORE fundAndSettle', async () => {
  allowanceNow = 0n; const d = await create('instant');
  const r = await settle(d, await permitFor(d), { deliverablePayload: WORK });
  must(r.status === 200 && r.json.x402Status === 'SETTLED', `HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
  must(JSON.stringify(sent()) === JSON.stringify(['permit', 'fundAndSettle']), `relayer calls: ${sent()}`);
});

await check('S3 settle with permit but sufficient standing allowance sends NO permit tx', async () => {
  allowanceNow = 1000000n; const d = await create('held');
  const r = await settle(d, await permitFor(d));
  must(r.status === 200, `HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
  must(JSON.stringify(sent()) === JSON.stringify(['fund']), `relayer calls: ${sent()}`);
});

await check('S4 an invalid permit fails the settle before any relayer call, and the deal can be retried', async () => {
  allowanceNow = 0n; const d = await create('held');
  const bad = await permitFor(d, provider); // signed by the wrong key
  const r = await settle(d, bad);
  must(r.status === 422 && r.json.reason === 'PERMIT_SIGNATURE_INVALID', `HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
  must(calls.length === 0, `relayer calls: ${sent()}`);
  const r2 = await settle(d, await permitFor(d));
  must(r2.status === 200 && JSON.stringify(sent()) === JSON.stringify(['permit', 'fund']), `retry: HTTP ${r2.status}, calls ${sent()}`);
});

await check('S5 settle with NO permit keeps the legacy path: fund is attempted directly', async () => {
  allowanceNow = 0n; const d = await create('held');
  reply = (b) => (b.fn === 'fund' ? { ok: false, error: 'TX_REVERTED_ON_CHAIN' } : OK);
  const r = await settle(d);
  must(r.status === 500 && r.json.reason === 'ON_CHAIN_REVERT', `HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
  must(JSON.stringify(sent()) === JSON.stringify(['fund']), `relayer calls: ${sent()}`);
});

await check('S6 fund right after a permit survives an RPC node that has not seen the permit yet', async () => {
  allowanceNow = 0n; const d = await create('held');
  let n = 0; reply = (b) => (b.fn === 'fund' && ++n === 1 ? { ok: false, error: 'TX_REVERTED_ON_CHAIN' } : OK);
  const r = await settle(d, await permitFor(d));
  must(r.status === 200, `HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
  must(JSON.stringify(sent()) === JSON.stringify(['permit', 'fund', 'fund']), `relayer calls: ${sent()}`);
});

// Look-alike deals: a signature is only good for the deal it names.
const WEAK = { type: 'object', required: ['x'], properties: { x: { type: 'number' } } };
for (const mode of ['instant', 'held']) {
  await check(`L1 ${mode}: a signature for one deal is refused on a look-alike deal with weaker rules`, async () => {
    allowanceNow = 1000000n;
    const real = await create(mode); const s = await signed(real);
    const fake = (await call('POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode, expectedSchema: WEAK })).json;
    const r = await withRpc(() => call('POST', '/v2/x402/settle', { dealId: fake.dealId, ...s, deliverablePayload: { x: 1 } }));
    must(r.status === 422 && r.json.reason === 'INTENT_NONCE_MUST_BE_DEAL_ID', `HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
    must(calls.length === 0, `relayer calls: ${sent()}`);
    const ok = await withRpc(() => call('POST', '/v2/x402/settle', { dealId: real.dealId, ...s, deliverablePayload: WORK }));
    must(ok.status === 200, `the real deal still settles: HTTP ${ok.status}`);
  });
}
await check('L2 a Verify-gated deal signature cannot fund an ungated look-alike', async () => {
  allowanceNow = 1000000n; calls = []; locks.delete('daily-volume:v1');
  const body = { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode: 'held', expectedSchema: SCHEMA };
  const gated = (await call('POST', '/deals', { ...body, verifyRequired: true })).json; const s = await signed(gated);
  const open = (await call('POST', '/deals', body)).json;
  const r = await withRpc(() => call('POST', '/v2/x402/settle', { dealId: open.dealId, ...s }));
  must(r.status === 422 && calls.length === 0, `HTTP ${r.status}, calls ${sent()}`);
});

console.log(failed === 0 ? 'SETTLE-PERMIT: ALL PASS' : `SETTLE-PERMIT: ${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
