// Reviewer probes for the verifyRequired draft. Mock relayer, stubbed web, no real money.
// Round 3 reviewer probes.
// Run: npx tsx test/verify-required-probes-3.ts  (exits 1 on any failure)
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



const SRC={verifyRequired:true,expectedSchema:SCHEMA_SRC,sourcesPath:'$.sources'};
const Q='the exact quoted sentence on the page';
const good=()=>new Response('<html><body>'+('filler words here. '.repeat(30))+Q+'</body></html>',{status:200,headers:{'content-type':'text/html'}});
const down=(u:string)=>{ if(u.includes('cloudflare-dns')) return new Response(JSON.stringify({Status:0}),{status:200}); throw new Error('network'); };
const A={answer:'GOOD',sources:[{url:'https://example.com/a',quote:Q}]};
const B={answer:'GARBAGE',sources:[{url:'https://example.com/b',quote:'never on this page at all, invented'}]};
const clearKeys=()=>{for(const k of [...kv.keys()]) if(k.startsWith('verify-retry:')) kv.delete(k);};
const park=async(w:any=A)=>{ clearKeys(); const d=await create(envKey,SRC); must((await deskFund(envKey,d)).status===200,'fund'); webStub=down; const r=await deliver(envKey,d.dealId,w); webStub=null; must(r.json.verifyStatus==='verify_unavailable','park '+JSON.stringify(r.json).slice(0,120)); return d; };


const REVERT={ok:false,error:'TX_REVERTED_ON_CHAIN'}; // vault: already settled; failed simulation, so no txHash
const realNow=Date.now;
// Move the clock and run the delivery lock's own expiry alarm, as Cloudflare would.
const later=async(id:string,min:number)=>{ Date.now=()=>realNow()+min*60_000; await locks.get(`desk-deliver:${id}`)?.alarm(); };
const reset=()=>{ Date.now=realNow; webStub=null; reply=()=>OK; };
const work=(id:string)=>kv.get(`deskwork:${id}`)!.slice(0,26);
// The payment lands but the connection drops. Every later release is rejected because the deal is already settled.
const paidButDropped=()=>{ let landed=false; reply=(b)=>{ if(b.fn!=='release') return OK; if(!landed){landed=true; throw new Error('connection lost after submit');} return REVERT; }; };
const LONG={deliveryWindowSeconds:86400};

await check('P. payment lands, connection drops, 11 min, retry runs, seller sends garbage -> original work survives', async()=>{
  const d=await park(); webStub=good; paidButDropped();
  await retryVerifyGatedDeals(envKey); await later(d.dealId,11); await retryVerifyGatedDeals(envKey);
  const r=await deliver(envKey,d.dealId,B); const w=work(d.dealId); reset();
  must(w.includes('GOOD'),`redelivery answered ${r.status} ${r.json.verifyStatus??r.json.error}; buyer would collect ${w}`);
});
await check('Q. same, but the seller is first after the lock expires', async()=>{
  const d=await park(); webStub=good; paidButDropped();
  await retryVerifyGatedDeals(envKey); await later(d.dealId,11);
  const r=await deliver(envKey,d.dealId,B); const w=work(d.dealId); reset();
  must(w.includes('GOOD'),`redelivery answered ${r.status} ${r.json.verifyStatus??r.json.error}; buyer would collect ${w}`);
});
await check('R. one outdated copy of the work does not end the retries', async()=>{
  const d=await park(); const k=`deskwork:${d.dealId}`; const g=KV.get; let once=true;
  KV.get=async(x:string)=>{ if(x===k&&once){once=false; return JSON.stringify({answer:'an earlier delivery',sources:A.sources});} return g(x); };
  webStub=good; await retryVerifyGatedDeals(envKey); KV.get=g; await retryVerifyGatedDeals(envKey); const n=sent('release'); reset();
  must(n===1,`releases after the copy caught up=${n}`);
});
await check('S. payment succeeds but locking it in fails -> seller cannot replace the paid work', async()=>{
  const d=await park(); webStub=good; const ns0=baseEnv.IDEMPOTENCY_DO; let boom=true;
  const env2:any={...envKey,IDEMPOTENCY_DO:{idFromName:ns0.idFromName,get:(id:string)=>({fetch:(u:string,i:any)=>{ if(boom&&String(id).startsWith('desk-deliver:')&&u.endsWith('/finalize')){boom=false; throw new Error('lock service unreachable');} return ns0.get(id).fetch(u,i); }})}};
  await retryVerifyGatedDeals(env2); must(sent('release')===1,'precondition: paid once'); reply=(b)=>b.fn==='release'?REVERT:OK;
  const r=await deliver(envKey,d.dealId,B); const w=work(d.dealId); reset();
  must(w.includes('GOOD'),`redelivery answered ${r.status} ${r.json.verifyStatus??r.json.error}; buyer would collect ${w}`);
});
await check('T. the retry index write fails at delivery -> the deal is still retried', async()=>{
  clearKeys(); const d=await create(envKey,SRC); must((await deskFund(envKey,d)).status===200,'fund'); const ns0=baseEnv.IDEMPOTENCY_DO;
  const env2:any={...envKey,IDEMPOTENCY_DO:{idFromName:ns0.idFromName,get:(id:string)=>({fetch:(u:string,i:any)=>{ if(u.endsWith('/vretry-add')) throw new Error('index unreachable'); return ns0.get(id).fetch(u,i); }})}};
  webStub=down; await deliver(env2,d.dealId,A); webStub=good; let wp:any;
  for(const m of [30,0]){ await (app as any).scheduled({cron:'*/2 * * * *',scheduledTime:Date.UTC(2026,11,31,20,m)},envKey,{waitUntil:(p:any)=>{wp=p;}}); await wp; }
  const n=sent('release'); reset(); must(n===1,`releases after a two-minute run and an hourly run=${n}; reminder in storage=${kv.has('verify-retry:'+d.dealId)}`);
});
await check('U. MCP release_deal can release a gated deal', async()=>{
  const r=await call(envKey,'POST','/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'}); const t=r.json.result.tools.find((t:any)=>t.name==='release_deal');
  must(/verify_result/.test(JSON.stringify(t.inputSchema)),'create_deal can turn the gate on, but release_deal has no way to send the Verify result');
});
console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
