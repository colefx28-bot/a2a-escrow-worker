// Mode-selection + safety-cap tests — run with: npm run test:limits
// (npx tsx test/limits.ts)
// Mocked KV + relayer, no network, no deploy. Covers the two changes that
// let held escrow run at ANY amount and cap deal size / daily volume:
//   - POST /deals explicit `mode` ("instant" | "held"), defaults unchanged
//   - explicit held below 25 USDC follows the FULL held path
//     (fund -> release, fund -> refund), never a silent instant fallback
//   - explicit instant at/above 25 USDC is rejected (instant settlement is
//     final: no hold window, no refund path)
//   - MAX_DEAL_USDC / DAILY_VOLUME_CAP_USDC enforcement at creation
// Plus the 2026-12-23 security-review patches that live in the same file:
//   - H2 settle idempotency lock (concurrent double-submit, one fund)
//   - M5 safety caps enforced on the bare /x402/settle path
//   - M6 intent-expiry bound at settle, L1 expirySeconds range, L2
//     milestone count cap
// (No @types/node in this repo: Buffer/process are declared locally.)
declare const Buffer: { from(s: string, enc?: string): { toString(enc: string): string } };
declare const process: { exit(code: number): never };
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import app from '../src/index';

const VAULT = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f' as `0x${string}`;
const MOCK_TX = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

// --- Mocks ---------------------------------------------------------------
function makeKV() {
  const map = new Map<string, string>();
  const mock: any = {
    get: async (k: string) => map.get(k) ?? null,
    put: async (k: string, v: string) => { map.set(k, v); },
    list: async (opts: any = {}) => {
      const prefix = opts?.prefix ?? '';
      const keys = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      return { keys: keys.map((name) => ({ name })), list_complete: true };
    }
  };
  return { map, mock };
}
const relayerCalls: any[] = [];
const mockRelayerStub = {
  fetch: async (_url: string, init: any) => {
    relayerCalls.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, txHash: MOCK_TX }));
  }
};
const mockExpiryStub = { fetch: async () => new Response(JSON.stringify({ status: 'SCHEDULED' })) };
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
function makeEnv(vars?: Record<string, string>, relayer: any = mockRelayerStub) {
  const { map, mock } = makeKV();
  const env: any = {
    IDEMPOTENCY_DO: makeIdempotencyNS(),
    RELAYER_QUEUE: mockNS(relayer),
    DEAL_EXPIRY: mockNS(mockExpiryStub),
    DEALS_KV: mock,
    VAULT_ADDRESS: VAULT,
    ...(vars ?? {})
  };
  return { env, kvMap: map };
}
const main = makeEnv();

async function call(env: any, method: string, path: string, opts?: { body?: any; headers?: Record<string, string> }) {
  const req = new Request(`http://test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(opts?.headers ?? {}) },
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

const SCHEMA = {
  type: 'object',
  properties: { taskStatus: { type: 'string' } },
  required: ['taskStatus']
};

const DEAL_INTENT_TYPES = {
  DealIntent: [
    { name: 'buyer', type: 'address' },
    { name: 'provider', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expiry', type: 'uint64' },
    { name: 'mode', type: 'uint8' },
    { name: 'deliveryWindow', type: 'uint64' }
  ]
} as const;
const ESCROW_DOMAIN = { name: 'A2AEscrowMonopolyEngine', version: '6', chainId: 84532, verifyingContract: VAULT } as const;

function randomNonce(): `0x${string}` {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
}

const RELEASE_APPROVAL_TYPES = {
  ReleaseApproval: [{ name: 'dealId', type: 'bytes32' }]
} as const;

/** Buyer release authorization (H1): ReleaseApproval over the ON-CHAIN deal id. */
async function signReleaseApproval(signer: any, onChainDealId: string) {
  return signer.signTypedData({
    domain: ESCROW_DOMAIN,
    types: RELEASE_APPROVAL_TYPES,
    primaryType: 'ReleaseApproval',
    message: { dealId: onChainDealId }
  });
}

async function createAndFund(env: any, body: any) {
  const r0 = await call(env, 'POST', '/deals', { body });
  if (r0.status !== 200) throw new Error(`create failed: ${r0.status} ${JSON.stringify(r0.json)}`);
  const intent = {
    buyer: buyer.address.toLowerCase(),
    provider: seller.address.toLowerCase(),
    amount: body.amountRaw,
    nonce: randomNonce(),
    expiry: String(Math.floor(Date.now() / 1000) + 3600),
    mode: r0.json.mode === 'held' ? 1 : 0, // signed mode must match the deal (2026-12-24)
    deliveryWindow: '0'
  };
  const sig = await buyer.signTypedData({
    domain: ESCROW_DOMAIN,
    types: DEAL_INTENT_TYPES,
    primaryType: 'DealIntent',
    message: { buyer: intent.buyer as `0x${string}`, provider: intent.provider as `0x${string}`, amount: BigInt(intent.amount), nonce: intent.nonce, expiry: BigInt(intent.expiry), mode: intent.mode, deliveryWindow: BigInt(intent.deliveryWindow ?? '0') }
  });
  const r1 = await call(env, 'POST', '/v2/x402/settle', { body: { dealId: r0.json.dealId, intent, signature: sig } });
  return { create: r0.json, settle: r1 };
}

// --- Bare x402 helpers (M5 tests) -----------------------------------------
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`;

async function signEIP3009(signer: any, auth: any) {
  return signer.signTypedData({
    domain: { name: 'USD Coin', version: '2', chainId: 84532, verifyingContract: USDC_SEPOLIA },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' }
      ]
    },
    primaryType: 'TransferWithAuthorization',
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

/** A fully-signed bare-x402 settle request for `value` atomic USDC. */
async function x402Settle(env: any, value: string) {
  const auth = {
    from: buyer.address,
    to: seller.address,
    value,
    validAfter: '0',
    validBefore: String(Math.floor(Date.now() / 1000) + 3600),
    nonce: randomNonce()
  };
  const authSig = await signEIP3009(buyer, auth);
  const intent = {
    buyer: buyer.address.toLowerCase(),
    provider: seller.address.toLowerCase(),
    amount: value,
    nonce: auth.nonce,
    expiry: auth.validBefore,
    mode: 0,
    deliveryWindow: '0' // bare x402 path settles instantly (fundAndSettle)
  };
  const intentSig = await buyer.signTypedData({
    domain: ESCROW_DOMAIN,
    types: DEAL_INTENT_TYPES,
    primaryType: 'DealIntent',
    message: { buyer: intent.buyer as `0x${string}`, provider: intent.provider as `0x${string}`, amount: BigInt(intent.amount), nonce: intent.nonce, expiry: BigInt(intent.expiry), mode: intent.mode, deliveryWindow: BigInt(intent.deliveryWindow ?? '0') }
  });
  const xpay = Buffer.from(JSON.stringify({
    x402Version: 1, scheme: 'exact', network: 'base-sepolia',
    payload: { signature: authSig, authorization: auth, intentSignature: intentSig }
  })).toString('base64');
  return call(env, 'POST', '/x402/settle', { headers: { 'X-PAYMENT': xpay } });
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

async function main_() {
  console.log('Paylane mode-selection + safety-cap tests (mocked bindings, no network)');
  const base = { payer: buyer.address, payee: seller.address, expectedSchema: SCHEMA };

  await check('default mode unchanged: 5 USDC -> instant, 30 USDC -> held', async () => {
    const small = await call(main.env, 'POST', '/deals', { body: { ...base, amountRaw: '5000000' } });
    eq(small.status, 200);
    eq(small.json.mode, 'instant');
    eq(small.json.modeRequested, undefined);
    const big = await call(main.env, 'POST', '/deals', { body: { ...base, amountRaw: '30000000' } });
    eq(big.status, 200);
    eq(big.json.mode, 'held');
  });

  await check('explicit held below 25: full held path (fund -> release), held fee schedule', async () => {
    const before = relayerCalls.length;
    const { create, settle } = await createAndFund(main.env, { ...base, amountRaw: '5000000', mode: 'held' });
    eq(create.mode, 'held');
    eq(create.modeRequested, 'held');
    // Held schedule under 100 USDC = 200 bps -> 100000 on 5 USDC.
    eq(create.feeRaw, '100000');
    eq(settle.status, 200);
    eq(settle.json.x402Status, 'FUNDED_PENDING_RELEASE');
    eq(relayerCalls[before].fn, 'fund'); // NOT fundAndSettle — no instant fallback
    const g = await call(main.env, 'GET', `/deals/${create.dealId}`);
    const releaseSig = await signReleaseApproval(buyer, g.json.deal.onChainDealId);
    const rel = await call(main.env, 'POST', `/deals/${create.dealId}/release`, {
      body: { deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: releaseSig }
    });
    eq(rel.status, 200);
    eq(rel.json.status, 'RELEASED');
    eq(relayerCalls[relayerCalls.length - 1].fn, 'release');
    const rev = await call(main.env, 'GET', `/revenue/${create.dealId}`);
    eq(rev.status, 200);
    eq(rev.json.mode, 'held');
    eq(rev.json.feeRaw, '100000');
  });

  await check('explicit held below 25: refund after expiry returns full principal, zero fee', async () => {
    const { create, settle } = await createAndFund(main.env, { ...base, amountRaw: '5000000', mode: 'held' });
    eq(settle.json.x402Status, 'FUNDED_PENDING_RELEASE');
    // Age the deal past expiry directly in KV (the DO/cron sweep is mocked out).
    const key = `deal:${create.dealId}`;
    const rec = JSON.parse(main.kvMap.get(key)!);
    rec.createdAt = Math.floor(Date.now() / 1000) - 7200;
    main.kvMap.set(key, JSON.stringify(rec));
    const r = await call(main.env, 'POST', `/deals/${create.dealId}/refund`, { body: {} });
    eq(r.status, 200);
    eq(r.json.status, 'REFUNDED');
    eq(r.json.feeRaw, '0');
    eq(r.json.refundedAmountRaw, '5000000');
    eq(relayerCalls[relayerCalls.length - 1].fn, 'refund');
  });

  await check('explicit instant below 25 -> accepted as instant', async () => {
    const r = await call(main.env, 'POST', '/deals', { body: { ...base, amountRaw: '5000000', mode: 'instant' } });
    eq(r.status, 200);
    eq(r.json.mode, 'instant');
    eq(r.json.modeRequested, 'instant');
  });

  await check('explicit instant at/above 25 -> 400, nothing stored, relayer untouched', async () => {
    const dealsBefore = [...main.kvMap.keys()].filter((k) => k.startsWith('deal:')).length;
    const relBefore = relayerCalls.length;
    for (const amountRaw of ['25000000', '30000000']) {
      const r = await call(main.env, 'POST', '/deals', { body: { ...base, amountRaw, mode: 'instant' } });
      eq(r.status, 400);
      eq(r.json.error, 'INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD');
    }
    eq([...main.kvMap.keys()].filter((k) => k.startsWith('deal:')).length, dealsBefore);
    eq(relayerCalls.length, relBefore);
  });

  await check('invalid mode -> 400 INVALID_MODE_MUST_BE_INSTANT_OR_HELD', async () => {
    const r = await call(main.env, 'POST', '/deals', { body: { ...base, amountRaw: '5000000', mode: 'escrow' } });
    eq(r.status, 400);
    eq(r.json.error, 'INVALID_MODE_MUST_BE_INSTANT_OR_HELD');
  });

  await check('milestones + explicit instant -> 400; milestones + explicit held below 25 -> held', async () => {
    const bad = await call(main.env, 'POST', '/deals', {
      body: { ...base, amountRaw: '2000000', mode: 'instant', milestones: ['1000000', '1000000'] }
    });
    eq(bad.status, 400);
    eq(bad.json.error, 'MILESTONES_REQUIRE_HELD_MODE');
    const good = await call(main.env, 'POST', '/deals', {
      body: { ...base, amountRaw: '2000000', mode: 'held', milestones: ['1000000', '1000000'] }
    });
    eq(good.status, 200);
    eq(good.json.mode, 'held');
  });

  await check('per-deal cap (default 100): 150 rejected, exactly 100 accepted', async () => {
    const { env } = makeEnv();
    const over = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '150000000' } });
    eq(over.status, 400);
    eq(over.json.error, 'DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT');
    eq(over.json.maxDealUsdc, '100.000000');
    const at = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '100000000' } });
    eq(at.status, 200);
  });

  await check('per-deal cap env override + invalid value falls back to default', async () => {
    const raised = makeEnv({ MAX_DEAL_USDC: '200' });
    eq((await call(raised.env, 'POST', '/deals', { body: { ...base, amountRaw: '150000000' } })).status, 200);
    const lowered = makeEnv({ MAX_DEAL_USDC: '10' });
    const r = await call(lowered.env, 'POST', '/deals', { body: { ...base, amountRaw: '20000000' } });
    eq(r.status, 400);
    eq(r.json.error, 'DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT');
    eq(r.json.maxDealUsdc, '10.000000');
    const garbage = makeEnv({ MAX_DEAL_USDC: 'not-a-number' });
    eq((await call(garbage.env, 'POST', '/deals', { body: { ...base, amountRaw: '150000000' } })).status, 400);
    eq((await call(garbage.env, 'POST', '/deals', { body: { ...base, amountRaw: '50000000' } })).status, 200);
  });

  await check('daily cap (default 500): trailing-24h settled + new deal enforced; refunds and old records excluded', async () => {
    const { env, kvMap } = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    const seed = (id: string, amountRaw: string, mode: string, settledAt: number, resolution?: string) => {
      const rec = {
        dealId: id, amountRaw, feeRaw: '0', feeSinkShare: '0', referrerShare: '0', referrer: null,
        mode, taskType: 'seed', payer: buyer.address.toLowerCase(), payee: seller.address.toLowerCase(),
        settledAt, chainId: 84532, bpsCharged: 100, ...(resolution ? { resolution } : {})
      };
      kvMap.set(`revenue:${id}`, JSON.stringify(rec));
    };
    seed('seed-a', '450000000', 'instant', now); // counts: 450
    seed('seed-b', '400000000', 'refund', now); // excluded: refund
    seed('seed-c', '400000000', 'instant', now - 90000); // excluded: older than 24h
    seed('seed-d', '400000000', 'dispute', now, 'refund'); // excluded: dispute refunded
    const over = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '60000000' } });
    eq(over.status, 400);
    eq(over.json.error, 'DAILY_VOLUME_CAP_EXCEEDED');
    eq(over.json.settledLast24hRaw, '450000000');
    eq(over.json.dailyVolumeCapUsdc, '500.000000');
    const atCap = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '50000000' } });
    eq(atCap.status, 200); // 450 + 50 = 500, not over
  });

  await check('daily cap env override: DAILY_VOLUME_CAP_USDC=1000 admits what the default rejects', async () => {
    const { env, kvMap } = makeEnv({ DAILY_VOLUME_CAP_USDC: '1000' });
    const now = Math.floor(Date.now() / 1000);
    kvMap.set('revenue:seed-x', JSON.stringify({
      dealId: 'seed-x', amountRaw: '450000000', feeRaw: '0', feeSinkShare: '0', referrerShare: '0',
      referrer: null, mode: 'instant', taskType: 'seed', payer: buyer.address.toLowerCase(),
      payee: seller.address.toLowerCase(), settledAt: now, chainId: 84532, bpsCharged: 100
    }));
    eq((await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '60000000' } })).status, 200);
  });

  await check('discovery surfaces describe explicit mode + caps truthfully', async () => {
    const aj = await call(main.env, 'GET', '/.well-known/agent.json');
    eq(aj.status, 200);
    if (!String(aj.json.dealModes.held).includes('ANY amount')) throw new Error('agent.json held text must say ANY amount');
    if (!String(aj.json.dealModes.instant).includes('INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD')) {
      throw new Error('agent.json instant text must name the rejection error');
    }
    eq(aj.json.limits.maxDealUsdc, '100.000000');
    eq(aj.json.limits.dailyVolumeCapUsdc, '500.000000');
    const reg = await call(main.env, 'GET', '/registry');
    eq(reg.json.thresholds.maxDealUsdc, '100.000000');
    eq(reg.json.thresholds.dailyVolumeCapUsdc, '500.000000');
    const custom = makeEnv({ MAX_DEAL_USDC: '250', DAILY_VOLUME_CAP_USDC: '750' });
    const aj2 = await call(custom.env, 'GET', '/.well-known/agent.json');
    eq(aj2.json.limits.maxDealUsdc, '250.000000');
    eq(aj2.json.limits.dailyVolumeCapUsdc, '750.000000');
  });

  // --- Security-review patch coverage (H2, M5, M6, L1, L2) -----------------

  await check('H2: two simultaneous settles with DIFFERENT intents -> exactly one reaches the relayer', async () => {
    // Slow relayer (75 ms) holds the winner inside its submit while the
    // loser arrives — the exact window H2 closes. Without the DO lock both
    // settles read status 'created' and both fund on-chain.
    const slowCalls: any[] = [];
    const slowRelayer = {
      fetch: async (_url: string, init: any) => {
        slowCalls.push(JSON.parse(init.body));
        await new Promise((r) => setTimeout(r, 75));
        return new Response(JSON.stringify({ ok: true, txHash: MOCK_TX }));
      }
    };
    const { env } = makeEnv(undefined, slowRelayer);
    const created = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '5000000', mode: 'held' } });
    eq(created.status, 200);
    const dealId = created.json.dealId;
    const mkSettle = async () => {
      const intent = {
        buyer: buyer.address.toLowerCase(),
        provider: seller.address.toLowerCase(),
        amount: '5000000',
        nonce: randomNonce(), // fresh nonce per attempt — the retry pattern from H2
        expiry: String(Math.floor(Date.now() / 1000) + 3600),
        mode: 1,
        deliveryWindow: '0' // deal above was created with mode: 'held'
      };
      const sig = await buyer.signTypedData({
        domain: ESCROW_DOMAIN,
        types: DEAL_INTENT_TYPES,
        primaryType: 'DealIntent',
        message: { buyer: intent.buyer as `0x${string}`, provider: intent.provider as `0x${string}`, amount: BigInt(intent.amount), nonce: intent.nonce, expiry: BigInt(intent.expiry), mode: intent.mode, deliveryWindow: BigInt(intent.deliveryWindow ?? '0') }
      });
      return call(env, 'POST', '/v2/x402/settle', { body: { dealId, intent, signature: sig } });
    };
    const [r1, r2] = await Promise.all([mkSettle(), mkSettle()]);
    const statuses = [r1.status, r2.status].sort();
    eq(JSON.stringify(statuses), JSON.stringify([200, 409]));
    const loser = r1.status === 409 ? r1 : r2;
    eq(loser.json.reason, 'SETTLE_IN_PROGRESS');
    const winner = r1.status === 200 ? r1 : r2;
    eq(winner.json.x402Status, 'FUNDED_PENDING_RELEASE');
    eq(slowCalls.filter((c) => c.fn === 'fund').length, 1); // exactly ONE on-chain fund
    // After the winner completes, a third settle is stopped by the KV
    // status check and still nothing more reaches the relayer.
    const third = await mkSettle();
    eq(third.status, 409);
    eq(third.json.reason, 'DEAL_ALREADY_PROCESSED');
    eq(slowCalls.filter((c) => c.fn === 'fund').length, 1);
  });

  await check('M5: bare /x402/settle enforces the per-deal cap (150 USDC -> 400, relayer untouched)', async () => {
    const { env } = makeEnv();
    const relBefore = relayerCalls.length;
    const r = await x402Settle(env, '150000000');
    eq(r.status, 400);
    eq(r.json.error, 'DEAL_EXCEEDS_MAX_DEAL_USDC');
    eq(r.json.maxDealUsdc, '100.000000');
    eq(relayerCalls.length, relBefore);
  });

  await check('M5: bare /x402/settle enforces the daily cap (450 settled + 60 -> 429, relayer untouched)', async () => {
    const { env, kvMap } = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    kvMap.set('revenue:seed-cap', JSON.stringify({
      dealId: 'seed-cap', amountRaw: '450000000', feeRaw: '0', feeSinkShare: '0', referrerShare: '0',
      referrer: null, mode: 'instant', taskType: 'seed', payer: buyer.address.toLowerCase(),
      payee: seller.address.toLowerCase(), settledAt: now, chainId: 84532, bpsCharged: 100
    }));
    const relBefore = relayerCalls.length;
    const r = await x402Settle(env, '60000000');
    eq(r.status, 429);
    eq(r.json.error, 'DAILY_VOLUME_CAP_EXCEEDED');
    eq(r.json.settledLast24hRaw, '450000000');
    eq(relayerCalls.length, relBefore);
  });

  await check('M5: bare /x402/settle within caps still settles (2.5 USDC -> 200)', async () => {
    const { env } = makeEnv();
    const relBefore = relayerCalls.length;
    const r = await x402Settle(env, '2500000');
    eq(r.status, 200);
    eq(r.json.success, true);
    eq(relayerCalls.length, relBefore + 1);
    eq(relayerCalls[relayerCalls.length - 1].fn, 'fundAndSettle');
  });

  await check('M6: intent expiry far beyond the deal expiry -> 400 at settle, relayer untouched', async () => {
    const { env } = makeEnv();
    const created = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '5000000' } });
    eq(created.status, 200);
    const intent = {
      buyer: buyer.address.toLowerCase(),
      provider: seller.address.toLowerCase(),
      amount: '5000000',
      nonce: randomNonce(),
      expiry: String(Math.floor(Date.now() / 1000) + 86400), // deal expires in 3600 s
      mode: 0,
      deliveryWindow: '0' // 5 USDC default deal is instant
    };
    const sig = await buyer.signTypedData({
      domain: ESCROW_DOMAIN,
      types: DEAL_INTENT_TYPES,
      primaryType: 'DealIntent',
      message: { buyer: intent.buyer as `0x${string}`, provider: intent.provider as `0x${string}`, amount: BigInt(intent.amount), nonce: intent.nonce, expiry: BigInt(intent.expiry), mode: intent.mode, deliveryWindow: BigInt(intent.deliveryWindow ?? '0') }
    });
    const relBefore = relayerCalls.length;
    const r = await call(env, 'POST', '/v2/x402/settle', { body: { dealId: created.json.dealId, intent, signature: sig } });
    eq(r.status, 400);
    eq(r.json.reason, 'INTENT_EXPIRY_EXCEEDS_DEAL_EXPIRY');
    eq(relayerCalls.length, relBefore);
  });

  await check('L1: expirySeconds must be an integer in [60, 7776000] when provided', async () => {
    const { env } = makeEnv();
    for (const bad of [30, 0, -5, 3600.5, 7776001, '3600']) {
      const r = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '1000000', expirySeconds: bad } });
      eq(r.status, 400, `expirySeconds=${JSON.stringify(bad)}`);
      eq(r.json.error, 'INVALID_EXPIRY_SECONDS');
    }
    const atMin = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '1000000', expirySeconds: 60 } });
    eq(atMin.status, 200);
    eq(atMin.json.expirySeconds, 60);
    const atMax = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '1000000', expirySeconds: 7776000 } });
    eq(atMax.status, 200);
    const omitted = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '1000000' } });
    eq(omitted.status, 200);
    eq(omitted.json.expirySeconds, 3600); // default unchanged
  });

  await check('L2: milestone count capped at 100 (101 -> 400, 100 -> 200)', async () => {
    const { env } = makeEnv();
    const tooMany = await call(env, 'POST', '/deals', {
      body: { ...base, amountRaw: '1010000', mode: 'held', milestones: Array(101).fill('10000') }
    });
    eq(tooMany.status, 400);
    eq(tooMany.json.error, 'TOO_MANY_MILESTONES');
    const atCap = await call(env, 'POST', '/deals', {
      body: { ...base, amountRaw: '1000000', mode: 'held', milestones: Array(100).fill('10000') }
    });
    eq(atCap.status, 200);
    eq(atCap.json.mode, 'held');
  });

  await check('CAPS: unfunded creations cannot grief the daily cap (security review 2026-12-27)', async () => {
    // Deal creation is unauthenticated: when 'created' deals counted
    // as committed volume, 5 fake $100 creations exhausted the
    // $500/day cap for everyone for 24h. Creation is now advisory
    // (settled + funded only); enforcement is the atomic volume
    // reservation at settle time.
    const { env } = makeEnv();
    for (let i = 0; i < 6; i++) {
      const r = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '100000000' } });
      eq(r.status, 200, `create ${i + 1} of 6 must not be cap-blocked by unfunded deals`);
    }
  });

  await check('CAPS: parallel settles cannot race past the daily cap (atomic volume reservation)', async () => {
    // 6 parallel $100 bare settles against a $500 cap: exactly 5 may
    // reach the relayer. The old KV-read cap check let all 6 through.
    const { env } = makeEnv();
    const relBefore = relayerCalls.length;
    const results = await Promise.all(
      Array.from({ length: 6 }, () => x402Settle(env, '100000000'))
    );
    eq(results.filter((r) => r.status === 200).length, 5, 'exactly 5 settles succeed');
    eq(results.filter((r) => r.status === 429).length, 1, 'the 6th is cap-rejected');
    eq(relayerCalls.length, relBefore + 5, 'only 5 submissions reach the relayer');
  });

  await check('SCHEMA: $async / boolean / nested-quantifier schemas rejected at creation', async () => {
    const { env } = makeEnv();
    const asyncSchema = await call(env, 'POST', '/deals', {
      body: { ...base, amountRaw: '1000000', expectedSchema: { $async: true, type: 'object', required: ['x'] } }
    });
    eq(asyncSchema.status, 400, '$async schema must be rejected (Promise-truthy validator bypass)');
    const boolSchema = await call(env, 'POST', '/deals', {
      body: { ...base, amountRaw: '1000000', expectedSchema: true }
    });
    eq(boolSchema.status, 400, 'boolean true schema accepts any deliverable');
    const redos = await call(env, 'POST', '/deals', {
      body: { ...base, amountRaw: '1000000', expectedSchema: { type: 'object', properties: { x: { type: 'string', pattern: '(a+)+$' } } } }
    });
    eq(redos.status, 400, 'catastrophic-backtracking pattern must be rejected');
    const zero = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '0' } });
    eq(zero.status, 400, 'zero amount is a clean 400, not a 500');
  });

  await check('ADMIN: parallel secret guesses are throttled atomically (20/min/IP)', async () => {
    const { env } = makeEnv({ ADMIN_SECRET: 'test-admin-secret-value' });
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        call(env, 'POST', '/admin/premium', {
          body: { buyer: buyer.address, premium: true },
          headers: { 'X-Admin-Secret': 'wrong', 'CF-Connecting-IP': '203.0.113.7' }
        })
      )
    );
    const compared = results.filter((r) => r.status === 403).length;
    const throttled = results.filter((r) => r.status === 429).length;
    if (compared > 20) throw new Error(`expected at most 20 secret comparisons, got ${compared}`);
    eq(compared + throttled, 30);
  });

  await check('CAPS: settle-time recheck blocks a settle that would breach the cap', async () => {
    const { env, kvMap } = makeEnv();
    const created = await call(env, 'POST', '/deals', { body: { ...base, amountRaw: '100000000' } });
    eq(created.status, 200);
    eq(created.json.mode, 'held'); // 100 USDC is at/above the held threshold
    const nowS = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 5; i++) {
      const seedId = `0x${'ee'.repeat(31)}0${i}`;
      kvMap.set(`deal:${seedId}`, JSON.stringify({
        dealId: seedId, amountRaw: '100000000', status: 'funded', createdAt: nowS
      }));
    }
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '100000000', nonce: randomNonce(), expiry: String(nowS + 1800),
      mode: 1, deliveryWindow: '0'
    };
    const sig = await buyer.signTypedData({
      domain: ESCROW_DOMAIN, types: DEAL_INTENT_TYPES, primaryType: 'DealIntent',
      message: { buyer: intent.buyer as `0x${string}`, provider: intent.provider as `0x${string}`, amount: BigInt(intent.amount), nonce: intent.nonce as `0x${string}`, expiry: BigInt(intent.expiry), mode: intent.mode, deliveryWindow: 0n }
    });
    const relBefore = relayerCalls.length;
    const r = await call(env, 'POST', '/v2/x402/settle', { body: { dealId: created.json.dealId, intent, signature: sig } });
    eq(r.status, 400);
    eq(r.json.reason, 'DAILY_VOLUME_CAP_EXCEEDED');
    eq(relayerCalls.length, relBefore, 'no relayer call may happen past the cap');
  });

  await check('BARE SETTLE: the same signed payment twice -> second is 409 (idempotency lock)', async () => {
    const { env } = makeEnv();
    const auth = {
      from: buyer.address, to: seller.address, value: '2500000',
      validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 3600),
      nonce: randomNonce()
    };
    const authSig = await signEIP3009(buyer, auth);
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: auth.value, nonce: auth.nonce, expiry: auth.validBefore,
      mode: 0, deliveryWindow: '0'
    };
    const intentSig = await buyer.signTypedData({
      domain: ESCROW_DOMAIN, types: DEAL_INTENT_TYPES, primaryType: 'DealIntent',
      message: { buyer: intent.buyer as `0x${string}`, provider: intent.provider as `0x${string}`, amount: BigInt(intent.amount), nonce: intent.nonce as `0x${string}`, expiry: BigInt(intent.expiry), mode: intent.mode, deliveryWindow: 0n }
    });
    const xpay = Buffer.from(JSON.stringify({
      x402Version: 1, scheme: 'exact', network: 'base-sepolia',
      payload: { signature: authSig, authorization: auth, intentSignature: intentSig }
    })).toString('base64');
    const first = await call(env, 'POST', '/x402/settle', { headers: { 'X-PAYMENT': xpay } });
    eq(first.status, 200);
    const second = await call(env, 'POST', '/x402/settle', { headers: { 'X-PAYMENT': xpay } });
    eq(second.status, 409);
    eq(second.json.error, 'SETTLE_ALREADY_COMPLETED');
  });

  await check('BARE SETTLE: not-yet-valid authorization -> 422 PAYMENT_NOT_YET_VALID', async () => {
    const { env } = makeEnv();
    const nowS = Math.floor(Date.now() / 1000);
    const auth = {
      from: buyer.address, to: seller.address, value: '2500000',
      validAfter: String(nowS + 600), validBefore: String(nowS + 3600),
      nonce: randomNonce()
    };
    const authSig = await signEIP3009(buyer, auth);
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: auth.value, nonce: auth.nonce, expiry: auth.validBefore,
      mode: 0, deliveryWindow: '0'
    };
    const intentSig = await buyer.signTypedData({
      domain: ESCROW_DOMAIN, types: DEAL_INTENT_TYPES, primaryType: 'DealIntent',
      message: { buyer: intent.buyer as `0x${string}`, provider: intent.provider as `0x${string}`, amount: BigInt(intent.amount), nonce: intent.nonce as `0x${string}`, expiry: BigInt(intent.expiry), mode: intent.mode, deliveryWindow: 0n }
    });
    const xpay = Buffer.from(JSON.stringify({
      x402Version: 1, scheme: 'exact', network: 'base-sepolia',
      payload: { signature: authSig, authorization: auth, intentSignature: intentSig }
    })).toString('base64');
    const relBefore = relayerCalls.length;
    const r = await call(env, 'POST', '/x402/settle', { headers: { 'X-PAYMENT': xpay } });
    eq(r.status, 422);
    eq(r.json.error, 'PAYMENT_NOT_YET_VALID');
    eq(relayerCalls.length, relBefore);
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}

main_().catch((err) => {
  console.error('limits suite crashed:', err);
  process.exit(1);
});
