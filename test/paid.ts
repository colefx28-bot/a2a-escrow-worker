// The paid call: never charges for nothing, never trusts the buyer's price.
// Run: npx tsx test/paid.ts
declare const process: { exit(code: number): never };
declare const Buffer: any;
import app from '../src/index';
import { BAZAAR, PRICE_RAW, cdpToken, resource } from '../src/paid';
import { deliverableErrors } from '../src/utils/schema';
const sink = '0x44b28353654bf6E94687aD3af17583263c2d6834';
const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as any;
const from = (s: string) => Buffer.from(s, 'base64url');
const secret = Buffer.concat([from(jwk.d), from(jwk.x)]).toString('base64');
const kv: any = { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ keys: [], list_complete: true }) };
const ns: any = { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response('{}') }) };
const env: any = { IDEMPOTENCY_DO: ns, RELAYER_QUEUE: ns, DEAL_EXPIRY: ns, DEALS_KV: kv, VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d', FEE_SINK_ADDRESS: sink, CDP_API_KEY_ID: 'key-1', CDP_API_KEY_SECRET: secret };
let calls: { step: string; body: any; auth: string }[] = [], reply: Record<string, any> = {};
const real = globalThis.fetch;
globalThis.fetch = (async (u: any, init: any) => {
  const url = String(u); if (!url.startsWith('https://api.cdp.coinbase.com/')) return new Response('This domain is for use in examples. '.repeat(10), { headers: { 'content-type': 'text/plain' } });
  const step = url.split('/').pop()!; calls.push({ step, body: JSON.parse(init.body), auth: init.headers.Authorization });
  if (reply[step] === 'throw') throw new Error('net'); return Response.json(reply[step], { headers: { 'EXTENSION-RESPONSES': btoa('{"bazaar":{"status":"processing"}}') } });
}) as any;
const good = { verify: { isValid: true }, settle: { success: true, transaction: '0xabc' } };
const pay = (o: any = {}) => btoa(JSON.stringify({ x402Version: 2, payload: { signature: '0x1', authorization: {} }, ...o }));
const work = { schema: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } }, data: { a: 'x' } };
async function post(body: any, header?: string, e = env) {
  calls = []; const r = await app.fetch(new Request('https://t.example/paid/check-work', { method: 'POST', headers: { 'content-type': 'application/json', ...(header ? { 'PAYMENT-SIGNATURE': header } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) }), e);
  return { status: r.status, h: r.headers, json: (await r.json()) as any, steps: calls.map((c) => c.step).join() };
}
let p = 0, f = 0; const t = async (n: string, fn: () => Promise<void>) => { reply = { ...good }; try { await fn(); p++; console.log('  PASS', n); } catch (e: any) { f++; console.log('  FAIL', n, e.message); } };
const eq = (a: any, b: any, m = '') => { if (a !== b) throw new Error(`${m} got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };

await t('no payment: 402 with price, for empty, broken and good bodies', async () => {
  for (const b of ['', '{', '{}', work]) { const r = await post(b); eq(r.status, 402); eq(r.steps, ''); const o = JSON.parse(atob(r.h.get('PAYMENT-REQUIRED')!)); eq(o.accepts[0].amount, PRICE_RAW); eq(o.accepts[0].payTo, sink); eq(o.resource.url, 'https://t.example/paid/check-work'); }
});
await t('paid: verify, check, then settle; result, receipt and listing status', async () => {
  const r = await post(work, pay()); eq(r.status, 200); eq(r.steps, 'verify,settle'); eq(r.json.valid, true); eq(JSON.parse(atob(r.h.get('PAYMENT-RESPONSE')!)).transaction, '0xabc'); if (!r.h.get('EXTENSION-RESPONSES')) throw new Error('no listing status');
});
await t('failing work is still a delivered answer', async () => { const r = await post({ ...work, data: {} }, pay()); eq(r.json.valid, false); eq(r.steps, 'verify,settle'); });
await t('bad input is never charged', async () => { for (const b of [{}, '{', { schema: {}, data: 1 }]) { const r = await post(b, pay()); eq(r.status, 400); eq(r.steps, 'verify'); eq(r.json.charged, false); } });
await t('invalid payment: 402, no work, no charge', async () => { reply.verify = { isValid: false, invalidReason: 'insufficient_funds' }; const r = await post(work, pay()); eq(r.status, 402); eq(r.json.error, 'insufficient_funds'); eq(r.steps, 'verify'); });
await t('settle refused: result is withheld', async () => { reply.settle = { success: false, errorReason: 'nonce_used' }; const r = await post(work, pay()); eq(r.status, 402); eq('valid' in r.json, false); });
await t('settle times out: result is handed over, marked unknown', async () => { reply.settle = 'throw'; const r = await post(work, pay()); eq(r.status, 200); eq(r.json.payment.status, 'unknown'); });
await t('Coinbase down: 503, nothing charged', async () => { reply.verify = 'throw'; const r = await post(work, pay()); eq(r.status, 503); eq(r.steps, 'verify'); });
await t('buyer cannot change price, payee or listing text', async () => {
  await post(work, pay({ accepted: { amount: '1', payTo: '0xbad' }, resource: { url: 'https://evil.example', description: 'x' }, extensions: { bazaar: { info: 'evil' } } }));
  for (const c of calls) { eq(c.body.paymentRequirements.amount, PRICE_RAW); eq(c.body.paymentPayload.accepted.payTo, sink); eq(JSON.stringify(c.body).includes('evil'), false); }
});
await t('no key: 503 and no Coinbase call', async () => { const r = await post(work, pay(), { ...env, CDP_API_KEY_SECRET: undefined }); eq(r.status, 503); eq(r.steps, ''); });
await t('token is signed, short-lived and bound to the path; a bad key does not leak', async () => {
  await post(work, pay()); const [h, b, s] = calls[0].auth.slice(7).split('.'); const c = JSON.parse(from(b).toString());
  eq(await crypto.subtle.verify({ name: 'Ed25519' }, pair.publicKey, from(s), Buffer.from(`${h}.${b}`)), true); eq(c.uris[0], 'POST api.cdp.coinbase.com/platform/v2/x402/verify'); eq(c.exp - c.iat, 120);
  let m = ''; try { await cdpToken('k', 'SECRETVALUE', 'POST', '/x'); } catch (e: any) { m = e.message; } eq(m.includes('SECRETVALUE'), false); eq(m.includes('CDP_API_KEY_SECRET'), true);
});
await t('listing: example fits its schema, text within Coinbase limits', async () => {
  const { $schema, ...s } = BAZAAR.schema as any; eq((deliverableErrors(s, BAZAAR.info) ?? []).length, 0); const r = resource('https://t.example'); if (r.description.length >= 500) throw new Error('description too long'); if (r.tags.length > 5) throw new Error('tags');
  const { h } = await post(''); if (h.get('PAYMENT-REQUIRED')!.length > 8000) throw new Error('header too big');
});
globalThis.fetch = real; console.log(`${p} passed, ${f} failed`); process.exit(f ? 1 : 0);
