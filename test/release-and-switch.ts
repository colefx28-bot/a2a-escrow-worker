// Vault switch + release recovery suite (2027-01-01) — run with:
//   npx tsx test/release-and-switch.ts
// In-process. The relayer and the chain are stubbed; the per-deal lock is
// the REAL IdempotencyDO, so the overlap checks exercise real locking.
//   S. VAULT_ADDRESS changes while deals are open: every path keeps using
//      the vault the deal is on.
//   R. A release that was rejected, dropped or lost still ends up paid.
//   L. Overlapping releases pay once and the record stays 'released'.
declare const process: { exit(code: number): never };
import { toFunctionSelector } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import app from '../src/index';
import { handleCronSweep } from '../src/cron';
import { reconcilePendingConfirmations } from '../src/reconcile';
import { DealExpiryDO } from '../src/DealExpiryDO';
import { IdempotencyDO } from '../src/IdempotencyDO';
import { RelayerQueue, V1_SEPOLIA_VAULT as OLD, GUARDED_SEPOLIA_VAULT as GUARDED } from '../src/RelayerQueue';
import { escrowDomain, deriveDealId, RELEASE_APPROVAL_TYPES, releaseApprovalMessage } from '../src/utils/dealIntent';
import { canonicalHash } from '../src/utils/canonical';

const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const WORK = { answer: 'real work' };
const TX1 = `0x${'a1'.repeat(32)}`;
const TX2 = `0x${'b2'.repeat(32)}`;
const NONE = 0, HELD = 1, SETTLED = 2, REFUNDED = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Stubs -----------------------------------------------------------------
const kv = new Map<string, string>();
const KV: any = {
  get: async (k: string) => kv.get(k) ?? null,
  put: async (k: string, v: string) => { kv.set(k, v); },
  delete: async (k: string) => { kv.delete(k); },
  list: async ({ prefix = '' } = {}) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true })
};
function memoryState(): any {
  const m = new Map<string, any>();
  return {
    storage: {
      get: async (k: string) => m.get(k), put: async (k: string, v: any) => { m.set(k, v); },
      delete: async (k: string) => m.delete(k), list: async () => new Map(m),
      setAlarm: async () => {}, deleteAlarm: async () => {}
    },
    blockConcurrencyWhile: async (fn: any) => { await fn(); }
  };
}
let locks = new Map<string, IdempotencyDO>();
const IDEMPOTENCY: any = {
  idFromName: (n: string) => n,
  get: (n: string) => {
    if (!locks.has(n)) locks.set(n, new IdempotencyDO(memoryState()));
    return { fetch: (url: string, init: any) => locks.get(n)!.fetch(new Request(url, init)) };
  }
};
const sent: any[] = [];
let relayer: (p: any) => any = () => ({ ok: true, txHash: TX1 });
const RELAYER: any = {
  idFromName: (n: string) => n,
  get: () => ({ fetch: async (_: string, init: any) => { const p = JSON.parse(init.body); sent.push(p); return new Response(JSON.stringify(await relayer(p))); } })
};
const EXPIRY: any = { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response('{}') }) };
const env = (vault: string, extra: any = {}): any =>
  ({ IDEMPOTENCY_DO: IDEMPOTENCY, RELAYER_QUEUE: RELAYER, DEAL_EXPIRY: EXPIRY, DEALS_KV: KV, VAULT_ADDRESS: vault, ...extra });

// Chain: status of every deal per vault (null = RPC down), receipts per hash.
let vaultStatus: Record<string, number | null> = {};
let receipts: Record<string, 'success' | 'reverted'> = {};
let allowance = 0n;
const SEL = (f: string) => toFunctionSelector(f);
const DEALS = SEL('function deals(bytes32)'), OPENS = SEL('function refundOpensAt(bytes32)'), ALLOW = SEL('function allowance(address,address)');
const word = (n: number | bigint) => BigInt(n).toString(16).padStart(64, '0');
(globalThis as any).fetch = async (_: any, init: any) => {
  const q = JSON.parse(init.body);
  const one = (x: any) => {
    const ok = (result: any) => ({ jsonrpc: '2.0', id: x.id, result });
    if (x.method === 'eth_getTransactionReceipt') {
      const s = receipts[x.params[0]];
      return ok(s ? { transactionHash: x.params[0], status: s === 'success' ? '0x1' : '0x0', blockNumber: '0x1', logs: [], gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', transactionIndex: '0x0', type: '0x2' } : null);
    }
    const to = String(x?.params?.[0]?.to ?? '').toLowerCase();
    const d = String(x?.params?.[0]?.data ?? '');
    if (d.startsWith(DEALS)) {
      const s = vaultStatus[to] === undefined ? NONE : vaultStatus[to];
      if (s === null) return { jsonrpc: '2.0', id: x.id, error: { code: -32000, message: 'header not found' } };
      return ok(`0x${word(1)}${word(2)}${word(1_000_000)}${word(1)}${word(s)}`);
    }
    if (d.startsWith(OPENS)) return ok(`0x${word(1)}`);
    if (d.startsWith(ALLOW)) return ok(`0x${word(allowance)}`);
    return ok(`0x${word(1_000_000_000)}`);
  };
  return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)), { headers: { 'content-type': 'application/json' } });
};
const realNow = Date.now.bind(Date);
let skew = 0;
Date.now = () => realNow() + skew * 1000;

// --- Helpers ---------------------------------------------------------------
const buyer = privateKeyToAccount(generatePrivateKey());
const provider = privateKeyToAccount(generatePrivateKey());
function reset() {
  kv.clear(); sent.length = 0; locks = new Map(); vaultStatus = {}; receipts = {}; allowance = 0n; skew = 0;
  relayer = () => ({ ok: true, txHash: TX1 });
}
const rec = (id: string) => JSON.parse(kv.get(`deal:${id}`)!);
const rand = () => `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
function seed(vault: string | undefined, over: any = {}) {
  const dealId = rand();
  const now = Math.floor(Date.now() / 1000);
  const intent: any = { buyer: buyer.address.toLowerCase(), provider: provider.address.toLowerCase(), amount: '1000000', nonce: dealId, expiry: String(now + 86400), mode: 1, deliveryWindow: '3600' };
  const onChainDealId = deriveDealId(intent);
  kv.set(`deal:${dealId}`, JSON.stringify({
    dealId, payer: intent.buyer, payee: intent.provider, amountRaw: '1000000', expectedSchema: SCHEMA, mode: 'held',
    rulesHash: canonicalHash({ schema: SCHEMA, semantic: null, sourcesPath: null }), status: 'funded', expirySeconds: 3600,
    deliveryWindowSeconds: 3600, createdAt: now, intent, onChainDealId, vaultAddress: vault, taskType: 't', ...over
  }));
  return { dealId, onChainDealId };
}
const old = () => Math.floor(Date.now() / 1000) - 90_000; // long expired
async function post(path: string, e: any, body: any) {
  const res = await app.fetch(new Request(`http://t${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), e);
  return { status: res.status, json: (await res.json()) as any };
}
async function releaser(vault = GUARDED) {
  const d = seed(vault);
  const releaseSignature = await buyer.signTypedData({
    domain: escrowDomain(84532, vault as `0x${string}`), types: RELEASE_APPROVAL_TYPES, primaryType: 'ReleaseApproval',
    message: releaseApprovalMessage(d.onChainDealId as `0x${string}`)
  });
  return { ...d, go: (work: any = WORK) => post(`/deals/${d.dealId}/release`, env(vault), { deliverablePayload: work, releaseSignature }) };
}
const revenueKeys = () => [...kv.keys()].filter((k) => k.startsWith('revenue:'));
function eq(a: any, b: any, m = '') { if (a !== b) throw new Error(`${m} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
let pass = 0; const bad: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  reset();
  try { await fn(); pass++; console.log(`  PASS ${name}`); } catch (e: any) { bad.push(name); console.log(`  FAIL ${name}: ${e.message}`); }
}

async function main() {
  console.log('Vault switch and release recovery');
  // --- S. vault switched old -> Guarded while deals are open ---
  for (const [label, stamp, extra] of [['stamped', OLD, {}], ['unstamped, LEGACY_VAULT_ADDRESS set', undefined, { LEGACY_VAULT_ADDRESS: OLD }]] as any) {
    await check(`S1 cron refunds an expired old-vault deal on the old vault (${label})`, async () => {
      const d = seed(stamp, { createdAt: old() }); vaultStatus[OLD.toLowerCase()] = HELD;
      await handleCronSweep(env(GUARDED, extra));
      eq(sent.length, 1); eq(sent[0].fn, 'refund'); eq(sent[0].params.vault, OLD); eq(rec(d.dealId).status, 'refunded');
    });
  }
  await check('S2 expiry alarm refunds on the old vault', async () => {
    const d = seed(OLD, { createdAt: old() }); vaultStatus[OLD.toLowerCase()] = HELD;
    const st = memoryState(); await st.storage.put('dealId', d.dealId);
    await new DealExpiryDO(st, env(GUARDED)).alarm();
    eq(sent.length, 1); eq(sent[0].params.vault, OLD); eq(rec(d.dealId).status, 'refunded');
  });
  await check('S3 reconcile keeps a deal the old vault still holds as funded, never created', async () => {
    const now = Math.floor(Date.now() / 1000);
    const d = seed(OLD, { status: 'submitted_pending_confirmation', fundTxHash: TX1, pendingSince: now - 2000 }); vaultStatus[OLD.toLowerCase()] = HELD;
    await reconcilePendingConfirmations(env(GUARDED), { fullScan: true });
    eq(rec(d.dealId).status, 'funded');
  });
  for (const mode of ['held', 'instant']) {
    await check(`S4 ${mode} deal created before the switch: permit and funding both go to the old vault`, async () => {
      const c = await post('/deals', env(OLD), { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode, expectedSchema: SCHEMA });
      const { dealIntent, permit } = c.json.sign;
      const signature = await buyer.signTypedData(dealIntent);
      const message = { ...permit.message, nonce: '0' };
      const sig = await buyer.signTypedData({ domain: permit.domain, types: permit.types, primaryType: 'Permit', message });
      const r = await post('/v2/x402/settle', env(GUARDED), { dealId: c.json.dealId, intent: dealIntent.message, signature, deliverablePayload: WORK, permit: { signature: sig, deadline: message.deadline, nonce: '0', value: message.value } });
      eq(r.status, 200, JSON.stringify(r.json));
      eq(sent.map((p) => p.fn).join(), mode === 'held' ? 'permit,fund' : 'permit,fundAndSettle');
      eq(sent[0].params.spender.toLowerCase(), OLD.toLowerCase()); eq(sent[1].params.vault, OLD);
    });
  }
  await check('S5 relayer refuses a permit whose spender is not a known vault', async () => {
    const q = new RelayerQueue(memoryState(), { RELAYER_PRIVATE_KEY: generatePrivateKey(), VAULT_ADDRESS: GUARDED } as any);
    const body = JSON.stringify({ fn: 'permit', params: { owner: buyer.address, spender: provider.address, value: '1', deadline: '1', v: 27, r: TX1, s: TX1 } });
    const out: any = await (await q.fetch(new Request('https://r/submit', { method: 'POST', body }))).json();
    eq(out.error, 'UNKNOWN_VAULT_ADDRESS');
  });

  // --- R. recovery ---
  await check('R1 rejected transaction is not pending: the next retry pays at once', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD;
    relayer = () => ({ ok: false, txHash: TX1, error: 'TX_REJECTED:nonce too low' });
    eq((await r.go()).status, 500);
    relayer = () => ({ ok: true, txHash: TX2 });
    const b = await r.go(); eq(b.status, 200, JSON.stringify(b.json)); eq(rec(r.dealId).releaseTxHash, TX2); eq(sent.length, 2);
  });
  await check('R2 dropped transaction: waits first, then submits again and pays', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD;
    relayer = () => ({ ok: false, txHash: TX1, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' });
    eq((await r.go()).status, 202);
    relayer = () => ({ ok: true, txHash: TX2 });
    skew = 60; const early = await r.go(); eq(early.status, 409); eq(early.json.error, 'RELEASE_CONFIRMATION_PENDING'); eq(sent.length, 1);
    skew = 130; eq((await r.go()).status, 200); eq(sent.length, 2); eq(rec(r.dealId).status, 'released');
  });
  await check('R3 confirmed late: the record finishes with no second submission', async () => {
    const r = await releaser(); relayer = () => ({ ok: false, txHash: TX1, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' });
    await r.go(); receipts[TX1] = 'success';
    eq((await r.go()).status, 200); eq(sent.length, 1); eq(rec(r.dealId).releaseTxHash, TX1);
  });
  await check('R4 no receipt but the vault says SETTLED: finishes without submitting or reporting an unproven hash', async () => {
    const r = await releaser(); relayer = () => ({ ok: false, txHash: TX1, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' });
    await r.go(); vaultStatus[GUARDED.toLowerCase()] = SETTLED;
    eq((await r.go()).status, 200); eq(sent.length, 1); eq(rec(r.dealId).status, 'released'); eq(rec(r.dealId).releaseTxHash, undefined);
  });
  await check('R5 first transaction lands during the resubmit: NOT_HELD is read as paid, not failed', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD;
    relayer = () => ({ ok: false, txHash: TX1, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' }); await r.go();
    skew = 130; relayer = () => { vaultStatus[GUARDED.toLowerCase()] = SETTLED; return { ok: false, error: 'TX_REVERTED_ON_CHAIN:NOT_HELD' }; };
    eq((await r.go()).status, 200); eq(rec(r.dealId).status, 'released'); eq(revenueKeys().length, 1);
  });
  await check('R6 chain unreadable: never resubmits, however long it waits', async () => {
    const r = await releaser(); relayer = () => ({ ok: false, txHash: TX1, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' });
    await r.go(); vaultStatus[GUARDED.toLowerCase()] = null; skew = 3000;
    eq((await r.go()).json.error, 'RELEASE_CONFIRMATION_PENDING'); eq(sent.length, 1);
  });
  await check('R7 refunded meanwhile: reported as refunded, nothing submitted', async () => {
    const r = await releaser(); relayer = () => ({ ok: false, txHash: TX1, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' });
    await r.go(); vaultStatus[GUARDED.toLowerCase()] = REFUNDED; skew = 130;
    eq((await r.go()).json.error, 'DEAL_ALREADY_REFUNDED'); eq(sent.length, 1); eq(rec(r.dealId).status, 'refunded');
  });
  await check('R8 nobody retries: the sweep marks the paid deal released and books the fee', async () => {
    const d = seed(GUARDED, { createdAt: old(), releaseAttempt: { at: old(), txHash: TX1, deliverableHash: 'h' } }); vaultStatus[GUARDED.toLowerCase()] = SETTLED;
    await handleCronSweep(env(GUARDED));
    eq(rec(d.dealId).status, 'released'); eq(rec(d.dealId).releaseAttempt, undefined); eq(revenueKeys().length, 1); eq(sent.length, 0);
  });

  // --- L. overlap ---
  await check('L1 two releases at once: one submission, record stays released', async () => {
    const r = await releaser(); let n = 0;
    relayer = async () => { if (n++ === 0) { await sleep(40); return { ok: true, txHash: TX1 }; } await sleep(120); return { ok: false, error: 'TX_REVERTED_ON_CHAIN:NOT_HELD' }; };
    const [a, b] = await Promise.all([r.go(), r.go()]);
    eq([a.status, b.status].sort().join(), '200,409'); eq(sent.length, 1); eq(rec(r.dealId).status, 'released'); eq(revenueKeys().length, 1);
  });
  await check('L2 late request reading an outdated "funded" copy is refused after payment', async () => {
    const r = await releaser(); const stale = kv.get(`deal:${r.dealId}`)!;
    eq((await r.go()).status, 200); kv.set(`deal:${r.dealId}`, stale);
    const b = await r.go(); eq(b.json.error, 'RELEASE_ALREADY_COMPLETED'); eq(b.json.txHash, TX1); eq(sent.length, 1);
  });
  await check('L3 a broken relayer call frees the lock, so the next retry pays', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD;
    relayer = () => { throw new Error('connection lost'); }; eq((await r.go()).status, 500);
    relayer = () => ({ ok: true, txHash: TX2 }); eq((await r.go()).status, 200);
  });

  // --- W. the record names the work that was paid for ---
  const OTHER = { answer: 'different work' };
  const PENDING = (txHash: string) => () => ({ ok: false, txHash, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' });
  await check('W1 first release still unresolved: a retry with different work is refused, the same work goes through', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD; relayer = PENDING(TX1); await r.go();
    skew = 130; const b = await r.go(OTHER); eq(b.json.error, 'RELEASE_WORK_CHANGED'); eq(sent.length, 1);
    relayer = () => ({ ok: true, txHash: TX2 }); eq((await r.go()).status, 200); eq(rec(r.dealId).deliverableHash, canonicalHash(WORK));
  });
  await check('W2 different work sent, then the FIRST transaction lands late: record keeps the first work', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD; relayer = PENDING(TX1); await r.go();
    skew = 130; relayer = PENDING(TX2); await r.go(OTHER);
    vaultStatus[GUARDED.toLowerCase()] = SETTLED; receipts[TX1] = 'success'; receipts[TX2] = 'reverted';
    relayer = () => ({ ok: false, error: 'TX_REVERTED_ON_CHAIN:NOT_HELD' }); skew = 300;
    eq((await r.go(OTHER)).status, 200); eq(rec(r.dealId).deliverableHash, canonicalHash(WORK));
  });
  await check('W3 resubmit fails on an RPC error: the first attempt is not forgotten', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD; relayer = PENDING(TX1); await r.go();
    skew = 130; relayer = () => ({ ok: false, error: 'RPC_UNAVAILABLE:timeout' }); eq((await r.go()).status, 500);
    eq(rec(r.dealId).releaseAttempt?.txHash, TX1); eq((await r.go(OTHER)).json.error, 'RELEASE_WORK_CHANGED');
  });
  await check('W4 first release proven reverted: corrected work is accepted', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD; relayer = PENDING(TX1); await r.go();
    receipts[TX1] = 'reverted'; relayer = () => ({ ok: true, txHash: TX2 });
    eq((await r.go(OTHER)).status, 200); eq(rec(r.dealId).deliverableHash, canonicalHash(OTHER));
  });
  await check('L4 lock expires while the first release is still queued: paid once, record complete', async () => {
    const r = await releaser(); vaultStatus[GUARDED.toLowerCase()] = HELD; let n = 0; let first: any; const gate = new Promise((ok) => { first = ok; });
    relayer = async () => { if (n++ === 0) { await gate; vaultStatus[GUARDED.toLowerCase()] = SETTLED; return { ok: true, txHash: TX1 }; } first(); await sleep(60); return { ok: false, error: 'TX_REVERTED_ON_CHAIN:NOT_HELD' }; };
    const a = r.go(); await sleep(30); locks.delete(`release:${r.dealId}`); const b = r.go();
    eq((await a).status, 200); eq((await b).status, 200);
    eq(rec(r.dealId).status, 'released'); eq(rec(r.dealId).releaseTxHash, TX1); eq(revenueKeys().length, 1);
  });
  await check('L5 sweep and a release retry both see the deal as funded after it was paid: nothing is paid or refunded again', async () => {
    const r = await releaser(); const d = rec(r.dealId); d.createdAt = old(); kv.set(`deal:${r.dealId}`, JSON.stringify(d));
    vaultStatus[GUARDED.toLowerCase()] = HELD; relayer = PENDING(TX1); await r.go(); const stale = kv.get(`deal:${r.dealId}`)!;
    vaultStatus[GUARDED.toLowerCase()] = SETTLED; receipts[TX1] = 'success'; eq((await r.go()).status, 200);
    kv.set(`deal:${r.dealId}`, stale); await Promise.all([handleCronSweep(env(GUARDED)), r.go()]);
    eq(sent.length, 1); eq(rec(r.dealId).status, 'released'); eq(rec(r.dealId).deliverableHash, canonicalHash(WORK)); eq(revenueKeys().length, 1);
  });

  console.log(`\n${pass} passed, ${bad.length} failed`);
  process.exit(bad.length ? 1 : 0);
}
main().catch((e) => { console.error('suite crashed:', e); process.exit(1); });
