// Dashboard suite (2026-12-27) — run: npm run test:dashboard
// Covers: GET /dashboard HTML, GET /dashboard/data aggregates
// (totals, cap usage, recent rows, no payer/payee leakage),
// empty-state, discovery copy mentions. In-process, mocked KV.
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
const DEAL1 = '0x' + '11'.repeat(32);
const DEAL2 = '0x' + '22'.repeat(32);
kvMap.set(`revenue:${DEAL1}`, JSON.stringify({
  dealId: DEAL1, amountRaw: '1000000', feeRaw: '15000', feeSinkShare: '15000',
  referrerShare: '0', referrer: null, mode: 'instant', taskType: 'any',
  payer: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  payee: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  settledAt: now - 3600, chainId: 8453, bpsCharged: 150,
  txHash: '0x' + 'ef'.repeat(32)
}));
kvMap.set(`revenue:${DEAL2}`, JSON.stringify({
  dealId: DEAL2, amountRaw: '50000000', feeRaw: '0', feeSinkShare: '0',
  referrerShare: '0', referrer: null, mode: 'refund', taskType: 'any',
  payer: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  payee: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  settledAt: now - 7200, chainId: 8453, bpsCharged: 0
}));

async function call(path: string) {
  const res = await app.fetch(new Request(`http://test${path}`), env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text, headers: res.headers };
}

let passed = 0, failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (err: any) { failed++; console.log(`  FAIL ${name}: ${err.message}`); }
}
function eq(actual: unknown, expected: unknown, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`);
}

await check('GET /dashboard serves HTML page', async () => {
  const r = await call('/dashboard');
  eq(r.status, 200, 'status');
  if (!r.text.includes('Paylane Dashboard')) throw new Error('missing title');
  if (!r.text.includes('/dashboard/data')) throw new Error('missing data poll');
  if (!r.text.includes('1242894')) throw new Error('missing agentId');
  if (!r.text.includes('Safety caps always on')) throw new Error('missing caps line');
  if (/audited/i.test(r.text)) throw new Error('dashboard must not carry an audit tag/claim');
});

await check('GET /dashboard/data aggregates totals', async () => {
  const r = await call('/dashboard/data');
  eq(r.status, 200, 'status');
  eq(r.json.chainId, 8453, 'chainId');
  eq(r.json.totals.dealsSettled, 2, 'dealsSettled');
  eq(r.json.totals.volumeUsdc, '51.000000', 'volumeUsdc');
  eq(r.json.totals.feesUsdc, '0.015000', 'feesUsdc');
  eq(r.json.totals.feeSinkUsdc, '0.015000', 'feeSinkUsdc');
  eq(r.json.erc8004.agentId, 1242894, 'agentId');
});

await check('cap usage excludes refunds, remaining computed', async () => {
  const r = await call('/dashboard/data');
  eq(r.json.caps.maxDealUsdc, '100.000000', 'maxDeal');
  eq(r.json.caps.dailyVolumeCapUsdc, '500.000000', 'dailyCap');
  eq(r.json.caps.settledLast24hUsdc, '1.000000', 'settled24h (refund excluded)');
  eq(r.json.caps.remainingTodayUsdc, '499.000000', 'remaining');
});

await check('recent rows: shape, order, status, proof links', async () => {
  const r = await call('/dashboard/data');
  eq(r.json.recent.length, 2, 'recent length');
  eq(r.json.recent[0].dealId, DEAL1, 'newest first');
  eq(r.json.recent[0].status, 'settled', 'status settled');
  eq(r.json.recent[0].amountUsdc, '1.000000', 'amount');
  eq(r.json.recent[0].feeUsdc, '0.015000', 'fee');
  eq(r.json.recent[0].receiptPath, `/deals/${DEAL1}/receipt`, 'receiptPath');
  eq(r.json.recent[1].status, 'refunded', 'status refunded');
});

await check('no payer/payee leakage in dashboard data', async () => {
  const r = await call('/dashboard/data');
  if (r.text.includes('0xaaaa') || r.text.includes('0xbbbb')) throw new Error('address leaked');
  if ('payer' in r.json.recent[0] || 'payee' in r.json.recent[0]) throw new Error('payer/payee field present');
});

await check('discovery copy mentions dashboard', async () => {
  const llms = await call('/llms.txt');
  if (!llms.text.includes('/dashboard')) throw new Error('llms.txt missing dashboard');
  const agent = await call('/.well-known/agent.json');
  if (!JSON.stringify(agent.json).includes('/dashboard')) throw new Error('agent.json missing dashboard');
});

await check('empty state: zero totals, no recent', async () => {
  kvMap.clear();
  const r = await call('/dashboard/data');
  eq(r.status, 200, 'status');
  eq(r.json.totals.dealsSettled, 0, 'deals');
  eq(r.json.recent.length, 0, 'recent');
  eq(r.json.caps.remainingTodayUsdc, '500.000000', 'remaining full');
});

console.log(`\ndashboard: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
