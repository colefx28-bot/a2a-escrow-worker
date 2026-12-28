// Adjacent services suite (2026-12-27) — POST /validate, GET /validate,
// POST /receipts/verify. Run: npx tsx test/adjacent-services.ts
declare const process: { exit(code: number): never };
import app from '../src/index';
import { buildReceipt } from '../src/utils/receipt';

const kvMap = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kvMap.get(k) ?? null,
  put: async (k: string, v: string) => { kvMap.set(k, v); },
  list: async () => ({ keys: [], list_complete: true })
};
const mockNS = (stub: any): any => ({ idFromName: (n: string) => n, get: () => stub });
const env: any = {
  IDEMPOTENCY_DO: mockNS({ fetch: async () => new Response('{"status":"RESERVED"}') }),
  RELAYER_QUEUE: mockNS({ fetch: async () => new Response('{"ok":true}') }),
  DEAL_EXPIRY: mockNS({ fetch: async () => new Response('{"status":"SCHEDULED"}') }),
  DEALS_KV: mockKV,
  VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d'
};
async function call(path: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://test${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }), env);
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
let passed = 0, failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e: any) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
}
const assert = (c: boolean, m: string) => { if (!c) throw new Error(m); };
const schema = { type: 'object', required: ['title'], properties: { title: { type: 'string' } }, additionalProperties: false };

await check('GET /validate pricing honest (paid planned, not charged)', async () => {
  const r = await call('/validate');
  assert(r.status === 200 && r.json.pricing.paidTier.priceUsdcPerCall === '0.01', JSON.stringify(r.json));
  assert(/not live|nothing is charged/.test(r.json.pricing.paidTier.status), 'must say not charged');
});
await check('POST /validate valid data', async () => {
  const r = await call('/validate', { schema, data: { title: 'x' } });
  assert(r.status === 200 && r.json.valid === true && r.json.errors.length === 0, JSON.stringify(r.json));
  assert(/^0x[0-9a-f]{64}$/.test(r.json.schemaHash) && /^0x[0-9a-f]{64}$/.test(r.json.dataHash), 'hashes');
});
await check('POST /validate invalid data returns errors, still 200', async () => {
  const r = await call('/validate', { schema, data: { title: 5, extra: 1 } });
  assert(r.status === 200 && r.json.valid === false && r.json.errors.length >= 1, JSON.stringify(r.json));
});
await check('POST /validate rejects boolean schema + missing fields', async () => {
  assert((await call('/validate', { schema: true, data: {} })).status === 400, 'boolean schema');
  assert((await call('/validate', { schema })).status === 400, 'missing data');
});
await check('POST /receipts/verify hash ok + tamper detected', async () => {
  const receipt: any = buildReceipt(
    { dealId: '0x' + '11'.repeat(32), mode: 'instant', payer: '0x' + 'aa'.repeat(20), payee: '0x' + 'bb'.repeat(20), amountRaw: '1000000', expectedSchema: schema, deliverableHash: '0x' + '22'.repeat(32), settlementTxHash: '0x' + '33'.repeat(32) },
    { chainId: 8453, vault: env.VAULT_ADDRESS, origin: 'http://test' });
  const ok = await call('/receipts/verify', { receipt });
  assert(ok.status === 200 && ok.json.hashOk === true && ok.json.signed === false, JSON.stringify(ok.json));
  const bad = await call('/receipts/verify', { receipt: { ...receipt, amountUsdc: '999.000000' } });
  assert(bad.json.hashOk === false, 'tamper must fail');
});
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
