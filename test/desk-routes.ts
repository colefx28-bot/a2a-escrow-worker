// Desk ROUTE regressions: real app + real IdempotencyDO, mock relayer, no network.
// Run: npx tsx test/desk-routes.ts   (each FAIL is a reproduced defect at 5e69958)
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import app from '../src/index';
import { IdempotencyDO } from '../src/IdempotencyDO';
import { canonicalHash } from '../src/utils/canonical';
import { deskAuthorizeMessage, deskDeliverMessage, deskWorkMessage } from '../src/utils/desk';

const kv = new Map<string, string>();
let kvPutFails: (key: string) => boolean = () => false;
const KV: any = {
  get: async (k: string) => kv.get(k) ?? null,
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
  reply = () => OK; kvPutFails = () => false; calls = [];
  // Fresh volume DO per deal, so the $500 daily cap never masks a result.
  locks.delete('daily-volume:v1');
  return (await call('POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '2000000', mode, expectedSchema: SCHEMA })).json;
};
const signed = async (d: any, over: any = {}) => {
  const intent = { ...d.sign.dealIntent.message, ...over };
  return { intent, signature: await buyer.signTypedData({ ...d.sign.dealIntent, message: intent } as any) };
};
const consent = async (d: any) => ({ deskAuthorization: await buyer.signMessage({ message: deskAuthorizeMessage(d.dealId, d.rulesHash, d.verifyRequired === true) }) });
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

await check('happy path (held): fund, deliver, collect', async () => {
  const d = await create(); must((await fund(d)).status === 200, 'fund');
  must((await deliver(d.dealId, WORK)).status === 200, 'deliver');
  must((await collect(d.dealId)).json.deliverablePayload?.answer === 'real work', 'collect');
});
await check('D1 a held deal funded outside the desk cannot be released without the buyer', async () => {
  const d = await create(); await call('POST', '/v2/x402/settle', { dealId: d.dealId, ...(await signed(d)) });
  const r = await deliver(d.dealId, { answer: 'x' });
  must(sent('release') === 0, `release submitted with no buyer consent (${r.json.status})`);
});
await check('D2a release timeout: buyer can still collect once it lands', async () => {
  const d = await create(); await fund(d); reply = (b) => (b.fn === 'release' ? TIMEOUT : OK);
  await deliver(d.dealId, WORK);
  kv.set(`deal:${d.dealId}`, JSON.stringify({ ...stored(d.dealId), status: 'released' })); // what cron heals to
  const w = await collect(d.dealId); must(w.status === 200, `provider paid, buyer gets ${w.status} ${w.json.error}`);
});
await check('D2b storage failure must not happen after the provider is paid', async () => {
  const d = await create(); await fund(d); kvPutFails = (k) => k.startsWith('deskwork:');
  await deliver(d.dealId, WORK); must(sent('release') === 0, 'provider was paid, then storing the work failed');
});
await check('D3a fund timeout is pending, not a revert: no second funding', async () => {
  const d = await create(); reply = (b) => (b.fn === 'fund' ? TIMEOUT : OK);
  await fund(d); await fund(d, { nonce: generatePrivateKey() });
  must(sent('fund') === 1, `${sent('fund')} fund transactions for one deal`);
});
await check('D3b parallel funds: only one reaches the relayer', async () => {
  const d = await create(); await Promise.all([fund(d), fund(d, { nonce: generatePrivateKey() })]);
  must(sent('fund') === 1, `${sent('fund')} fund transactions for one deal`);
});
await check('D4 a paid deal record cannot be rewritten by the provider', async () => {
  const d = await create(); await fund(d); await deliver(d.dealId, WORK); await deliver(d.dealId, { junk: 1 });
  const s = stored(d.dealId);
  must(s.verdict?.outcome === 'pass' && s.deliverableHash === canonicalHash(WORK), `verdict is now "${s.verdict?.outcome}" and the receipt hash changed`);
});
for (const [name, send] of [['desk/fund', fund], ['v2 settle', async (d: any, o: any) => call('POST', '/v2/x402/settle', { dealId: d.dealId, ...(await signed(d, o)) })]] as const) {
  await check(`D5 ${name}: signed window must match the deal`, async () => {
    const d = await create(); const r = await send(d, { deliveryWindow: '0' });
    must(r.status === 422 && sent('fund') === 0, `funded with window 0 on an 86400s deal (HTTP ${r.status})`);
  });
}
console.log(failed ? `${failed} FAILED` : 'all passed'); process.exit(failed ? 1 : 0);
