// One real held desk deal, end to end, checked against the chain.
// Spends 1 USDC from the buyer: 0.98 to the provider, 0.02 fee.
//
//   npm run desk:live
//
// It makes two throwaway wallets, saves them in
// ~/.paylane/desk-test-wallets.json (readable by you only) and prints an
// address. Not in the working folder: a run in /tmp once lost its keys. Send exactly
// 1 USDC on Base there: that deposit is the go-ahead, the rest is automatic.
// Keys stay on this machine; only signatures are sent. No ETH is needed.
// Keep the file until you have moved the 0.98 USDC out of the provider wallet.
//
// Own wallets instead: BUYER_KEY=0x… PROVIDER_KEY=0x… CONFIRM_SPEND=1
declare const process: { env: Record<string, string | undefined>; exit(code: number): never };
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, http, parseAbi } from 'viem';
import { base } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { canonicalHash } from '../src/utils/canonical';
import { DEAL_INTENT_TYPES, deriveDealId, escrowDomain } from '../src/utils/dealIntent';
import { PERMIT_TYPES, deskAuthorizeMessage, deskDeliverMessage, deskWorkMessage, permitDomain } from '../src/utils/desk';

const WORKER = process.env.WORKER_URL ?? 'https://a2a-escrow-worker.colefarrar70.workers.dev';
const VAULT = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const RESERVED = ['0x890598dDD178a78cf840419c9121b412C7CCa0EC', '0x44b28353654bf6E94687aD3af17583263c2d6834'].map((a) => a.toLowerCase());
const AMOUNT = 1_000_000n;
const WORK = { answer: 'desk live test' };
const SCHEMA = { type: 'object', properties: { answer: { type: 'string', minLength: 5 } }, required: ['answer'], additionalProperties: false };
const ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function nonces(address) view returns (uint256)',
  'function deals(bytes32) view returns (address,address,uint256,uint64,uint8)', 'function refundOpensAt(bytes32) view returns (uint64)'
]);

let dealId = '';
function must(ok: unknown, what: string) {
  if (ok) return console.log(`  ok    ${what}`);
  console.log(`  FAIL  ${what}\n\nSTOPPED. Leave the desk off.${dealId ? ` Deal ${dealId}` : ''}`);
  process.exit(1);
}
const DIR = `${homedir()}/.paylane`;
// A file from an older version of this script is still used if present.
const FILE = existsSync('.desk-test-wallets.json') ? '.desk-test-wallets.json' : `${DIR}/desk-test-wallets.json`;
const auto = !process.env.BUYER_KEY && !process.env.PROVIDER_KEY;
if (auto && !existsSync(FILE)) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(FILE, JSON.stringify({ BUYER_KEY: generatePrivateKey(), PROVIDER_KEY: generatePrivateKey() }, null, 2), { mode: 0o600 });
  console.log(`Wallet keys saved in ${FILE}. BACK THIS FILE UP before sending money: no file, no refund.\n`);
}
const keys: Record<string, string | undefined> = auto ? JSON.parse(readFileSync(FILE, 'utf8')) : process.env;
const key = (name: string) => {
  const k = keys[name];
  if (!k || !/^0x[0-9a-fA-F]{64}$/.test(k)) { console.log(`Set ${name} to a 0x-prefixed private key.`); process.exit(1); }
  return privateKeyToAccount(k as `0x${string}`);
};
const buyer = key('BUYER_KEY');
const provider = key('PROVIDER_KEY');
const chain = createPublicClient({ chain: base, transport: http(process.env.RPC_URL ?? 'https://base-rpc.publicnode.com', { retryCount: 5 }) });
const usdc = (fn: 'balanceOf' | 'nonces', a: `0x${string}`) => chain.readContract({ address: USDC, abi: ABI, functionName: fn, args: [a] });
async function api(method: string, path: string, body?: unknown) {
  const r = await fetch(WORKER + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as any };
}
async function until(what: string, test: () => Promise<boolean>, seconds = 180) {
  for (let i = 0; i < seconds / 5; i++) { if (await test()) return must(true, what); await new Promise((r) => setTimeout(r, 5000)); }
  must(false, `${what} (waited ${seconds}s)`);
}

console.log(`buyer    ${buyer.address}\nprovider ${provider.address}\n\nPreflight`);
must(buyer.address !== provider.address, 'two different wallets');
must(!RESERVED.includes(buyer.address.toLowerCase()) && !RESERVED.includes(provider.address.toLowerCase()), 'neither is the owner or fee wallet');
const health = (await api('GET', '/health')).json;
must(health.ready === true && String(health.vault).toLowerCase() === VAULT.toLowerCase() && health.chainId === 8453, 'worker is ready on the v1 mainnet vault');
if (auto && (await usdc('balanceOf', buyer.address)) < AMOUNT) {
  console.log(`\nSend exactly 1 USDC on Base (not Ethereum) to:\n\n    ${buyer.address}\n\nWaiting up to 60 minutes. Ctrl+C is safe: run it again to continue.\n`);
  await until('1 USDC arrived', async () => (await usdc('balanceOf', buyer.address)) >= AMOUNT, 3600);
}
const before = { buyer: await usdc('balanceOf', buyer.address), provider: await usdc('balanceOf', provider.address), eth: await chain.getBalance({ address: buyer.address }) };
must(before.buyer >= AMOUNT, `buyer holds at least 1 USDC (has ${Number(before.buyer) / 1e6})`);
if (!auto && process.env.CONFIRM_SPEND !== '1') { console.log('\nDry run only: nothing created or signed. Add CONFIRM_SPEND=1 to spend 1 USDC.'); process.exit(0); }

console.log('\nCreate and fund');
const created = await api('POST', '/deals', { payer: buyer.address, payee: provider.address, amountRaw: String(AMOUNT), mode: 'held', expirySeconds: 900, deliveryWindowSeconds: 3600, expectedSchema: SCHEMA });
dealId = created.json.dealId ?? '';
must(created.status === 200 && dealId, `deal created ${dealId}`);
// Sign our own terms, never blindly what the server sent back.
const m = created.json.sign.dealIntent.message;
must(m.buyer === buyer.address.toLowerCase() && m.provider === provider.address.toLowerCase() && m.amount === String(AMOUNT) && m.mode === 1 && m.deliveryWindow === '3600', 'server returned the terms we asked for');
// Consent format (verifyRequired draft): the message binds the
// deal id, the Verify RULES hash — canonicalHash of the
// {schema, semantic, sourcesPath} triple — and the verifyRequired
// flag as its own signed field. Compute the hash from OUR schema
// (never trust the server's copy blindly), check the server's stored
// hash against it, then build the message from the local value.
const rulesHash = canonicalHash({ schema: SCHEMA, semantic: null, sourcesPath: null });
must(created.json.rulesHash === rulesHash, 'server rules hash matches the schema we sent');
const authMessage = deskAuthorizeMessage(dealId, rulesHash, false);
must(created.json.sign.deskAuthorization?.message === authMessage, 'desk authorization names this deal, its rules hash and verifyRequired=false');
const intent = { buyer: buyer.address, provider: provider.address, amount: String(AMOUNT), nonce: m.nonce, expiry: String(m.expiry), mode: 1, deliveryWindow: '3600' };
const signature = await buyer.signTypedData({ domain: escrowDomain(8453, VAULT), types: DEAL_INTENT_TYPES, primaryType: 'DealIntent', message: { ...intent, amount: AMOUNT, expiry: BigInt(m.expiry), deliveryWindow: 3600n } as any });
const nonce = await usdc('nonces', buyer.address);
const deadline = String(m.expiry);
const permitSig = await buyer.signTypedData({ domain: permitDomain(8453, USDC), types: PERMIT_TYPES, primaryType: 'Permit', message: { owner: buyer.address, spender: VAULT, value: AMOUNT, nonce, deadline: BigInt(deadline) } });
const permit = { deadline, nonce: String(nonce), signature: permitSig };
const noConsent = await api('POST', `/deals/${dealId}/desk/fund`, { intent, signature, permit });
must(noConsent.status === 401, `funding without buyer consent refused (${noConsent.status} ${noConsent.json.error})`);
const funded = await api('POST', `/deals/${dealId}/desk/fund`, { intent, signature, permit, deskAuthorization: await buyer.signMessage({ message: authMessage }) });
must(funded.status === 200 || funded.status === 202, `fund accepted (${funded.status} ${funded.json.status ?? funded.json.x402Status ?? funded.json.error} ${funded.json.details ?? ''}) ${funded.json.txHash ?? ''}`);
const onChainId = deriveDealId(intent as any);
const vaultStatus = async () => Number((await chain.readContract({ address: VAULT, abi: ABI, functionName: 'deals', args: [onChainId] }))[4]);
await until('vault holds the deal', async () => (await vaultStatus()) === 1);
await until('worker shows it funded', async () => (await api('GET', `/deals/${dealId}`)).json.deal?.status === 'funded');
const opens = Number(await chain.readContract({ address: VAULT, abi: ABI, functionName: 'refundOpensAt', args: [onChainId] }));
console.log(`        if anything below fails, anyone can refund the buyer after ${new Date(opens * 1000).toLocaleString()}`);

console.log('\nDeliver');
const deliver = async (w: unknown) => api('POST', `/deals/${dealId}/desk/deliver`, { deliverablePayload: w, providerSignature: await provider.signMessage({ message: deskDeliverMessage(dealId, canonicalHash(w as any)) }) });
const collect = async () => api('POST', `/deals/${dealId}/desk/work`, { buyerSignature: await buyer.signMessage({ message: deskWorkMessage(dealId) }) });
const early = await collect();
must(early.status === 409, `buyer cannot collect before paying (${early.status})`);
const junk = await deliver({ answer: 1 });
must(junk.status === 422 && (await vaultStatus()) === 1, `bad work refused and not paid (${junk.status})`);
const good = await deliver(WORK);
must(good.status === 200 || good.status === 202, `good work accepted (${good.status} ${good.json.status ?? good.json.x402Status ?? good.json.error}) ${good.json.txHash ?? ''}`);
await until('vault settled the deal', async () => (await vaultStatus()) === 2);

console.log('\nCollect and check the money');
await until('buyer can collect', async () => (await collect()).status === 200);
const got = (await collect()).json;
must(canonicalHash(got.deliverablePayload) === canonicalHash(WORK) && got.verdict?.outcome === 'pass', 'buyer received exactly the verified work, verdict pass');
await until('provider received 0.98 USDC', async () => (await usdc('balanceOf', provider.address)) - before.provider === 980_000n, 60);
must(before.buyer - (await usdc('balanceOf', buyer.address)) === AMOUNT, 'buyer paid exactly 1 USDC');
must((await chain.getBalance({ address: buyer.address })) === before.eth, 'buyer spent no ETH');
console.log(`\nPASSED. Deal ${dealId}\nOn-chain id ${onChainId}${auto ? `\nThe 0.98 USDC is in ${provider.address} (key in ${FILE})` : ''}`);
process.exit(0);
