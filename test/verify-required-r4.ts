// Round-4 regressions: fix #1 — payment ambiguity in NORMAL desk
// delivery (the bug is also in public main; Cole's round-4 list).
// A payment attempt is now recorded on the deal BEFORE the relayer
// submit; ambiguous outcomes (the relayer call breaks after
// broadcast, the lock finalize fails after a confirmed submit, an
// error carrying a txHash) never free the delivery lock and never
// clear the attempt; and before a later delivery can accept new
// work or pay again, the VAULT is checked — only an on-chain
// HELD/NONE proves the payment was not sent.
//
// The reviewer probes exercise this through the (now removed) retry
// path (probes-3 P/Q/S); these tests exercise the same scenarios
// through the delivery path itself, which is where the fix lives.
// Real app + real IdempotencyDO, mock relayer, stubbed web for
// Verify, stubbed JSON-RPC for the vault reads. No real money.
// Run: npx tsx test/verify-required-r4.ts
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import app from '../src/index';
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

// --- 1. payment confirmed but the lock finalize fails (probe S's
//        scenario, on the delivery path itself) ----------------------
await check('finalize fails after a confirmed release: attempt + txHash recorded, deal pending, paid work cannot be replaced', async () => {
  const d = await create(envKey, {});
  must((await deskFund(envKey, d, false)).status === 200, 'fund');
  const ns0 = baseEnv.IDEMPOTENCY_DO; let boom = true;
  const env2: any = { ...envKey, IDEMPOTENCY_DO: { idFromName: ns0.idFromName, get: (id: string) => ({ fetch: (u: string, i: any) => { if (boom && String(id).startsWith('desk-deliver:') && u.endsWith('/finalize')) { boom = false; throw new Error('lock service unreachable'); } return ns0.get(id).fetch(u, i); } }) } };
  const r = await deliver(env2, d.dealId, GOOD);
  must(r.status === 202 && r.json.x402Status === 'PENDING_CONFIRMATION', `deliver: ${r.status} ${JSON.stringify(r.json).slice(0, 140)}`);
  must(sent('release') === 1, 'paid once');
  const s = stored(d.dealId);
  must(s.status === 'submitted_pending_confirmation', `status ${s.status}`);
  must(s.paymentAttempt?.fn === 'release' && s.releaseTxHash === OK.txHash, 'attempt + txHash durable on the record');
  const r2 = await deliver(envKey, d.dealId, GARBAGE);
  must(r2.status === 409, `redelivery refused (${r2.status})`);
  must(work(d.dealId).includes('GOOD'), 'buyer still collects the paid work');
  must(sent('release') === 1, 'never paid twice');
  reset();
});

// --- 2. the relayer call breaks after submit; the vault arbitrates --
await check('relayer call breaks: lock kept, vault-unreadable refuses, vault-HELD clears the attempt and the resubmission pays', async () => {
  const d = await create(envKey, { verifyRequired: true, expectedSchema: SCHEMA_SRC, sourcesPath: '$.sources' });
  must((await deskFund(envKey, d)).status === 200, 'fund');
  let thrown = false;
  reply = (b) => { if (b.fn === 'release' && !thrown) { thrown = true; throw new Error('connection lost after submit'); } return OK; };
  webStub = good;
  const r = await deliver(envKey, d.dealId, GOOD_SRC);
  must(r.status === 503 && r.json.error === 'RELEASE_OUTCOME_UNKNOWN', `deliver: ${r.status} ${r.json.error}`);
  must(sent('release') === 1, 'one submit attempted');
  const s = stored(d.dealId);
  must(s.paymentAttempt?.fn === 'release' && typeof s.paymentAmbiguousAt === 'number', 'attempt + ambiguity flagged on the record');
  must(work(d.dealId).includes('GOOD'), 'work saved');
  // While the delivery lock is still reserved, a redelivery is a 409.
  const rLock = await deliver(envKey, d.dealId, GARBAGE_SRC);
  must(rLock.status === 409, `locked redelivery refused (${rLock.status})`);
  // The lock expires (10-min DO alarm). The vault cannot be read:
  // fail closed — refuse, keep the work, submit nothing.
  await later(d.dealId, 11);
  rpcMode = 'down';
  const rDown = await deliver(envKey, d.dealId, GARBAGE_SRC);
  must(rDown.status === 503 && rDown.json.error === 'PAYMENT_OUTCOME_UNRESOLVED', `vault down: ${rDown.status} ${rDown.json.error}`);
  must(work(d.dealId).includes('GOOD') && sent('release') === 1, 'work intact, nothing re-submitted');
  // The vault proves the release was NOT sent (deal still HELD):
  // the attempt clears and the seller's resubmission is checked
  // fresh and pays — exactly one landed payment in total.
  rpcMode = 1;
  const r2 = await deliver(envKey, d.dealId, GOOD_SRC);
  must(r2.status === 200 && r2.json.status === 'DESK_RELEASED', `resubmission: ${r2.status} ${JSON.stringify(r2.json).slice(0, 140)}`);
  must(sent('release') === 2, 'one broken submit + one landed submit');
  must(stored(d.dealId).status === 'released', 'released');
  const c = await collect(envKey, d.dealId);
  must(c.status === 200 && JSON.stringify(c.json.deliverablePayload).includes('GOOD'), 'buyer collects the good work');
  reset();
});

// --- 3. the release actually landed before the connection broke ----
await check('release landed, then the connection broke: vault SETTLED heals the record and the paid work survives a garbage redelivery', async () => {
  const d = await create(envKey, {});
  must((await deskFund(envKey, d, false)).status === 200, 'fund');
  let landed = false;
  reply = (b) => { if (b.fn !== 'release') return OK; if (!landed) { landed = true; throw new Error('connection lost after submit'); } return REVERT; };
  const r = await deliver(envKey, d.dealId, GOOD);
  must(r.status === 503 && r.json.error === 'RELEASE_OUTCOME_UNKNOWN', `deliver: ${r.status} ${r.json.error}`);
  must(sent('release') === 1, 'one submit');
  await later(d.dealId, 11); // lock expires — the old hole opened here
  rpcMode = 2; // vault: SETTLED
  const r2 = await deliver(envKey, d.dealId, GARBAGE);
  must(r2.status === 409 && r2.json.currentStatus === 'released', `redelivery: ${r2.status} ${JSON.stringify(r2.json).slice(0, 140)}`);
  const s = stored(d.dealId);
  must(s.status === 'released' && typeof s.healedFromChainAt === 'number', 'record healed from chain');
  must(work(d.dealId).includes('GOOD'), 'paid work survives');
  must(sent('release') === 1, 'never paid twice');
  const c = await collect(envKey, d.dealId);
  must(c.status === 200 && JSON.stringify(c.json.deliverablePayload).includes('GOOD'), 'buyer collects the paid work');
  reset();
});

// --- 4. a definite not-sent still frees the deal ----------------------
await check('definite not-sent (clean revert, no txHash): attempt cleared, honest redelivery pays', async () => {
  const d = await create(envKey, {});
  must((await deskFund(envKey, d, false)).status === 200, 'fund');
  reply = (b) => (b.fn === 'release' ? REVERT : OK);
  const r = await deliver(envKey, d.dealId, GOOD);
  must(r.status === 500 && r.json.error === 'ON_CHAIN_REVERT', `deliver: ${r.status} ${r.json.error}`);
  must(stored(d.dealId).paymentAttempt === undefined, 'attempt cleared on a definite not-sent');
  reply = () => OK;
  const r2 = await deliver(envKey, d.dealId, GOOD);
  must(r2.status === 200 && r2.json.status === 'DESK_RELEASED', `redelivery: ${r2.status}`);
  must(sent('release') === 2, 'one reverted submit + one landed submit');
  reset();
});

// --- 5. instant path: the same discipline -----------------------------
await check('instant: relayer call breaks after submit -> attempt recorded, outcome unknown, work not replaceable while unresolved', async () => {
  const d = await create(envKey, { mode: 'instant' });
  must((await deskAuthorize(envKey, d)).status === 200, 'authorize');
  let thrown = false;
  reply = (b) => { if (b.fn === 'fundAndSettle' && !thrown) { thrown = true; throw new Error('connection lost after submit'); } return OK; };
  const r = await deliver(envKey, d.dealId, GOOD);
  must(r.status === 503 && r.json.error === 'SETTLE_OUTCOME_UNKNOWN', `deliver: ${r.status} ${r.json.error}`);
  const s = stored(d.dealId);
  must(s.paymentAttempt?.fn === 'fundAndSettle' && typeof s.paymentAmbiguousAt === 'number', 'attempt + ambiguity flagged');
  must(sent('fundAndSettle') === 1, 'one submit attempted');
  reset();
});

console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
