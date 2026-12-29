// Gets the paid call listed on Coinbase's x402 marketplace.
//   npx tsx scripts/get-listed.ts          check only, spends nothing
//   npx tsx scripts/get-listed.ts --pay    also buys one real call: 0.005 USDC
// --pay needs WALLET_FILE: a JSON file holding PROVIDER_KEY or BUYER_KEY. The
// key is read here, used to sign, and never printed or sent.
declare const process: { env: Record<string, string | undefined>; argv: string[]; exit(code: number): never };
import { readFileSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
const WORKER = process.env.WORKER_URL ?? 'https://a2a-escrow-worker.colefarrar70.workers.dev';
const CDP = 'https://api.cdp.coinbase.com/platform/v2/x402';
const MAX = 5000n;
const stop = (m: string): never => { console.log(`STOPPED: ${m}`); process.exit(1); };
const dec = (s: string) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))));
const url = `${WORKER}/paid/check-work`;

const first = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
if (first.status === 503) stop('the Coinbase key is not set on the worker yet (CDP_API_KEY_ID and CDP_API_KEY_SECRET).');
if (first.status !== 402) stop(`expected 402, got ${first.status}. Is the new version deployed?`);
const offer = dec(first.headers.get('PAYMENT-REQUIRED') ?? stop('no PAYMENT-REQUIRED header'));
const need = offer.accepts[0];
console.log(`ok    asks for ${Number(need.amount) / 1e6} USDC, paid to ${need.payTo}`);
const v: any = await (await fetch(`${CDP}/validate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resource: url, method: 'POST' }) })).json();
console.log(v.valid ? 'ok    Coinbase accepts the listing format' : `Coinbase validator says:\n${JSON.stringify(v, null, 2).slice(0, 3000)}`);
if (!v.valid) stop('fix the listing before paying.');
if (!process.argv.includes('--pay')) { console.log('Ready. Run again with --pay to buy one call and get listed.'); process.exit(0); }

if (BigInt(need.amount) > MAX || need.network !== 'eip155:8453' || need.asset !== '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913') stop('the price or token is not what this script expects.');
const f = JSON.parse(readFileSync(process.env.WALLET_FILE ?? stop('set WALLET_FILE to your wallet file.'), 'utf8'));
const k = f.PROVIDER_KEY ?? f.BUYER_KEY;
if (!/^0x[0-9a-fA-F]{64}$/.test(k ?? '')) stop('no PROVIDER_KEY or BUYER_KEY in that file.');
const me = privateKeyToAccount(k);
console.log(`paying from ${me.address}`);
const now = Math.floor(Date.now() / 1000);
const nonce = `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}` as const;
const a = { from: me.address, to: need.payTo, value: String(need.amount), validAfter: String(now - 600), validBefore: String(now + need.maxTimeoutSeconds), nonce };
const signature = await me.signTypedData({
  domain: { name: need.extra.name, version: need.extra.version, chainId: 8453, verifyingContract: need.asset },
  types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
  primaryType: 'TransferWithAuthorization',
  message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) }
});
const pay = btoa(JSON.stringify({ x402Version: 2, resource: offer.resource.url ? { url: offer.resource.url } : undefined, accepted: need, payload: { signature, authorization: a } }));
const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'PAYMENT-SIGNATURE': pay }, body: JSON.stringify(offer.extensions.bazaar.info.input.body) });
if (!r.ok) stop(`payment refused (${r.status}): ${(await r.text()).slice(0, 400)}`);
const receipt = dec(r.headers.get('PAYMENT-RESPONSE') ?? stop('no payment receipt came back. Check the wallet before trying again.'));
console.log(`ok    paid: https://basescan.org/tx/${receipt.transaction}`);
const ext = r.headers.get('EXTENSION-RESPONSES');
if (ext) console.log(`listing status: ${JSON.stringify(dec(ext).bazaar ?? dec(ext))}`);
console.log('Waiting for the marketplace (up to 15 minutes)...');
for (let i = 0; i < 32; i++) {
  const m: any = await (await fetch(`${CDP}/discovery/merchant?payTo=${need.payTo}`)).json().catch(() => null);
  if (m?.resources?.length) { console.log('LISTED. Agents can find Paylane now.'); process.exit(0); }
  await new Promise((s) => setTimeout(s, 30_000));
}
console.log('Not showing yet. Run again later without --pay. Do not pay twice.');
