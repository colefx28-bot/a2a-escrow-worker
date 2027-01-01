// Verify gate regressions (DRAFT verifyRequired, external review
// 2026-12-31): real app + real IdempotencyDO, mock relayer, stubbed
// web for Verify's source checks, no real network, no real money.
// Run: npx tsx test/verify-required.ts
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import app from '../src/index';
import { V2_VAULT_ADDRESS } from '../src/x402';
import { IdempotencyDO } from '../src/IdempotencyDO';
import { canonicalHash } from '../src/utils/canonical';
import { deskAuthorizeMessage, deskDeliverMessage } from '../src/utils/desk';
import { escrowDomain, RELEASE_APPROVAL_TYPES, releaseApprovalMessage } from '../src/utils/dealIntent';

// --- deterministic web for Verify source checks ----------------------
// Verify fetches cited pages and a DNS-over-HTTPS endpoint. Both are
// stubbed per-test; anything else falls through to the real fetch.
const realFetch = globalThis.fetch;
let webStub: ((url: string) => Response) | null = null;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input.url;
  if (webStub && (url.startsWith('https://example.com/') || url.startsWith('https://cloudflare-dns.com/'))) {
    return webStub(url);
  }
  return realFetch(input, init);
}) as any;
const stubPageWithoutQuote = (url: string) =>
  url.startsWith('https://cloudflare-dns.com/')
    ? new Response(JSON.stringify({ Status: 0 }), { status: 200, headers: { 'content-type': 'application/json' } })
    : new Response(`<html><body>${'Real page text about something else entirely. '.repeat(30)}</body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
const stubRefused = () => new Response('forbidden', { status: 403 });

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
// Runtime-generated test seed (never a real key, never committed as a
// usable secret — it exists only for this process).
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
const envNoKey: any = { ...baseEnv };
const envV2: any = { ...envKey, VAULT_ADDRESS: V2_VAULT_ADDRESS };

const call = async (env: any, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.fetch(new Request(`https://test${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: r.status, json: (await r.json()) as any };
};
const buyer = privateKeyToAccount(generatePrivateKey());
const provider = privateKeyToAccount(generatePrivateKey());
const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const SCHEMA_SRC = { type: 'object', properties: { answer: { type: 'string' }, sources: { type: 'array' } }, required: ['answer'] };
const WORK = { answer: 'real work' };
const sent = (fn: string) => calls.filter((c) => c.fn === fn).length;
const stored = (id: string) => JSON.parse(kv.get(`deal:${id}`)!);

const create = async (env: any, over: any = {}) => {
  reply = () => OK; calls = [];
  locks.delete('daily-volume:v1'); // fresh volume DO per deal, like desk-routes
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
const settleFund = async (env: any, d: any) => call(env, 'POST', '/v2/x402/settle', { dealId: d.dealId, ...(await signed(d)) });
const deliver = async (env: any, id: string, w: unknown) =>
  call(env, 'POST', `/deals/${id}/desk/deliver`, { deliverablePayload: w, providerSignature: await provider.signMessage({ message: deskDeliverMessage(id, canonicalHash(w as any)) }) });
const verifyWork = async (env: any, body: any) => (await call(env, 'POST', '/verify/work', body)).json;
const releaseCall = async (env: any, d: any, onChainDealId: string, payload: unknown, extra: any = {}) => {
  const releaseSignature = await buyer.signTypedData({
    domain: escrowDomain(8453, VAULT), types: RELEASE_APPROVAL_TYPES, primaryType: 'ReleaseApproval',
    message: releaseApprovalMessage(onChainDealId as `0x${string}`)
  } as any);
  return call(env, 'POST', `/deals/${d.dealId}/release`, { deliverablePayload: payload, releaseSignature, ...extra });
};

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`  PASS ${name}`); } catch (e: any) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
}
const must = (c: unknown, m: string) => { if (!c) throw new Error(m); };

// --- creation policy ---------------------------------------------------
await check('creation: verifyRequired + instant mode rejected', async () => {
  const r = await call(envKey, 'POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode: 'instant', expectedSchema: SCHEMA, verifyRequired: true });
  must(r.status === 400 && r.json.error === 'VERIFY_REQUIRED_REQUIRES_HELD_MODE', `${r.status} ${r.json.error}`);
});
await check('creation: verifyRequired + default (sub-$25) instant rejected', async () => {
  const r = await call(envKey, 'POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '1000000', expectedSchema: SCHEMA, verifyRequired: true });
  must(r.status === 400 && r.json.error === 'VERIFY_REQUIRED_REQUIRES_HELD_MODE', `${r.status} ${r.json.error}`);
});
await check('creation: verifyRequired + milestones rejected', async () => {
  const r = await call(envKey, 'POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode: 'held', expectedSchema: SCHEMA, verifyRequired: true, milestones: ['1000000'] });
  must(r.status === 400 && r.json.error === 'VERIFY_REQUIRED_NO_MILESTONES', `${r.status} ${r.json.error}`);
});
await check('creation: gated $1 held deal stores flag, rules hash and disclosure', async () => {
  const d = await create(envKey, { verifyRequired: true });
  must(d.rulesHash === canonicalHash({ schema: SCHEMA, semantic: null, sourcesPath: null }), 'rulesHash is the Verify triple hash');
  must(typeof d.verifyDisclosure === 'string' && d.verifyDisclosure.includes('couldn\'t check') && d.verifyDisclosure.includes('not independent or trustless'), 'disclosure present and accurate');
  const s = stored(d.dealId);
  must(s.verifyRequired === true && s.verifyStatus === 'pending' && s.rulesHash === d.rulesHash, 'stored on the deal');
});
await check('creation: top-level semantic rejected (one canonical rules form)', async () => {
  const r = await call(envKey, 'POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode: 'held', expectedSchema: SCHEMA, semantic: { requiredTerms: ['x'] } });
  must(r.status === 400 && r.json.error === 'SEMANTIC_MUST_BE_EMBEDDED', `${r.status} ${r.json.error}`);
});
await check('creation: non-boolean verifyRequired rejected', async () => {
  const r = await call(envKey, 'POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode: 'held', expectedSchema: SCHEMA, verifyRequired: 'yes' });
  must(r.status === 400 && r.json.error === 'INVALID_VERIFY_REQUIRED_MUST_BE_BOOLEAN', `${r.status} ${r.json.error}`);
});

// --- desk consent binds the flag ---------------------------------------
await check('desk: consent signed with the flag OFF does not fund a gated deal', async () => {
  const d = await create(envKey, { verifyRequired: true });
  const bad = await deskFund(envKey, d, false);
  must(bad.status === 401 && bad.json.error === 'DESK_AUTHORIZATION_INVALID', `${bad.status} ${bad.json.error}`);
  const good = await deskFund(envKey, d, true);
  must(good.status === 200, `correct consent funds (${good.status} ${good.json.error ?? ''})`);
});
await check('desk: verifyRequired switched off after signing invalidates consent', async () => {
  const d = await create(envKey, { verifyRequired: true });
  must((await deskFund(envKey, d, true)).status === 200, 'fund');
  const s = stored(d.dealId); s.verifyRequired = false; kv.set(`deal:${d.dealId}`, JSON.stringify(s)); // tamper the record
  const r = await deliver(envKey, d.dealId, WORK);
  must(r.status === 403 && r.json.error === 'DESK_CONSENT_REQUIRED', `${r.status} ${r.json.error}`);
  must(sent('release') === 0, 'release submitted');
});

// --- desk deliver: worker runs Verify ----------------------------------
await check('desk: gated deal releases on a worker-run Verify pass', async () => {
  const d = await create(envKey, { verifyRequired: true });
  must((await deskFund(envKey, d)).status === 200, 'fund');
  const r = await deliver(envKey, d.dealId, WORK);
  must(r.status === 200 && r.json.status === 'DESK_RELEASED', `${r.status} ${r.json.status ?? r.json.error}`);
  must(sent('release') === 1, 'release count');
  const s = stored(d.dealId);
  must(s.verifyStatus === 'passed' && typeof s.verifyResultHash === 'string', 'pass recorded');
});
await check('desk: fabricated quote on a real page is caught by Verify', async () => {
  const d = await create(envKey, { verifyRequired: true, expectedSchema: SCHEMA_SRC, sourcesPath: '$.sources' });
  must((await deskFund(envKey, d)).status === 200, 'fund');
  webStub = stubPageWithoutQuote;
  try {
    const r = await deliver(envKey, d.dealId, { answer: 'x', sources: [{ url: 'https://example.com/press-release', quote: 'Paylane raised $50M in 2026' }] });
    must(r.status === 422 && r.json.verifyStatus === 'failed', `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  } finally { webStub = null; }
  must(sent('release') === 0, 'release submitted');
});
await check('desk: inconclusive source check (needsReview) never releases', async () => {
  const d = await create(envKey, { verifyRequired: true, expectedSchema: SCHEMA_SRC, sourcesPath: '$.sources' });
  must((await deskFund(envKey, d)).status === 200, 'fund');
  webStub = stubRefused;
  try {
    const r = await deliver(envKey, d.dealId, { answer: 'x', sources: [{ url: 'https://example.com/blocked', quote: 'a quote that is long enough' }] });
    must(r.status === 422 && r.json.verifyStatus === 'needs_review', `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  } finally { webStub = null; }
  must(sent('release') === 0, 'release submitted');
});

// --- /release: presented-result matrix ---------------------------------
const gatedFundedViaSettle = async () => {
  const d = await create(envKey, { verifyRequired: true });
  const s = await settleFund(envKey, d);
  must(s.json.x402Status === 'FUNDED_PENDING_RELEASE', `settle fund: ${JSON.stringify(s.json).slice(0, 160)}`);
  return { d, onChainDealId: s.json.onChainDealId as string };
};
await check('release: missing Verify result rejected on a gated deal', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const r = await releaseCall(envKey, d, onChainDealId, WORK);
  must(r.status === 422 && r.json.error === 'VERIFY_RESULT_REQUIRED', `${r.status} ${r.json.error}`);
  must(sent('release') === 0, 'release submitted');
});
await check('release: a FAILED Verify result cannot release (valid must be true)', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const res = await verifyWork(envKey, { schema: SCHEMA, data: {}, context: { dealId: d.dealId } });
  must(res.valid === false && res.signed?.signature, 'precondition: signed failed result');
  const r = await releaseCall(envKey, d, onChainDealId, {}, { verifyResult: res });
  must(r.status === 422 && r.json.error === 'VERIFY_RESULT_FAILED', `${r.status} ${r.json.error}`);
  must(sent('release') === 0, 'release submitted');
});
await check('release: a needsReview Verify result cannot release', async () => {
  const d = await create(envKey, { verifyRequired: true, expectedSchema: SCHEMA_SRC, sourcesPath: '$.sources' });
  const s = await settleFund(envKey, d);
  const work = { answer: 'x', sources: [{ url: 'https://example.com/blocked', quote: 'a quote that is long enough' }] };
  webStub = stubRefused;
  let res: any;
  try { res = await verifyWork(envKey, { schema: SCHEMA_SRC, sourcesPath: '$.sources', data: work, context: { dealId: d.dealId } }); } finally { webStub = null; }
  must(res.valid === true && res.needsReview === true, `precondition: valid+needsReview (${JSON.stringify(res).slice(0, 160)})`);
  const r = await releaseCall(envKey, d, s.json.onChainDealId, work, { verifyResult: res });
  must(r.status === 422 && r.json.error === 'VERIFY_RESULT_NEEDS_REVIEW', `${r.status} ${r.json.error}`);
  must(sent('release') === 0, 'release submitted');
});
await check('release: an UNSIGNED result (signature: null) blocks release', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const res = await verifyWork(envNoKey, { schema: SCHEMA, data: WORK, context: { dealId: d.dealId } });
  must(res.signed?.signature === null, 'precondition: unsigned result');
  const r = await releaseCall(envKey, d, onChainDealId, WORK, { verifyResult: res });
  must(r.status === 422 && r.json.error === 'VERIFY_RESULT_UNSIGNED', `${r.status} ${r.json.error}`);
  must(sent('release') === 0, 'release submitted');
});
await check('release: an EXPIRED bound result is rejected', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const res = await verifyWork(envKey, { schema: SCHEMA, data: WORK, context: { dealId: d.dealId, ttlSeconds: 60 } });
  must(res.signed?.result?.resultExpiresAt, 'precondition: bound expiry');
  const realNow = Date.now;
  Date.now = () => realNow() + 120_000;
  try {
    const r = await releaseCall(envKey, d, onChainDealId, WORK, { verifyResult: res });
    must(r.status === 422 && r.json.error === 'VERIFY_RESULT_EXPIRED', `${r.status} ${r.json.error}`);
  } finally { Date.now = realNow; }
  must(sent('release') === 0, 'release submitted');
});
await check('release: a result bound to a DIFFERENT deal is rejected', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const other = await create(envKey, { verifyRequired: true });
  const res = await verifyWork(envKey, { schema: SCHEMA, data: WORK, context: { dealId: other.dealId } });
  const r = await releaseCall(envKey, d, onChainDealId, WORK, { verifyResult: res });
  must(r.status === 422 && r.json.error === 'VERIFY_RESULT_WRONG_DEAL', `${r.status} ${r.json.error}`);
  must(sent('release') === 0, 'release submitted');
});
await check('release: altered WORK is rejected (dataHash binding)', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const res = await verifyWork(envKey, { schema: SCHEMA, data: { answer: 'alpha' }, context: { dealId: d.dealId } });
  const r = await releaseCall(envKey, d, onChainDealId, { answer: 'beta' }, { verifyResult: res });
  must(r.status === 422 && r.json.error === 'VERIFY_RESULT_WORK_MISMATCH', `${r.status} ${r.json.error}`);
  must(sent('release') === 0, 'release submitted');
});
await check('release: altered RULES are rejected (rulesHash binding)', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const OTHER_SCHEMA = { type: 'object', properties: { answer: { type: 'string' }, extra: { type: 'string' } }, required: ['answer', 'extra'] };
  const res = await verifyWork(envKey, { schema: OTHER_SCHEMA, data: { answer: 'x', extra: 'y' }, context: { dealId: d.dealId } });
  must(res.valid === true, 'precondition: pass under the other rules');
  const r = await releaseCall(envKey, d, onChainDealId, WORK, { verifyResult: res });
  must(r.status === 422 && r.json.error === 'VERIFY_RESULT_RULES_MISMATCH', `${r.status} ${r.json.error}`);
  must(sent('release') === 0, 'release submitted');
});
await check('release: a passing bound result releases exactly once', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const res = await verifyWork(envKey, { schema: SCHEMA, data: WORK, context: { dealId: d.dealId } });
  const r = await releaseCall(envKey, d, onChainDealId, WORK, { verifyResult: res });
  must(r.status === 200 && r.json.status === 'RELEASED', `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
  must(sent('release') === 1, 'release count');
  must(stored(d.dealId).verifyStatus === 'passed', 'pass recorded');
});
await check('release/settle: rules sent after funding are a caller-visible 400', async () => {
  const { d, onChainDealId } = await gatedFundedViaSettle();
  const r = await releaseCall(envKey, d, onChainDealId, WORK, { expectedSchema: SCHEMA });
  must(r.status === 400 && r.json.error === 'RULES_LOCKED_AT_FUNDING', `${r.status} ${r.json.error}`);
  const s = await call(envKey, 'POST', '/v2/x402/settle', { dealId: d.dealId, verifyRequired: false });
  must(s.status === 400 && s.json.reason === 'RULES_LOCKED_AT_FUNDING', `${s.status} ${s.json.reason}`);
});

// --- non-gated behavior unchanged ---------------------------------------
await check('non-gated held deal: releases with buyer approval only, as today', async () => {
  const d = await create(envKey, {});
  must(d.verifyRequired === undefined, 'no flag stored');
  const s = await settleFund(envKey, d);
  must(s.json.x402Status === 'FUNDED_PENDING_RELEASE', 'fund');
  const r = await releaseCall(envKey, d, s.json.onChainDealId, WORK);
  must(r.status === 200 && r.json.status === 'RELEASED', `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
  must(sent('release') === 1, 'release count');
});

// --- resubmit model (ROUND 4): automatic retries were CUT from v1.
// The round-1 version of this test drove recovery through
// retryVerifyGatedDeals (the background sweep). That sweep is gone:
// when Verify cannot run, the work is saved, the deal records
// verify_unavailable, NOTHING is released, and the SELLER DELIVERS
// AGAIN once Verify is back — the fresh delivery re-runs the gate.
await check('unavailable: work saved, verify_unavailable (not failed), resubmission releases exactly once', async () => {
  const d = await create(envKey, { verifyRequired: true });
  must((await deskFund(envKey, d)).status === 200, 'fund');
  const r = await deliver(envNoKey, d.dealId, WORK); // no VERIFY_SIGNING_KEY -> unsigned -> unavailable
  must(r.status === 503 && r.json.verifyStatus === 'verify_unavailable', `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  must(/no automatic retry/i.test(r.json.detail ?? ''), 'the 503 states the resubmit rule');
  must(r.json.retryUntil === undefined, 'no retry deadline is promised');
  const s1 = stored(d.dealId);
  must(s1.verifyStatus === 'verify_unavailable' && s1.status === 'funded', 'parked, not failed, not released');
  must(kv.has(`deskwork:${d.dealId}`), 'work saved at delivery time');
  must(!kv.has(`verify-retry:${d.dealId}`), 'round 4: no retry reminder is written — retries are cut');
  must(s1.verifyRetryUntil === undefined, 'no retry deadline on the record');
  must(sent('release') === 0 && sent('refund') === 0, 'nothing moved while Verify was down');
  // The seller delivers again once Verify is back (resubmit model):
  const r2 = await deliver(envKey, d.dealId, WORK);
  must(r2.status === 200 && r2.json.status === 'DESK_RELEASED', `resubmission: ${r2.status} ${JSON.stringify(r2.json).slice(0, 160)}`);
  const s2 = stored(d.dealId);
  must(s2.status === 'released' && s2.verifyStatus === 'passed', `after resubmission: ${s2.status}/${s2.verifyStatus}`);
  must(sent('release') === 1, `release exactly once (got ${sent('release')})`);
  // A further delivery after release is refused; nothing pays twice.
  const r3 = await deliver(envKey, d.dealId, WORK);
  must(r3.status === 409, `post-release delivery refused (${r3.status})`);
  must(sent('release') === 1 && sent('refund') === 0, 'still exactly once, no refund');
});

// --- dispute resolution: gate + explicit recorded override ---------------
await check('dispute: gated release needs a pass or an explicit recorded override', async () => {
  const dealId = `0x${'42'.repeat(32)}`;
  const now = Math.floor(Date.now() / 1000);
  kv.set(`deal:${dealId}`, JSON.stringify({
    dealId, payer: buyer.address.toLowerCase(), payee: provider.address.toLowerCase(), amountRaw: '2000000',
    expectedSchema: SCHEMA, mode: 'held', rulesHash: canonicalHash({ schema: SCHEMA, semantic: null, sourcesPath: null }),
    verifyRequired: true, verifyStatus: 'pending', status: 'disputed', createdAt: now, expirySeconds: 3600,
    onChainDealId: `0x${'22'.repeat(32)}`,
    dispute: { openedAt: now, deadline: now + 14 * 86400, openedBy: buyer.address.toLowerCase() }
  }));
  calls = [];
  const hdr = { 'X-Admin-Secret': 'test-only-admin-secret' };
  const noPass = await call(envV2, 'POST', `/deals/${dealId}/dispute/resolve`, { resolution: 'release' }, hdr);
  must(noPass.status === 422 && noPass.json.error === 'VERIFY_RESULT_REQUIRED_FOR_DISPUTE_RELEASE', `${noPass.status} ${noPass.json.error}`);
  const badWork = await call(envV2, 'POST', `/deals/${dealId}/dispute/resolve`, { resolution: 'release', deliverablePayload: {} }, hdr);
  must(badWork.status === 422 && badWork.json.error === 'VERIFY_GATE_BLOCKED_DISPUTE_RELEASE', `${badWork.status} ${badWork.json.error}`);
  must(sent('resolveDispute') === 0, 'resolve submitted');
  const over = await call(envV2, 'POST', `/deals/${dealId}/dispute/resolve`, { resolution: 'release', verifyOverride: true, verifyOverrideReason: 'Owner reviewed the work off-platform' }, hdr);
  must(over.status === 200 && over.json.status === 'DISPUTE_RESOLVED', `${over.status} ${JSON.stringify(over.json).slice(0, 200)}`);
  const s = stored(dealId);
  must(s.dispute?.verifyOverride?.reason === 'Owner reviewed the work off-platform' && s.dispute?.verifyOverride?.by === 'admin', 'override recorded on the deal');
  must(sent('resolveDispute') === 1, 'resolve submitted once, for the override only');
});

console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
