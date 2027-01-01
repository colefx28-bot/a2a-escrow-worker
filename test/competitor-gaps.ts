// Competitor-gap suite (2026-12-27 teardown) — run: npm run test:gaps
// Covers: human-friendly fee quote (amountUsdc/mode + /fees alias),
// provider reputation from settled revenue, /services providerStats.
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

const now = Math.floor(Date.now() / 1000);
const PROVIDER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
kvMap.set(`revenue:${'0x' + '11'.repeat(32)}`, JSON.stringify({
  dealId: '0x' + '11'.repeat(32), amountRaw: '10000000', feeRaw: '150000', feeSinkShare: '150000',
  referrerShare: '0', referrer: null, mode: 'instant', taskType: 'research',
  payer: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', payee: PROVIDER,
  settledAt: now - 3600, chainId: 8453, bpsCharged: 150, txHash: '0x' + 'ef'.repeat(32)
}));
kvMap.set(`revenue:${'0x' + '22'.repeat(32)}`, JSON.stringify({
  dealId: '0x' + '22'.repeat(32), amountRaw: '5000000', feeRaw: '0', feeSinkShare: '0',
  referrerShare: '0', referrer: null, mode: 'refund', taskType: 'research',
  payer: '0xcccccccccccccccccccccccccccccccccccccccc', payee: PROVIDER,
  settledAt: now - 7200, chainId: 8453, bpsCharged: 0
}));
kvMap.set('service:svc1', JSON.stringify({
  serviceId: 'svc1', provider: PROVIDER, taskType: 'research', title: 'Research report',
  description: '', priceUsdc: '10.000000', amountRaw: '10000000',
  expectedSchema: { type: 'object' }, createdAt: now - 100
}));

async function call(path: string) {
  const res = await app.fetch(new Request(`http://test${path}`), env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

let passed = 0, failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (err: any) { failed++; console.log(`  FAIL ${name}: ${err.message}`); }
}
function eq(actual: unknown, expected: unknown, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`);
}

await check('human quote: amountUsdc + mode=instant', async () => {
  const r = await call('/fees/quote?amountUsdc=10&mode=instant');
  eq(r.status, 200, 'status');
  eq(r.json.amountUsdc, '10.000000', 'amountUsdc');
  eq(r.json.feeUsdc, '0.150000', 'feeUsdc 1.5%');
  eq(r.json.mode, 'instant', 'mode');
});

await check('human quote: mode=held under $100 is 2%', async () => {
  const r = await call('/fees/quote?amountUsdc=50&mode=held');
  eq(r.json.feeUsdc, '1.000000', 'feeUsdc 2%');
  eq(r.json.mode, 'held', 'mode');
});

await check('/fees alias works (site example never 404s)', async () => {
  const r = await call('/fees?amountUsdc=1&mode=instant');
  eq(r.status, 200, 'status');
  eq(r.json.feeUsdc, '0.015000', 'feeUsdc');
});

await check('atomic quote still backward compatible', async () => {
  const r = await call('/fees/quote?amount=10000000&held=false');
  eq(r.json.feeUsdc, '0.150000', 'feeUsdc');
});

await check('no-mode quote follows the /deals default (held at $25 and up)', async () => {
  const fifty = await call('/fees/quote?amount=50000000');
  eq(fifty.status, 200, 'status');
  eq(fifty.json.mode, 'held', 'no-mode $50 quotes held, like deal creation');
  eq(fifty.json.feeUsdc, '1.000000', 'no-mode $50 fee is the held 2% fee, not instant $0.75');
  const atThreshold = await call('/fees/quote?amountUsdc=25');
  eq(atThreshold.json.mode, 'held', 'no-mode $25 exactly quotes held');
  const below = await call('/fees/quote?amount=10000000');
  eq(below.json.mode, 'instant', 'no-mode $10 still quotes instant');
  eq(below.json.feeUsdc, '0.150000', 'no-mode $10 instant fee unchanged');
});

await check('explicit instant quote at $25 and up is rejected, same as /deals', async () => {
  const byMode = await call('/fees/quote?amount=50000000&mode=instant');
  eq(byMode.status, 400, 'mode=instant $50 status');
  eq(byMode.json.error, 'INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD', 'mode=instant $50 code matches /deals');
  // Published SDKs send held=false by default, so it must never error.
  const byHeldFalse = await call('/fees/quote?amount=50000000&held=false');
  eq(byHeldFalse.status, 200, 'held=false $50 status');
  eq(byHeldFalse.json.mode, 'held', 'held=false $50 quotes what the deal will be');
  eq(byHeldFalse.json.feeUsdc, '1.000000', 'held=false $50 fee');
  const justBelow = await call('/fees/quote?amount=24999999&mode=instant');
  eq(justBelow.status, 200, 'instant just below $25 still quoted');
  eq(justBelow.json.mode, 'instant', 'instant just below $25 mode');
});

await check('invalid mode / amountUsdc rejected', async () => {
  eq((await call('/fees/quote?amountUsdc=10&mode=banana')).status, 400, 'mode');
  eq((await call('/fees/quote?amountUsdc=-5')).status, 400, 'negative');
});

await check('provider reputation aggregates settled, excludes refunds from volume', async () => {
  const r = await call(`/providers/${PROVIDER}/reputation`);
  eq(r.status, 200, 'status');
  eq(r.json.settledDeals, 1, 'settledDeals');
  eq(r.json.volumeUsdc, '10.000000', 'volumeUsdc');
  eq(r.json.distinctBuyers, 1, 'distinctBuyers');
  eq(r.json.refunds, 1, 'refunds');
  eq(r.json.activeListings, 1, 'activeListings');
  if (!String(r.json.limitations).includes('self-dealing')) throw new Error('missing honesty');
});

await check('provider reputation validates address, unknown provider is zeroed', async () => {
  eq((await call('/providers/nope/reputation')).status, 400, 'bad address');
  const r = await call('/providers/0xdddddddddddddddddddddddddddddddddddddddd/reputation');
  eq(r.json.settledDeals, 0, 'zero settled');
  eq(r.json.lastSettledAt, null, 'null last');
});

await check('/services carries providerStats + honesty note', async () => {
  const r = await call('/services');
  eq(r.status, 200, 'status');
  eq(r.json.count, 1, 'count');
  eq(r.json.services[0].providerStats.settledDeals, 1, 'stats settled');
  if (!String(r.json.note).includes('unauthenticated')) throw new Error('missing note');
});

console.log(`\ngaps: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
