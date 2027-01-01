// Reviewer probes for the verifyRequired draft. Mock relayer, stubbed web, no real money.
// Run: npx tsx test/verify-required-probes.ts  (exits 1 on any failure)
declare const process: { exit(code: number): never };
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import app from '../src/index';
import { retryVerifyGatedDeals, V2_VAULT_ADDRESS } from '../src/x402';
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


import { handleCronSweep } from '../src/cron';
const SRC={verifyRequired:true,expectedSchema:SCHEMA_SRC,sourcesPath:'$.sources'};
const Q='the exact quoted sentence on the page';
const good=()=>new Response('<html><body>'+('filler words here. '.repeat(30))+Q+'</body></html>',{status:200,headers:{'content-type':'text/html'}});
await check('A. stored rules weakened after buyer signed -> consent must fail', async()=>{
  const d=await create(envKey,{verifyRequired:true}); await deskFund(envKey,d);
  const s=stored(d.dealId); s.expectedSchema={type:'object'}; kv.set(`deal:${d.dealId}`,JSON.stringify(s));
  const r=await deliver(envKey,d.dealId,{junk:1}); must(sent('release')===0,`PAID for junk: ${r.status} ${r.json.status}`);
});
await check('A2. same weakening on an ordinary unflagged desk deal', async()=>{
  const d=await create(envKey,{}); const f=await deskFund(envKey,d,false); must(f.status===200,'fund');
  const s=stored(d.dealId); s.expectedSchema={type:'object'}; kv.set(`deal:${d.dealId}`,JSON.stringify(s));
  const r=await deliver(envKey,d.dealId,{junk:1}); must(sent('release')===0,`PAID for junk: ${r.status} ${r.json.status}`);
});
await check('B. work with missing sources is failed, not "unavailable"', async()=>{
  const d=await create(envKey,SRC); await deskFund(envKey,d);
  const r=await deliver(envKey,d.dealId,{answer:'x'}); must(r.json.verifyStatus==='failed',`${r.status} ${r.json.verifyStatus} ${r.json.reason}`);
});
await check('C. source fetch network failure/timeout recovers via retry and pays once', async()=>{
  const d=await create(envKey,SRC); await deskFund(envKey,d);
  const w={answer:'x',sources:[{url:'https://example.com/a',quote:Q}]};
  webStub=(u)=>{ if(u.includes('cloudflare-dns')) return new Response(JSON.stringify({Status:0}),{status:200}); throw new Error('network'); };
  const r=await deliver(envKey,d.dealId,w); webStub=good; await retryVerifyGatedDeals(envKey); webStub=null;
  must(sent('release')===1,`first=${r.json.verifyStatus}, releases after recovery=${sent('release')}`);
});
await check('D. seller swaps work while retry is verifying -> buyer collects verified work', async()=>{
  const d=await create(envKey,SRC); await deskFund(envKey,d);
  const A={answer:'GOOD',sources:[{url:'https://example.com/a',quote:Q}]}, B={answer:'GARBAGE',sources:[{url:'https://example.com/b',quote:'never on this page at all, invented'}]};
  webStub=good; await deliver(envNoKey,d.dealId,A);
  const before=(globalThis.fetch); let swapped=false, rb:any;
  globalThis.fetch=(async(i:any,n?:any)=>{const u=typeof i==='string'?i:i.url; if(u==='https://example.com/a'&&!swapped){swapped=true; rb=await deliver(envKey,d.dealId,B);} return before(i,n);}) as any;
  await retryVerifyGatedDeals(envKey); globalThis.fetch=before; webStub=null;
  const w=kv.get(`deskwork:${d.dealId}`)!; must(sent('release')===0||w.includes('GOOD'),`seller paid ${sent('release')}x; swap said ${rb?.json?.verifyStatus}; buyer would collect ${w.slice(0,40)}`);
});
await check('E. A2A open-deal keeps verifyRequired', async()=>{
  const r=await call(envKey,'POST','/message:send',{message:{messageId:'1',role:'ROLE_USER',parts:[{data:{payer:buyer.address,payee:provider.address,amountRaw:'1000000',expectedSchema:SCHEMA,mode:'held',verifyRequired:true}}]}},{'A2A-Version':'1.0'});
  const id=JSON.stringify(r.json).match(/0x[0-9a-f]{64}/)?.[0]; must(id,'no deal: '+JSON.stringify(r.json).slice(0,200)); must(stored(id!).verifyRequired===true,`deal created with verifyRequired=${stored(id!).verifyRequired}`);
});
await check('E2. MCP create_deal exposes verifyRequired', async()=>{
  const r=await call(envKey,'POST','/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'}); const t=r.json.result.tools.find((t:any)=>/create_deal/.test(t.name)); must(JSON.stringify(t.inputSchema).includes('verify_required'),'no such input');
});
await check('F. genuine quote on a real page releases', async()=>{
  const d=await create(envKey,SRC); await deskFund(envKey,d); webStub=good;
  const r=await deliver(envKey,d.dealId,{answer:'x',sources:[{url:'https://example.com/a',quote:Q}]}); webStub=null; must(r.json.status==='DESK_RELEASED',JSON.stringify(r.json).slice(0,200));
});
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
