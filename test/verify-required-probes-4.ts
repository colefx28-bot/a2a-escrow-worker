// Round 4 reviewer probes for the verifyRequired draft. Mock relayer, stubbed web and RPC, no real money.
// Run: npx tsx test/verify-required-probes-4.ts  (exits 1 on any failure)
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import app from '../src/index';
import { reconcilePendingConfirmations } from '../src/reconcile';
import { IdempotencyDO } from '../src/IdempotencyDO';
import { canonicalHash } from '../src/utils/canonical';
import { deskAuthorizeMessage, deskDeliverMessage, deskWorkMessage } from '../src/utils/desk';

// --- deterministic web + RPC -------------------------------------------
// Verify fetches cited pages and a DNS-over-HTTPS endpoint; the
// vault check reads Base mainnet RPC. All three are stubbed; RPC
// behavior is controlled per-test via rpcMode (null = not stubbed,
// 'down' = every endpoint errors, number = deals() status returned).
const realFetch = globalThis.fetch;
let webStub: ((url: string) => Response) | null = null;
let rpcMode: 'down' | number | null = null;
const RPC_HOSTS = ['https://base-rpc.publicnode.com', 'https://base.drpc.org', 'https://base-mainnet.public.blastapi.io', 'https://mainnet.base.org', 'https://1rpc.io/base'];
const word = (n: bigint | number) => n.toString(16).padStart(64, '0');
const addrWord = (a: string) => a.replace(/^0x/, '').padStart(64, '0');
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input.url;
  if (RPC_HOSTS.some((h) => url.startsWith(h))) {
    if (rpcMode === null) return realFetch(input, init);
    if (rpcMode === 'down') throw new Error('rpc unreachable');
    const reqBody = JSON.parse(init.body);
    const answer = (r: any) => {
      const result = r.method === 'eth_chainId' ? '0x2105'
        : r.method === 'eth_getTransactionReceipt' ? { status: '0x1', transactionHash: r.params[0], blockNumber: '0x1', blockHash: r.params[0], transactionIndex: '0x0', from: buyer.address, to: VAULT, logs: [], logsBloom: '0x', gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', type: '0x2', contractAddress: null } // the funding transaction
       
        : '0x' + addrWord(buyer.address) + addrWord(provider.address) + word(1000000n) + word(0n) + word(BigInt(rpcMode as number));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    return Array.isArray(reqBody) ? new Response(JSON.stringify(reqBody.map(answer)), { status: 200, headers: { 'content-type': 'application/json' } }) : answer(reqBody);
  }
  if (webStub && (url.startsWith('https://example.com/') || url.startsWith('https://cloudflare-dns.com/'))) {
    return webStub(url);
  }
  return realFetch(input, init);
}) as any;
const Q = 'the exact quoted sentence on the page';
const good = () => new Response('<html><body>' + ('filler words here. '.repeat(30)) + Q + '</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });

// --- worker env -------------------------------------------------------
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
const REVERT = { ok: false, error: 'TX_REVERTED_ON_CHAIN' }; // definite not-sent: clean answer, no txHash
let reply: (b: any) => any = () => OK;
const VAULT = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
const VERIFY_KEY = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
const baseEnv: any = {
  IDEMPOTENCY_DO: ns((id) => (u: string, i: any) => {
    if (!locks.has(id)) locks.set(id, new IdempotencyDO(memState()));
    return locks.get(id)!.fetch(new Request(u, i));
  }),
  RELAYER_QUEUE: ns(() => async (_: string, i: any) => {
    const b = JSON.parse(i.body); calls.push(b); await new Promise((r) => setTimeout(r, 5));
    return new Response(JSON.stringify(reply(b)));
  }),
  DEAL_EXPIRY: ns(() => async () => new Response('{}')),
  DEALS_KV: KV, VAULT_ADDRESS: VAULT, DESK_ENABLED: '1', ADMIN_SECRET: 'test-only-admin-secret'
};
const envKey: any = { ...baseEnv, VERIFY_SIGNING_KEY: VERIFY_KEY };

const call = async (env: any, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.fetch(new Request(`https://test${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: r.status, json: (await r.json()) as any };
};
const buyer = privateKeyToAccount(generatePrivateKey());
const provider = privateKeyToAccount(generatePrivateKey());
const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const SCHEMA_SRC = { type: 'object', properties: { answer: { type: 'string' }, sources: { type: 'array' } }, required: ['answer'] };
const GOOD = { answer: 'GOOD' };
const GOOD_SRC = { answer: 'GOOD', sources: [{ url: 'https://example.com/a', quote: Q }] };
const GARBAGE = { answer: 'GARBAGE' };
const GARBAGE_SRC = { answer: 'GARBAGE', sources: [{ url: 'https://example.com/b', quote: 'never on this page at all, invented' }] };
const sent = (fn: string) => calls.filter((c) => c.fn === fn).length;
const stored = (id: string) => JSON.parse(kv.get(`deal:${id}`)!);
const work = (id: string) => kv.get(`deskwork:${id}`) ?? '';

const create = async (env: any, over: any = {}) => {
  reply = () => OK; calls = []; rpcMode = null; webStub = null;
  locks.delete('daily-volume:v1');
  return (await call(env, 'POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode: 'held', expectedSchema: SCHEMA, ...over })).json;
};
const signed = async (d: any, over: any = {}) => {
  const intent = { ...d.sign.dealIntent.message, ...over };
  return { intent, signature: await buyer.signTypedData({ ...d.sign.dealIntent, message: intent } as any) };
};
const consent = async (d: any, flag: boolean) => ({
  deskAuthorization: await buyer.signMessage({ message: deskAuthorizeMessage(d.dealId, d.rulesHash, flag) })
});
const deskFund = async (env: any, d: any, flag = true) =>
  call(env, 'POST', `/deals/${d.dealId}/desk/fund`, { ...(await signed(d)), ...(await consent(d, flag)) });
const deskAuthorize = async (env: any, d: any, flag = false) =>
  call(env, 'POST', `/deals/${d.dealId}/desk/authorize`, { ...(await signed(d)), ...(await consent(d, flag)) });
const deliver = async (env: any, id: string, w: unknown) =>
  call(env, 'POST', `/deals/${id}/desk/deliver`, { deliverablePayload: w, providerSignature: await provider.signMessage({ message: deskDeliverMessage(id, canonicalHash(w as any)) }) });
const collect = async (env: any, id: string) =>
  call(env, 'POST', `/deals/${id}/desk/work`, { buyerSignature: await buyer.signMessage({ message: deskWorkMessage(id) }) });

const realNow = Date.now;
const later = async (id: string, min: number) => { Date.now = () => realNow() + min * 60_000; await locks.get(`desk-deliver:${id}`)?.alarm(); Date.now = realNow; };
const reset = () => { Date.now = realNow; webStub = null; rpcMode = null; reply = () => OK; };

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`  PASS ${name}`); } catch (e: any) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
}
const must = (c: unknown, m: string) => { if (!c) throw new Error(m); };


const TIMEOUT = { deliveryWindowSeconds: 86400 };
// Payment reaches the vault, then the connection to the relayer drops.
const drop = () => { let n = 0; reply = (b) => { if (b.fn !== 'release' && b.fn !== 'fundAndSettle') return OK; if (!n++) throw new Error('connection lost after submit'); return REVERT; }; };

await check('V. payment landed, connection dropped, seller never returns -> the scheduled job heals it and the buyer can collect', async () => {
  const d = await create(envKey, TIMEOUT); must((await deskFund(envKey, d, false)).status === 200, 'fund'); drop();
  must((await deliver(envKey, d.dealId, GOOD)).status === 503, 'precondition: outcome unknown');
  await later(d.dealId, 11); rpcMode = 2; Date.now = () => realNow() + 15 * 60_000;
  await reconcilePendingConfirmations(envKey); await reconcilePendingConfirmations(envKey, { fullScan: true }); Date.now = realNow;
  const c = await collect(envKey, d.dealId); const st = stored(d.dealId).status; reset();
  must(c.status === 200, `seller is paid on-chain, but deal is still '${st}' and the buyer gets ${c.status} ${c.json.error}`);
});
await check('W. one lagging RPC node still says HELD after the payment landed -> paid work survives', async () => {
  const d = await create(envKey, TIMEOUT); must((await deskFund(envKey, d, false)).status === 200, 'fund'); drop();
  await deliver(envKey, d.dealId, GOOD); await later(d.dealId, 11); rpcMode = 1;
  const r = await deliver(envKey, d.dealId, GARBAGE); const w = work(d.dealId); reset();
  must(w.includes('GOOD'), `redelivery answered ${r.status} ${r.json.error}; stored work is now ${w}`);
});
await check('X. delivery healed from the vault records the sale (revenue), like every other settle path', async () => {
  const d = await create(envKey, TIMEOUT); must((await deskFund(envKey, d, false)).status === 200, 'fund'); drop();
  await deliver(envKey, d.dealId, GOOD); await later(d.dealId, 11); rpcMode = 2; await deliver(envKey, d.dealId, GOOD); reset();
  must(stored(d.dealId).status === 'released', 'precondition: healed');
  must([...kv.keys()].some((k) => k.startsWith('revenue:') && k.includes(d.dealId)), 'no revenue record for a paid deal');
});
await check('Y. the vault says REFUNDED -> the buyer is not shown a release', async () => {
  const d = await create(envKey, TIMEOUT); must((await deskFund(envKey, d, false)).status === 200, 'fund'); drop();
  await deliver(envKey, d.dealId, GOOD); await later(d.dealId, 11); rpcMode = 3; const r = await deliver(envKey, d.dealId, GOOD); const s = stored(d.dealId); reset();
  must(r.status === 409 && s.status === 'refunded', `${r.status} ${s.status}`);
});
await check('Z. instant deal: outcome unknown, vault says NONE -> honest redelivery can still pay', async () => {
  const d = await create(envKey, { mode: 'instant' }); must((await deskAuthorize(envKey, d)).status === 200, 'authorize'); let n = 0;
  reply = (b) => { if (b.fn === 'fundAndSettle' && !n++) throw new Error('connection lost before submit'); return OK; };
  await deliver(envKey, d.dealId, GOOD); await later(d.dealId, 11); const t = Date.now; Date.now = () => realNow() + 11 * 60_000; await locks.get(`settle:${d.dealId}`)?.alarm(); Date.now = t; rpcMode = 0;
  const r = await deliver(envKey, d.dealId, GOOD); reset();
  must(r.json.status === 'DESK_RELEASED', `${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
});
await check('AA. saving the "outcome unknown" note fails too -> the work is still pinned', async () => {
  const d = await create(envKey, TIMEOUT); must((await deskFund(envKey, d, false)).status === 200, 'fund'); drop();
  const p = KV.put; KV.put = async (k: string, v: string) => { if (k === `deal:${d.dealId}` && JSON.parse(v).paymentAmbiguousAt) throw new Error('KV limit'); return p(k, v); };
  await deliver(envKey, d.dealId, GOOD); KV.put = p; await later(d.dealId, 11); rpcMode = 1;
  const r = await deliver(envKey, d.dealId, GARBAGE); const w = work(d.dealId); reset();
  must(w.includes('GOOD'), `redelivery answered ${r.status} ${r.json.error}; stored work is now ${w}`);
});
await check('AB. a definite not-sent still lets the seller deliver corrected work', async () => {
  const d = await create(envKey, TIMEOUT); must((await deskFund(envKey, d, false)).status === 200, 'fund');
  reply = (b) => (b.fn === 'release' ? REVERT : OK); await deliver(envKey, d.dealId, GOOD); reply = () => OK;
  const r = await deliver(envKey, d.dealId, { answer: 'corrected' }); reset();
  must(r.json.status === 'DESK_RELEASED', `${r.status} ${r.json.error}`);
});
await check('AC. one deal whose revenue write fails does not stop the scheduled job for the others', async () => {
  const ids: string[] = [];
  for (let n = 0; n < 2; n++) { const d = await create(envKey, TIMEOUT); await deskFund(envKey, d, false); drop(); await deliver(envKey, d.dealId, GOOD); ids.push(d.dealId); }
  rpcMode = 2; Date.now = () => realNow() + 15 * 60_000; const p = KV.put;
  KV.put = async (k: string, v: string) => { if (k === `revenue:${ids[0]}`) throw new Error('KV limit'); return p(k, v); };
  let threw = ''; try { await reconcilePendingConfirmations(envKey); } catch (e: any) { threw = e.message; } KV.put = p;
  const second = stored(ids[1]).status; await reconcilePendingConfirmations(envKey); Date.now = realNow;
  const first = stored(ids[0]).status, rev = kv.has(`revenue:${ids[0]}`); reset();
  must(!threw && second === 'released' && first === 'released' && rev, `threw="${threw}" second=${second} first after next run=${first} revenue=${rev}`);
});
await check('AD. vault-healed delivery: revenue write fails once -> recorded on a later run', async () => {
  const d = await create(envKey, TIMEOUT); await deskFund(envKey, d, false); drop(); await deliver(envKey, d.dealId, GOOD); await later(d.dealId, 11); rpcMode = 2;
  const p = KV.put; KV.put = async (k: string, v: string) => { if (k === `revenue:${d.dealId}`) throw new Error('KV limit'); return p(k, v); };
  await deliver(envKey, d.dealId, GOOD).catch(() => {}); KV.put = p; Date.now = () => realNow() + 15 * 60_000;
  await reconcilePendingConfirmations(envKey); Date.now = realNow; const ok = kv.has(`revenue:${d.dealId}`), st = stored(d.dealId).status; reset();
  must(ok && st === 'released', `revenue=${ok} status=${st}`);
});
console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
