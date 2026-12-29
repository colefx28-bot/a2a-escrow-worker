// RPC failover, dedicated endpoint and secret redaction. No network.
// Run: npx tsx test/rpc.ts
declare const process: { exit(code: number): never };
import { createPublicClient, encodeAbiParameters, encodeFunctionResult, multicall3Abi, parseAbi } from 'viem';
import { base } from 'viem/chains';
import app from '../src/index';
import { configuredRpcUrl, endpointState, failoverTransport, MAINNET_RPC_URLS, rpcUrlsForEnv } from '../src/utils/rpc';

let failed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); console.log(`  PASS ${name}`); } catch (e: any) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
}
const must = (c: unknown, m: string) => { if (!c) throw new Error(m); };
const VAULT = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
const KEY = 'SUPERSECRETKEY123';
let seen: string[] = [];
const ok = (id: any, result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
const limited = () => new Response('{"error":"rate limited"}', { status: 429 });
async function withFetch<T>(handler: (url: string, body: any, signal?: AbortSignal) => any, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch; seen = [];
  (globalThis as any).fetch = async (u: any, i: any) => { const url = String(u?.url ?? u); seen.push(url); return handler(url, JSON.parse(i.body), i.signal); };
  try { return await fn(); } finally { globalThis.fetch = real; }
}
const client = (urls: string[], ms = 200) => createPublicClient({ chain: base, transport: failoverTransport(urls, ms) });
const throws = async (p: Promise<unknown>) => { try { await p; return null; } catch (e: any) { return e; } };

await check('a rate-limited endpoint costs one attempt, then the next answers', async () => {
  const id = await withFetch((u, b) => (u.includes('//a1.') ? limited() : ok(b.id, '0x2105')), () => client(['https://a1.test', 'https://b1.test']).getChainId());
  must(id === 8453 && seen.length === 2, `${id} after ${seen}`);
  must(endpointState('https://a1.test') === 'HTTP_429' && endpointState('https://b1.test') === 'ok', 'state not recorded');
});
await check('an endpoint that just failed is tried last', async () => {
  await withFetch((_, b) => ok(b.id, '0x2105'), () => client(['https://a1.test', 'https://b1.test']).getChainId());
  must(seen[0].includes('//b1.'), `first try ${seen[0]}`);
});
await check('a hanging endpoint costs one timeout', async () => {
  const t = Date.now();
  await withFetch((u, b, signal) => (u.includes('//a2.') ? new Promise((_, rej) => signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))) : ok(b.id, '0x2105')), () => client(['https://a2.test', 'https://b2.test']).getChainId());
  must(Date.now() - t < 600 && seen.length === 2, `${Date.now() - t} ms, ${seen.length} calls`);
});
await check('a brief refusal by every endpoint is retried once', async () => {
  let n = 0; await withFetch((_, b) => (++n <= 2 ? limited() : ok(b.id, '0x2105')), () => client(['https://a3.test', 'https://b3.test']).getChainId());
  must(n === 3, `${n} calls`);
});
await check('all down fails closed', async () => {
  must(await withFetch(() => limited(), () => throws(client(['https://a4.test', 'https://b4.test']).getChainId())), 'did not throw');
});
await check('a contract revert is final: no other endpoint is asked', async () => {
  const e = await withFetch((_, b) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: 3, message: 'execution reverted: NOT_HELD' } }), { headers: { 'content-type': 'application/json' } }), () => throws(client(['https://a5.test', 'https://b5.test']).call({ to: VAULT, data: '0x12345678' })));
  must(e && seen.length === 1 && /NOT_HELD|reverted/.test(e.message), `${seen.length} calls, ${e?.shortMessage}`);
});
await check('a signed transaction gets one round only', async () => {
  await withFetch(() => limited(), () => throws(client(['https://a6.test', 'https://b6.test']).request({ method: 'eth_sendRawTransaction', params: ['0x00'] } as any)));
  must(seen.length === 2, `${seen.length} sends`);
});
await check('the secret endpoint wins; an unusable value is ignored', () => {
  const secret = `https://base-mainnet.example.com/v2/${KEY}`;
  must(rpcUrlsForEnv({ BASE_RPC_SECRET_URL: ` ${secret}\n`, BASE_RPC_URL: MAINNET_RPC_URLS[0] })[0] === secret, 'secret not first');
  for (const bad of ['', KEY, 'http://insecure.example.com', 'base.example.com/x']) must(configuredRpcUrl({ BASE_RPC_SECRET_URL: bad, BASE_RPC_URL: 'https://x.test' }) === 'https://x.test', `accepted "${bad}"`);
});

const VIEW = parseAbi(['function f() view returns (uint256)']);
const uint = (v: bigint) => encodeFunctionResult({ abi: VIEW, functionName: 'f', result: v });
const addr = (a: string) => encodeAbiParameters([{ type: 'address' }], [a as `0x${string}`]);
const healthy = [uint(8453n), addr('0x890598dDD178a78cf840419c9121b412C7CCa0EC'), addr('0x44b28353654bf6E94687aD3af17583263c2d6834'), uint(0n), uint(3_000_000_000_000_000n)];
const env: any = { VAULT_ADDRESS: VAULT, BASE_RPC_SECRET_URL: `https://base-mainnet.example.com/v2/${KEY}`, RELAYER_ALLOW_MAINNET: '1' };
await check('health uses one RPC request and never shows the key', async () => {
  const text = await withFetch((_, b) => ok(b.id, encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: healthy.map((returnData) => ({ success: true, returnData })) })), async () => (await app.fetch(new Request('https://t/health'), env)).text());
  const h = JSON.parse(text);
  must(seen.length === 1, `${seen.length} requests`); must(!text.includes(KEY), 'API key exposed');
  must(h.checks.rpcDedicated === true && h.checks.vaultOwner && h.checks.relayerEthWei === '3000000000000000' && !h.problems.some((p: string) => /RPC|VAULT/.test(p)), JSON.stringify(h.problems));
});
console.log(failed ? `${failed} FAILED` : 'all passed'); process.exit(failed ? 1 : 0);
