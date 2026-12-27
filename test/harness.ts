// v1 smoke suite — run with: npm test   (npx tsx test/harness.ts)
// In-process: the worker app is invoked directly with mocked KV +
// Durable Object bindings, same pattern as test/universal.ts.
// No network, no deploy, no dev server.
//
// This replaces the old harness, which fetched http://localhost:8787
// (a wrangler dev server that usually isn't running) and hit the retired
// /v1/escrow/verify endpoint — it printed a connection error and still
// exited 0. That false-green is gone: this file fails loudly (exit 1)
// and its checks cover what the live v1 surface actually does.
//
// The old TEST 2 (replay rejection on the verify endpoint) does not map
// to the current code: POST /verify-escrow is a stateless signature
// check with no idempotency store, so re-submitting the same
// authorization verifies again. Replay protection lives in the deal
// settlement paths (one revenue record per KV key, one on-chain dealId),
// not in /verify-escrow. The re-submit check below pins that behavior
// so nobody re-adds a replay expectation to this endpoint by mistake.
// (No @types/node in this repo: Buffer/process are declared locally.)
declare const process: { exit(code: number): never };
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createPublicClient } from 'viem';
import { base } from 'viem/chains';
import app from '../src/index';
import {
  failoverTransport,
  rpcUrlsForChain,
  rpcUrlsForEnv,
  MAINNET_RPC_URLS,
  SEPOLIA_RPC_URLS
} from '../src/utils/rpc';

const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`;

// --- Mocks (same shape as test/universal.ts) ---------------------------
const kv = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kv.get(k) ?? null,
  put: async (k: string, v: string) => { kv.set(k, v); },
  list: async () => ({ keys: [], list_complete: true })
};
function mockNS(stub: any): any {
  return { idFromName: (n: string) => n, get: (_id: any) => stub };
}
// Functional in-memory IdempotencyDO (security review H2): the settle
// path claims a per-deal lock through this DO, so an empty stub would
// break every settle. Mirrors src/IdempotencyDO.ts semantics —
// reserve/finalize/release, one storage per instance name; alarms are
// ignored (tests never wait out the 60 s reservation window).
function makeIdempotencyStub(): any {
  const storage = new Map<string, any>();
  return {
    fetch: async (url: string, init: any) => {
      const action = new URL(url).pathname.replace('/', '');
      const { key, receipt } = JSON.parse(init.body);
      if (action === 'reserve') {
        const existing = storage.get(key);
        if (existing) {
          return new Response(JSON.stringify({ status: 'LOCKED', existing }), { status: 409 });
        }
        storage.set(key, { status: 'PENDING', reservedAt: Date.now() });
        return new Response(JSON.stringify({ status: 'RESERVED' }), { status: 200 });
      }
      if (action === 'finalize') {
        storage.set(key, { status: 'COMPLETED', receipt });
        return new Response(JSON.stringify({ status: 'SUCCESS' }), { status: 200 });
      }
      if (action === 'release') {
        storage.delete(key);
        return new Response(JSON.stringify({ status: 'RELEASED' }), { status: 200 });
      }
      // Security review 2026-12-27: daily-volume reservations, admin
      // gate and lock reset — mirror src/IdempotencyDO.ts semantics.
      if (action === 'reset') {
        storage.delete(key);
        return new Response(JSON.stringify({ status: 'RESET' }), { status: 200 });
      }
      if (action.startsWith('volume-') || action.startsWith('admin-')) {
        const b = JSON.parse(init.body);
        if (action === 'admin-check') {
          const k = `adminfail:${b.ip ?? 'unknown'}`;
          const now = Date.now();
          const rec = storage.get(k);
          if (rec && now - rec.windowStart < 60000 && rec.count >= 20) {
            return new Response(JSON.stringify({ status: 'RATE_LIMITED' }), { status: 429 });
          }
          const next = rec && now - rec.windowStart < 60000
            ? { count: rec.count + 1, windowStart: rec.windowStart }
            : { count: 1, windowStart: now };
          storage.set(k, next);
          return new Response(JSON.stringify({ status: 'ALLOWED', attempts: next.count }), { status: 200 });
        }
        if (action === 'admin-reset') {
          storage.delete(`adminfail:${b.ip ?? 'unknown'}`);
          return new Response(JSON.stringify({ status: 'RESET' }), { status: 200 });
        }
        const entries: Record<string, any> = storage.get('volume:entries') ?? {};
        const nowSec = Math.floor(Date.now() / 1000);
        for (const [id, e] of Object.entries(entries)) {
          const ttl = e.status === 'settled' ? 86400 : 1800;
          if (nowSec - e.at > ttl) delete entries[id];
        }
        const total = (): bigint => Object.values(entries).reduce((a: bigint, e: any) => a + BigInt(e.amountRaw), 0n);
        if (action === 'volume-reserve') {
          const amount = BigInt(b.amountRaw); const cap = BigInt(b.capRaw);
          const floor = BigInt(b.floorRaw ?? '0');
          const committed = total() > floor ? total() : floor;
          const existing = entries[b.id];
          if (existing?.status === 'settled') {
            storage.set('volume:entries', entries);
            return new Response(JSON.stringify({ status: 'ALREADY_COUNTED', committedRaw: committed.toString() }), { status: 409 });
          }
          const others = existing ? committed - BigInt(existing.amountRaw) : committed;
          if (others + amount > cap) {
            storage.set('volume:entries', entries);
            return new Response(JSON.stringify({ status: 'CAP_EXCEEDED', committedRaw: committed.toString(), capRaw: cap.toString() }), { status: 429 });
          }
          entries[b.id] = { amountRaw: amount.toString(), at: nowSec, status: 'reserved' };
          storage.set('volume:entries', entries);
          return new Response(JSON.stringify({ status: 'RESERVED', committedRaw: (others + amount).toString() }), { status: 200 });
        }
        if (action === 'volume-finalize') {
          if (entries[b.id]) entries[b.id] = { ...entries[b.id], status: 'settled', at: nowSec };
          storage.set('volume:entries', entries);
          return new Response(JSON.stringify({ status: 'SUCCESS', committedRaw: total().toString() }), { status: 200 });
        }
        if (action === 'volume-release') {
          if (entries[b.id]?.status === 'reserved') delete entries[b.id];
          storage.set('volume:entries', entries);
          return new Response(JSON.stringify({ status: 'RELEASED', committedRaw: total().toString() }), { status: 200 });
        }
      }
      return new Response('Invalid action', { status: 400 });
    }
  };
}
function makeIdempotencyNS(): any {
  const instances = new Map<string, any>();
  return {
    idFromName: (n: string) => n,
    get: (id: string) => {
      if (!instances.has(id)) instances.set(id, makeIdempotencyStub());
      return instances.get(id);
    }
  };
}
const env: any = {
  IDEMPOTENCY_DO: makeIdempotencyNS(),
  RELAYER_QUEUE: mockNS({ fetch: async () => new Response(JSON.stringify({ ok: true })) }),
  DEAL_EXPIRY: mockNS({ fetch: async () => new Response(JSON.stringify({ status: 'SCHEDULED' })) }),
  DEALS_KV: mockKV,
  VAULT_ADDRESS: '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f'
};

async function call(method: string, path: string, opts?: { body?: any }) {
  const req = new Request(`http://test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const res = await app.fetch(req, env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

// --- Signers -------------------------------------------------------------
const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey());

function randomNonce(): `0x${string}` {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
}

async function signReceiveWithAuthorization(signer: any, auth: any) {
  return signer.signTypedData({
    domain: { name: 'USD Coin', version: '2', chainId: 84532, verifyingContract: USDC_SEPOLIA },
    types: {
      ReceiveWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' }
      ]
    },
    primaryType: 'ReceiveWithAuthorization',
    message: {
      from: auth.from,
      to: auth.to,
      value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter),
      validBefore: BigInt(auth.validBefore),
      nonce: auth.nonce
    }
  });
}

// --- Runner --------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<boolean | void> | boolean | void) {
  try {
    const ok = await fn();
    if (ok === false) throw new Error('check returned false');
    passed++;
    console.log(`  PASS ${name}`);
  } catch (err: any) {
    failed++;
    failures.push(name);
    console.log(`  FAIL ${name}: ${err.message}`);
  }
}

function eq(a: any, b: any, msg = '') {
  if (a !== b) throw new Error(`expected ${JSON.stringify(b)}, got ${JSON.stringify(a)} ${msg}`);
}

async function main() {
  console.log('Paylane v1 smoke tests (mocked bindings, no network)');
  console.log(`buyer=${buyer.address} seller=${seller.address}`);

  const auth = {
    from: buyer.address,
    to: seller.address,
    value: '2500000', // 2.50 USDC
    validAfter: '0',
    validBefore: String(Math.floor(Date.now() / 1000) + 3600),
    nonce: randomNonce()
  };
  const sig = await signReceiveWithAuthorization(buyer, auth);

  await check('TEST 1: valid signed escrow verification -> VERIFIED with 1.5% fee', async () => {
    const r = await call('POST', '/verify-escrow', { body: { ...auth, signature: sig, chainId: 84532 } });
    eq(r.status, 200);
    eq(r.json.status, 'VERIFIED');
    eq(r.json.grossValueUsdc, '2.500000');
    eq(r.json.protocolFeeUsdc, '0.037500'); // 150 bps on 2.50 USDC
    eq(r.json.sellerPayoutUsdc, '2.462500');
    eq(r.json.feeRecipient, '0x44b28353654bf6E94687aD3af17583263c2d6834');
  });

  await check('TEST 2: re-submit of the same authorization still VERIFIES (stateless endpoint, no replay store here)', async () => {
    const r = await call('POST', '/verify-escrow', { body: { ...auth, signature: sig, chainId: 84532 } });
    eq(r.status, 200);
    eq(r.json.status, 'VERIFIED');
  });

  await check('TEST 3: tampered signature -> 422 INVALID', async () => {
    const tampered = { ...auth, value: '2600000', signature: sig, chainId: 84532 };
    const r = await call('POST', '/verify-escrow', { body: tampered });
    eq(r.status, 422);
    eq(r.json.status, 'INVALID');
    eq(r.json.error, 'SIGNATURE_VERIFICATION_FAILED');
  });

  await check('TEST 4: missing signature params -> 400', async () => {
    const r = await call('POST', '/verify-escrow', { body: { from: buyer.address, to: seller.address } });
    eq(r.status, 400);
    eq(r.json.error, 'MISSING_REQUIRED_SIGNATURE_PARAMETERS');
  });

  // --- RPC failover (2026-12-27): ordered endpoints, configured URL
  // first, chain family never widened, fallthrough on endpoint
  // failure, throw (fail closed) when every endpoint is down.
  await check('TEST 5: rpc failover list ordering + chain-family isolation', async () => {
    eq(JSON.stringify(rpcUrlsForEnv({})), JSON.stringify(SEPOLIA_RPC_URLS));
    eq(
      JSON.stringify(rpcUrlsForEnv({ VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d' })),
      JSON.stringify(MAINNET_RPC_URLS)
    );
    // Configured mainnet URL first, built-ins follow, no duplicates.
    const custom = rpcUrlsForChain(true, 'https://rpc.example.com');
    eq(custom[0], 'https://rpc.example.com');
    eq(custom.length, MAINNET_RPC_URLS.length + 1);
    const dup = rpcUrlsForChain(true, MAINNET_RPC_URLS[1]);
    eq(dup[0], MAINNET_RPC_URLS[1]);
    eq(dup.length, MAINNET_RPC_URLS.length);
    // A Sepolia configured URL never gains mainnet fallbacks.
    const sep = rpcUrlsForEnv({ BASE_RPC_URL: 'https://sepolia.example.com' });
    if (sep.some((u) => MAINNET_RPC_URLS.includes(u))) throw new Error('sepolia env gained mainnet endpoints');
  });

  await check('TEST 6: rpc failover falls through a dead endpoint; all-down throws', async () => {
    const realFetch = (globalThis as any).fetch;
    const seen: string[] = [];
    (globalThis as any).fetch = async (url: string, init: any) => {
      seen.push(String(url));
      if (String(url).includes('dead.example')) throw new Error('connect ECONNREFUSED');
      const body = JSON.parse(init.body);
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x2105' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    try {
      const client = createPublicClient({
        chain: base,
        transport: failoverTransport(['https://dead.example', 'https://alive.example'], 1000)
      });
      eq(await client.getChainId(), 8453);
      if (!seen[0].includes('dead.example')) throw new Error(`first attempt not dead endpoint: ${seen[0]}`);
      if (!seen[1].includes('alive.example')) throw new Error(`second attempt not alive endpoint: ${seen[1]}`);

      const downClient = createPublicClient({
        chain: base,
        transport: failoverTransport(['https://dead.example', 'https://dead2.example'], 1000)
      });
      // dead2.example would succeed under the stub above; make it fail too.
      (globalThis as any).fetch = async () => { throw new Error('connect ECONNREFUSED'); };
      let threw = false;
      try { await downClient.getChainId(); } catch { threw = true; }
      if (!threw) throw new Error('all-endpoints-down did not throw (must fail closed)');
    } finally {
      (globalThis as any).fetch = realFetch;
    }
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('harness crashed:', err);
  process.exit(1);
});
