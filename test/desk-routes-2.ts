// Desk ROUTE regressions, round 2: real app + real IdempotencyDO, mock relayer, no network.
// Run: npx tsx test/desk-routes-2.ts   (each FAIL is a reproduced defect at 1b72230)
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeAbiParameters } from 'viem';
import app from '../src/index';
import { reconcilePendingConfirmations } from '../src/reconcile';
import { IdempotencyDO } from '../src/IdempotencyDO';
import { canonicalHash } from '../src/utils/canonical';
import { PERMIT_TYPES, permitDomain, deskAuthorizeMessage, deskDeliverMessage, deskWorkMessage } from '../src/utils/desk';

const kv = new Map<string, string>();
let kvPutFails: (key: string) => boolean = () => false;
// Real KV may serve an old value for up to ~60s after a write.
const stale = new Map<string, string>();
const KV: any = {
  get: async (k: string) => (stale.has(k) ? stale.get(k)! : kv.get(k) ?? null),
  put: async (k: string, v: string) => { if (kvPutFails(k)) throw new Error('KV put limit exceeded'); kv.set(k, v); },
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

const authorize = async (d: any) => call('POST', `/deals/${d.dealId}/desk/authorize`, { ...(await signed(d)), ...(await consent(d)) });
const healed = (id: string) => kv.set(`deal:${id}`, JSON.stringify({ ...stored(id), status: 'released' })); // reconcile's result

await check('G1 desk off: only DESK_TEST_BUYER deals get through', async () => {
  const d = await create(); env.DESK_ENABLED = '0';
  try {
    must((await fund(d)).status === 503, 'open with no test buyer');
    for (const bad of ['', '0x', provider.address]) { env.DESK_TEST_BUYER = bad; must((await fund(d)).status === 503, `open for test buyer "${bad}"`); }
    env.DESK_TEST_BUYER = buyer.address;
    must((await fund(d)).status === 200 && (await deliver(d.dealId, WORK)).status === 200 && (await collect(d.dealId)).status === 200, 'closed for the test buyer');
  } finally { env.DESK_ENABLED = '1'; delete env.DESK_TEST_BUYER; }
});
// --- Buyer consent -------------------------------------------------------
await check('E1a a leaked DealIntent alone is not desk consent', async () => {
  // Buyer signs for the buyer-approved flow; the provider posts it to the desk.
  const d = await create(); const leaked = await signed(d);
  await call('POST', `/deals/${d.dealId}/desk/fund`, leaked); await deliver(d.dealId, { answer: 'x' });
  must(sent('release') === 0, 'provider funded AND released using only the DealIntent signature');
});
await check('E1b an intent signed for one deal cannot pay a look-alike deal with weaker rules', async () => {
  const real = await create(); const leaked = await signed(real);
  const fake = (await call('POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '2000000', mode: 'held', expectedSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } })).json;
  must(fake.dealId, `look-alike not created: ${JSON.stringify(fake).slice(0, 120)}`);
  await call('POST', `/deals/${fake.dealId}/desk/fund`, leaked); await deliver(fake.dealId, { ok: true });
  must(sent('release') === 0, 'buyer signed for {answer:string}; provider was paid for {ok:true}');
});
// --- Work the buyer receives ---------------------------------------------
await check('E2 the collected work is the work that was verified and paid for', async () => {
  const d = await create(); await fund(d);
  const first = deliver(d.dealId, WORK); await new Promise((r) => setTimeout(r, 10));
  await Promise.all([first, deliver(d.dealId, { answer: 'swapped' })]);
  const w = (await collect(d.dealId)).json;
  must(canonicalHash(w.deliverablePayload) === w.deliverableHash, `paid for ${JSON.stringify(WORK)}, collected ${JSON.stringify(w.deliverablePayload)}`);
});
await check('E3 a stale KV read cannot reopen or rewrite a paid deal', async () => {
  const d = await create(); await fund(d); const old = kv.get(`deal:${d.dealId}`)!;
  await deliver(d.dealId, WORK); stale.set(`deal:${d.dealId}`, old); await deliver(d.dealId, { junk: 1 }); stale.clear();
  const s = stored(d.dealId); must(s.status === 'released' && s.verdict?.outcome === 'pass', `paid deal is now status "${s.status}", verdict "${s.verdict?.outcome}"`);
});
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
await check('E4b a crash right after funding is recovered from the vault', async () => {
  const d = await create(); let n = 0; kvPutFails = (k) => k === `deal:${d.dealId}` && ++n > 1; // attempt saved, result lost
  await fund(d); kvPutFails = () => false;
  kv.set(`deal:${d.dealId}`, JSON.stringify({ ...stored(d.dealId), pendingSince: 1 })); await reconcileWithVaultStatus(1);
  must(stored(d.dealId).status === 'funded', `status ${stored(d.dealId).status}`);
  must((await deliver(d.dealId, WORK)).status === 200, 'cannot deliver');
});
await check('E4c a reverted fund can be retried', async () => {
  const d = await create(); reply = (b) => (b.fn === 'fund' ? { ok: false, error: 'TX_REVERTED_ON_CHAIN' } : OK);
  await fund(d); reply = () => OK; const r = await fund(d); must(r.status === 200, `HTTP ${r.status} ${r.json.error}`);
});
await check('E6 a failed check can be corrected and re-delivered', async () => {
  const d = await create(); await fund(d); must((await deliver(d.dealId, { junk: 1 })).status === 422, 'junk accepted');
  must((await deliver(d.dealId, WORK)).status === 200, 'provider locked out');
});
await check('E4 funding is never lost if the record write fails afterwards', async () => {
  const d = await create(); kvPutFails = (k) => k === `deal:${d.dealId}`; await fund(d); kvPutFails = () => false;
  const s = stored(d.dealId); must(sent('fund') === 0 || s.status !== 'created', 'USDC is in the vault, but the deal still says "created" and reconcile skips it');
});
await check('E5 a dropped release never hands over unpaid work', async () => {
  const d = await create(); await fund(d); reply = (b) => (b.fn === 'release' ? TIMEOUT : OK);
  await deliver(d.dealId, WORK);
  kv.set(`deal:${d.dealId}`, JSON.stringify({ ...stored(d.dealId), pendingSince: 1 }));
  await reconcileWithVaultStatus(1);
  const s = stored(d.dealId).status; const w = await collect(d.dealId);
  must(s === 'funded' && w.status === 409, `USDC still in the vault, deal marked "${s}", buyer collect -> HTTP ${w.status}`);
  reply = () => OK; must((await deliver(d.dealId, WORK)).status === 200, 'provider cannot re-deliver');
});
// Fund with a real signed permit; `allowance` answers the USDC allowance read.
async function fundWithPermit(d: any, allowance: () => bigint) {
  const usdc = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'; const deadline = d.sign.dealIntent.message.expiry;
  const signature = await buyer.signTypedData({ domain: permitDomain(8453, usdc), types: PERMIT_TYPES, primaryType: 'Permit', message: { owner: buyer.address, spender: env.VAULT_ADDRESS, value: 2000000n, nonce: 0n, deadline: BigInt(deadline) } });
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (_: any, i: any) => {
    const sel = JSON.parse(i.body).params[0].data.slice(0, 10);
    const v = sel === '0xdd62ed3e' ? allowance() : 2000000n; // else: balanceOf
    return new Response(JSON.stringify({ result: `0x${v.toString(16).padStart(64, '0')}` }));
  };
  try { return await call('POST', `/deals/${d.dealId}/desk/fund`, { ...(await signed(d)), ...(await consent(d)), permit: { deadline, nonce: '0', signature } }); }
  finally { globalThis.fetch = realFetch; }
}
const LAG = { ok: false, error: 'TX_REVERTED_ON_CHAIN' }; // simulation failed: no txHash
await check('P1 fund survives an RPC node that has not seen the permit yet', async () => {
  const d = await create(); let n = 0; reply = (b) => (b.fn === 'fund' && ++n === 1 ? LAG : OK);
  const r = await fundWithPermit(d, () => 0n); must(r.status === 200 && sent('permit') === 1, `HTTP ${r.status} ${r.json.error}`);
});
await check('P2 a fund that was broadcast and reverted is never sent again', async () => {
  const d = await create(); reply = (b) => (b.fn === 'fund' ? { ...LAG, txHash: OK.txHash } : OK);
  await fundWithPermit(d, () => 0n); must(sent('fund') === 1, `${sent('fund')} funds`);
});
await check('P3 an existing allowance needs no second permit', async () => {
  const d = await create(); const r = await fundWithPermit(d, () => 2000000n); must(r.status === 200 && sent('permit') === 0, `HTTP ${r.status}, ${sent('permit')} permits`);
});
// --- Instant desk ---------------------------------------------------------
await check('I1 instant: happy path', async () => {
  const d = await create('instant'); await authorize(d); const r = await deliver(d.dealId, WORK);
  must(r.status === 200 && (await collect(d.dealId)).status === 200, `deliver ${r.status}`);
});
await check('I2 instant: timeout is pending, retry does not pay twice, buyer can collect', async () => {
  const d = await create('instant'); await authorize(d); reply = (b) => (b.fn === 'fundAndSettle' ? TIMEOUT : OK);
  const r = await deliver(d.dealId, WORK); await deliver(d.dealId, WORK);
  must(r.status === 202 && sent('fundAndSettle') === 1, `HTTP ${r.status}, ${sent('fundAndSettle')} settles`);
  healed(d.dealId); must((await collect(d.dealId)).status === 200, 'collect');
});
await check('I3 instant: storage failure happens before payment', async () => {
  const d = await create('instant'); await authorize(d); kvPutFails = (k) => k.startsWith('deskwork:');
  await deliver(d.dealId, WORK); must(sent('fundAndSettle') === 0, 'paid first');
});
await check('I4 instant: parallel deliveries pay once', async () => {
  const d = await create('instant'); await authorize(d); await Promise.all([deliver(d.dealId, WORK), deliver(d.dealId, WORK)]);
  must(sent('fundAndSettle') === 1, `${sent('fundAndSettle')} settles`);
});
await check('I5 instant: a revert keeps the work from the buyer and allows a retry', async () => {
  const d = await create('instant'); await authorize(d); reply = () => ({ ok: false, error: 'TX_REVERTED_ON_CHAIN' });
  await deliver(d.dealId, WORK); must((await collect(d.dealId)).status === 409, 'work leaked');
  reply = () => OK; must((await deliver(d.dealId, WORK)).status === 200, 'retry blocked');
});
console.log(failed ? `${failed} FAILED` : 'all passed'); process.exit(failed ? 1 : 0);
