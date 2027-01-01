// Round-2 regressions for the verifyRequired draft that SURVIVE the
// round-4 retry cut: the desk-live-test script's consent flow
// (round-2 fix #7).
//
// ROUND-4 REMOVALS (Cole's decision: automatic retries are cut from
// v1 — the seller resubmits a delivery instead of a background sweep
// re-running the gate): this file previously held three retry tests
// — (1) retry deadline = refund-open minus the safety margin,
// (2) past the deadline a healthy Verify still releases nothing,
// (3) the two-minute scheduled() trigger drives a parked deal to
// exactly one release. All three tested the removed sweep
// (retryVerifyGatedDeals / VERIFY_RETRY_SAFETY_MARGIN_SECONDS / the
// verify-retry index), so they were deleted with it; the resubmit
// model that replaced them is covered in test/verify-required.ts
// ("unavailable: ... resubmission releases exactly once") and the
// payment-ambiguity rules in test/verify-required-r4.ts.
// Run: npx tsx test/verify-required-r2.ts
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import worker from '../src/index';
import { IdempotencyDO } from '../src/IdempotencyDO';
import { canonicalHash } from '../src/utils/canonical';
import { deskAuthorizeMessage, deskDeliverMessage } from '../src/utils/desk';

const app: any = worker as any;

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
const sent = (fn: string) => calls.filter((c) => c.fn === fn).length;

const signed = async (d: any, over: any = {}) => {
  const intent = { ...d.sign.dealIntent.message, ...over };
  return { intent, signature: await buyer.signTypedData({ ...d.sign.dealIntent, message: intent } as any) };
};
const deliver = async (env: any, id: string, w: unknown) =>
  call(env, 'POST', `/deals/${id}/desk/deliver`, { deliverablePayload: w, providerSignature: await provider.signMessage({ message: deskDeliverMessage(id, canonicalHash(w as any)) }) });

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`  PASS ${name}`); } catch (e: any) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
}
const must = (c: unknown, m: string) => { if (!c) throw new Error(m); };

// --- fix #7: desk-live-test.ts consent flow --------------------------
// Mirrors scripts/desk-live-test.ts exactly: the script computes the
// rules hash from its OWN schema, checks the server's stored hash and
// authorization message against it, refuses funding without consent,
// then funds with the locally built message.
await check('live script consent flow: local rules hash + new message format funds and releases', async () => {
  const SCRIPT_SCHEMA = { type: 'object', properties: { answer: { type: 'string', minLength: 5 } }, required: ['answer'], additionalProperties: false };
  const SCRIPT_WORK = { answer: 'desk live test' };
  reply = () => OK; calls = [];
  locks.delete('daily-volume:v1');
  const created = (await call(envKey, 'POST', '/deals', {
    payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode: 'held',
    expirySeconds: 900, deliveryWindowSeconds: 3600, expectedSchema: SCRIPT_SCHEMA
  })).json;
  must(created.dealId, 'deal created');
  const rulesHash = canonicalHash({ schema: SCRIPT_SCHEMA, semantic: null, sourcesPath: null });
  must(created.rulesHash === rulesHash, 'server rulesHash matches the locally computed triple hash');
  const authMessage = deskAuthorizeMessage(created.dealId, rulesHash, false);
  must(created.sign.deskAuthorization?.message === authMessage, 'server desk authorization message matches the local one');
  const noConsent = await call(envKey, 'POST', `/deals/${created.dealId}/desk/fund`, { ...(await signed(created)) });
  must(noConsent.status === 401, `funding without consent refused (${noConsent.status})`);
  const funded = await call(envKey, 'POST', `/deals/${created.dealId}/desk/fund`, {
    ...(await signed(created)),
    deskAuthorization: await buyer.signMessage({ message: authMessage })
  });
  must(funded.status === 200, `fund accepted (${funded.status} ${funded.json.error ?? ''})`);
  const delivered = await deliver(envKey, created.dealId, SCRIPT_WORK);
  must(delivered.status === 200 && delivered.json.status === 'DESK_RELEASED', `deliver: ${delivered.status} ${delivered.json.status ?? delivered.json.error}`);
  must(sent('release') === 1, 'release count');
});

console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
