// Monetization tests — run with: npx tsx test/monetization.ts
// (or: npm run test:monetization)
// Mocked KV + relayer, no network, no deploy. Covers the 7.1.0-monetized
// surface: shared fee module math, /fees/quote, premium admin, referrer
// splits, revenue recording + /revenue aggregation, dispute fee vs free
// refund, /services, and the agent.json monetization block.
// (No @types/node in this repo: Buffer/process are declared locally.)
declare const Buffer: { from(s: string, enc?: string): { toString(enc: string): string } };
declare const process: { exit(code: number): never };
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import app from '../src/index';
import { atomicToUsdc, quoteDisputeFee, quoteFee } from '../src/utils/fees';
import { recordRevenue } from '../src/utils/revenue';
import { deriveDealId, splitReleaseApprovalMessage, SPLIT_RELEASE_APPROVAL_TYPES } from '../src/utils/dealIntent';

const VAULT = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f' as `0x${string}`;
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`;
const MOCK_TX = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ADMIN_SECRET = 'test-admin-secret';

// --- Mocks ---------------------------------------------------------------
const kv = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kv.get(k) ?? null,
  put: async (k: string, v: string, _opts?: any) => { kv.set(k, v); },
  list: async (opts: any = {}) => {
    const prefix = opts?.prefix ?? '';
    const all = [...kv.keys()].filter((k) => k.startsWith(prefix)).sort();
    const startIdx = opts?.cursor ? Math.max(0, all.findIndex((k) => k > opts.cursor)) : 0;
    const from = startIdx < 0 ? all.length : startIdx;
    const limit = opts?.limit ?? 1000;
    const slice = all.slice(from, from + limit);
    const complete = from + slice.length >= all.length;
    return { keys: slice.map((name) => ({ name })), list_complete: complete, cursor: complete ? undefined : slice[slice.length - 1] };
  }
};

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
function makeEnv(admin: boolean): any {
  return {
    IDEMPOTENCY_DO: makeIdempotencyNS(),
    RELAYER_QUEUE: mockNS(mockRelayerStub),
    DEAL_EXPIRY: mockNS(mockExpiryStub),
    DEALS_KV: mockKV,
    VAULT_ADDRESS: VAULT,
    ...(admin ? { ADMIN_SECRET } : {})
  };
}
const envAdmin = makeEnv(true);
const envNoAdmin = makeEnv(false);

// v2-vault env (any non-v1 VAULT_ADDRESS): chainIdForVault -> 8453, and
// the v2-only endpoints (milestone/split/dispute) stop 501ing. Shares
// the same mock KV + relayer as the v1 envs, so deals seeded once are
// visible through both.
const V2_VAULT = '0x2222222222222222222222222222222222222222' as `0x${string}`;
const ESCROW_DOMAIN_V2 = { name: 'A2AEscrowMonopolyEngine', version: '6', chainId: 8453, verifyingContract: V2_VAULT } as const;
function makeEnvV2(admin: boolean): any {
  return { ...makeEnv(admin), VAULT_ADDRESS: V2_VAULT };
}
const envV2Admin = makeEnvV2(true);
// v2 env whose relayer always fails — for chain/worker state consistency.
const failingRelayerStub = {
  fetch: async (_url: string, _init: any) =>
    new Response(JSON.stringify({ ok: false, error: 'execution reverted' }))
};
const envV2FailingRelayer: any = {
  ...makeEnv(true),
  VAULT_ADDRESS: V2_VAULT,
  RELAYER_QUEUE: mockNS(failingRelayerStub)
};

async function call(method: string, path: string, opts?: { body?: any; headers?: Record<string, string>; env?: any }) {
  const env = opts?.env ?? envAdmin;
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
const referrer = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const premiumBuyer = privateKeyToAccount(generatePrivateKey());
const volumeBuyer = privateKeyToAccount(generatePrivateKey());
const aggReferrer = privateKeyToAccount(generatePrivateKey());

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

async function signIntent(signer: any, intent: any) {
  // D5: signed window must match the deal (held 86400 / instant 3600 default).
  intent.deliveryWindow ??= intent.mode === 1 ? '86400' : '3600';
  return signer.signTypedData({
    domain: ESCROW_DOMAIN,
    types: DEAL_INTENT_TYPES,
    primaryType: 'DealIntent',
    message: {
      buyer: intent.buyer,
      provider: intent.provider,
      amount: BigInt(intent.amount),
      nonce: intent.nonce,
      expiry: BigInt(intent.expiry),
      mode: intent.mode,
      deliveryWindow: BigInt(intent.deliveryWindow ?? '0')
    }
  });
}

const RELEASE_APPROVAL_TYPES = {
  ReleaseApproval: [{ name: 'dealId', type: 'bytes32' }]
} as const;
const MILESTONE_RELEASE_APPROVAL_TYPES = {
  MilestoneReleaseApproval: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'milestoneIndex', type: 'uint256' }
  ]
} as const;
const DISPUTE_RAISE_TYPES = {
  DisputeRaise: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'raiser', type: 'address' }
  ]
} as const;

/** Buyer ReleaseApproval on the v1 env (domain chainId 84532). */
async function signReleaseApproval(signer: any, onChainDealId: string) {
  return signer.signTypedData({
    domain: ESCROW_DOMAIN,
    types: RELEASE_APPROVAL_TYPES,
    primaryType: 'ReleaseApproval',
    message: { dealId: onChainDealId }
  });
}

/** Party DisputeRaise on the v2 env (domain chainId 8453). */
async function signDisputeRaise(signer: any, onChainDealId: string) {
  return signer.signTypedData({
    domain: ESCROW_DOMAIN_V2,
    types: DISPUTE_RAISE_TYPES,
    primaryType: 'DisputeRaise',
    message: { dealId: onChainDealId, raiser: signer.address }
  });
}

/** Buyer MilestoneReleaseApproval on the v2 env. */
async function signMilestoneApprovalV2(signer: any, onChainDealId: string, milestoneIndex: number) {
  return signer.signTypedData({
    domain: ESCROW_DOMAIN_V2,
    types: MILESTONE_RELEASE_APPROVAL_TYPES,
    primaryType: 'MilestoneReleaseApproval',
    message: { dealId: onChainDealId, milestoneIndex: BigInt(milestoneIndex) }
  });
}

async function signEIP3009(signer: any, auth: any) {
  return signer.signTypedData({
    domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_SEPOLIA },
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
      from: auth.from, to: auth.to, value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore), nonce: auth.nonce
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

const SCHEMA = { type: 'object', properties: { taskStatus: { type: 'string' } }, required: ['taskStatus'] };
const now = () => Math.floor(Date.now() / 1000);

function countRevenueRecords(pred: (r: any) => boolean): number {
  let n = 0;
  for (const [k, v] of kv) {
    if (!k.startsWith('revenue:')) continue;
    if (pred(JSON.parse(v))) n++;
  }
  return n;
}

async function settleInstant(dealId: string, amount: string, signer: any, extraIntent: any = {}) {
  const intent = {
    buyer: buyer.address.toLowerCase(),
    provider: seller.address.toLowerCase(),
    amount, nonce: randomNonce(),
    expiry: String(now() + 3600),
    mode: 0, // settleInstant settles instant deals
    ...extraIntent
  };
  const sig = await signIntent(signer, intent);
  return call('POST', '/v2/x402/settle', {
    body: { dealId, intent, signature: sig, deliverablePayload: { taskStatus: 'COMPLETED' } }
  });
}

async function seedFundedHeldDeal(overrides: any = {}) {
  const dealId = randomNonce();
  const intent: any = {
    buyer: buyer.address.toLowerCase(),
    provider: seller.address.toLowerCase(),
    amount: '30000000', nonce: randomNonce(),
    expiry: String(now() + 3600),
    mode: 1 // seeded deal is held
  };
  const deal = {
    dealId,
    payer: buyer.address.toLowerCase(),
    payee: seller.address.toLowerCase(),
    amountRaw: '30000000',
    expectedSchema: SCHEMA,
    mode: 'held',
    status: 'funded',
    expirySeconds: 3600,
    createdAt: now() - 7200, // expired
    taskType: 'seeded-held',
    milestones: ['10000000', '20000000'],
    releasedMilestones: [],
    intent,
    onChainDealId: deriveDealId(intent),
    ...overrides
  };
  await mockKV.put(`deal:${dealId}`, JSON.stringify(deal));
  return deal;
}

async function main() {
  console.log('Paylane monetization tests (mocked bindings, no network)');
  console.log(`buyer=${buyer.address} seller=${seller.address} referrer=${referrer.address}`);

  // --- Pure fee math ------------------------------------------------------
  await check('quoteFee instant: 1/10/100/1000 USDC (150 flat, Dec-23 schedule)', async () => {
    let q = quoteFee('1000000', false);
    eq(q.fee, '15000'); eq(q.net, '985000'); eq(q.bpsCharged, 150);
    eq(q.referrerShare, '0'); eq(q.feeSinkShare, '15000');
    q = quoteFee('10000000', false);
    eq(q.fee, '150000'); eq(q.net, '9850000'); eq(q.bpsCharged, 150);
    q = quoteFee('100000000', false);
    eq(q.fee, '1500000'); eq(q.bpsCharged, 150);
    q = quoteFee('1000000000', false);
    eq(q.fee, '15000000'); eq(q.bpsCharged, 150);
    // no instant tier anymore: an amount just under the old 10 USDC
    // boundary pays the same flat 150 bps
    q = quoteFee('9999999', false);
    eq(q.bpsCharged, 150); eq(q.fee, '149999');
  });

  await check('quoteFee held: 200/150 schedule (tier at 100 USDC)', async () => {
    let q = quoteFee('1000000', true);
    eq(q.fee, '20000'); eq(q.bpsCharged, 200); eq(q.net, '980000');
    q = quoteFee('10000000', true);
    eq(q.fee, '200000'); eq(q.bpsCharged, 200);
    q = quoteFee('100000000', true);
    eq(q.fee, '1500000'); eq(q.bpsCharged, 150);
  });

  await check('quoteFee minimum fee: instant 0.001 / held 0.01 USDC, capped at the amount', async () => {
    // 0.1 USDC instant: raw fee 1,500 is above the instant minimum
    // (1,000, since 2026-12-24) -> the percentage stands.
    let q = quoteFee('100000', false);
    eq(q.fee, '1500'); eq(q.net, '98500'); eq(q.bpsCharged, 150);
    // 0.1 USDC held: raw fee 2,000 -> held minimum 10,000 binds.
    q = quoteFee('100000', true);
    eq(q.fee, '10000'); eq(q.net, '90000'); eq(q.bpsCharged, 200);
    // Brief's sanity checks: held 1 USDC -> 0.02 (minimum not binding);
    // held 0.25 USDC -> 200 bps = 0.005 -> held minimum binds -> 0.01.
    q = quoteFee('1000000', true);
    eq(q.fee, '20000');
    q = quoteFee('250000', true);
    eq(q.fee, '10000'); eq(q.net, '240000');
    // 0.005 USDC instant: raw fee 75 -> instant minimum 1,000 binds.
    q = quoteFee('5000', false);
    eq(q.fee, '1000'); eq(q.net, '4000');
    // 0.005 USDC held: held minimum capped at the amount itself.
    q = quoteFee('5000', true);
    eq(q.fee, '5000'); eq(q.net, '0');
    // 0.0005 USDC instant: below even the instant minimum -> capped at amount.
    q = quoteFee('500', false);
    eq(q.fee, '500'); eq(q.net, '0');
    // Premium never pays the minimum.
    q = quoteFee('5000', false, '0', true);
    eq(q.fee, '0'); eq(q.net, '5000');
  });

  await check('quoteFee milestone slice: tier on DEAL TOTAL (2026-11-10)', async () => {
    // 5 USDC slice of a 200 USDC deal: high tier (150), NOT the slice low tier (200).
    let q = quoteFee('5000000', true, '0', false, false, '200000000');
    eq(q.bpsCharged, 150); eq(q.fee, '75000'); eq(q.net, '4925000');
    // Same slice inside an 8 USDC deal stays low-tier.
    q = quoteFee('5000000', true, '0', false, false, '8000000');
    eq(q.bpsCharged, 200); eq(q.fee, '100000');
    // No tierAmount: tier falls back to the quoted amount (whole-deal behavior).
    q = quoteFee('5000000', true);
    eq(q.bpsCharged, 200); eq(q.fee, '100000');
    // Referrer split applies to the deal-total-tiered fee (20% of 75,000).
    q = quoteFee('5000000', true, '0', false, true, '200000000');
    eq(q.fee, '75000'); eq(q.referrerShare, '15000'); eq(q.feeSinkShare, '60000');
  });

  await check('recordRevenue milestone: fee on slice, tier on deal total', async () => {
    // Direct recordRevenue (the HTTP milestone path is 501 on the v1
    // vault, so it cannot be exercised end-to-end here). Fresh payer so
    // the volume write cannot pollute the shared buyer used later.
    const freshPayer = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    const rec = await recordRevenue(envAdmin, {
      dealId: randomNonce(),
      amountRaw: '5000000', // the slice
      dealTotalRaw: '200000000', // the deal total (>= 100 USDC -> high tier)
      mode: 'milestone',
      payer: freshPayer,
      payee: seller.address.toLowerCase(),
      milestoneIndex: 0
    });
    eq(rec.feeRaw, '75000'); eq(rec.bpsCharged, 150); eq(rec.amountRaw, '5000000');
    // Same slice, small deal total: low tier.
    const rec2 = await recordRevenue(envAdmin, {
      dealId: randomNonce(),
      amountRaw: '5000000',
      dealTotalRaw: '8000000',
      mode: 'milestone',
      payer: freshPayer,
      payee: seller.address.toLowerCase(),
      milestoneIndex: 0
    });
    eq(rec2.feeRaw, '100000'); eq(rec2.bpsCharged, 200);
  });

  await check('quoteFee volume discounts: thresholds + floor', async () => {
    // below 10k lifetime: no discount (instant base is a flat 150 now)
    eq(quoteFee('100000000', false, '9999999999').bpsCharged, 150);
    // exactly 10k lifetime: -50 bps
    let q = quoteFee('100000000', false, '10000000000');
    eq(q.bpsCharged, 100); eq(q.fee, '1000000');
    q = quoteFee('1000000', false, '10000000000');
    eq(q.bpsCharged, 100); eq(q.fee, '10000');
    // exactly 100k lifetime: -100 bps (floor 25 no longer binds under the
    // Dec-23 schedule — the lowest reachable rate is 50 bps)
    q = quoteFee('100000000', false, '100000000000');
    eq(q.bpsCharged, 50); eq(q.fee, '500000');
    q = quoteFee('1000000', false, '100000000000');
    eq(q.bpsCharged, 50); eq(q.fee, '5000'); // raw 5,000 stands — above the 1,000 instant minimum
    // held also gets the discount
    q = quoteFee('100000000', true, '100000000000');
    eq(q.bpsCharged, 50); eq(q.fee, '500000');
  });

  await check('quoteFee premium = 0 fee', async () => {
    const q = quoteFee('100000000', false, '0', true, true);
    eq(q.fee, '0'); eq(q.net, '100000000'); eq(q.bpsCharged, 0);
    eq(q.referrerShare, '0'); eq(q.feeSinkShare, '0');
  });

  await check('quoteFee referrer 80/20 split', async () => {
    const q = quoteFee('2000000', false, '0', false, true);
    eq(q.fee, '30000'); eq(q.referrerShare, '6000'); eq(q.feeSinkShare, '24000');
    const q2 = quoteFee('2000000', false, '0', false, false);
    eq(q2.referrerShare, '0'); eq(q2.feeSinkShare, '30000');
  });

  await check('quoteDisputeFee flat 100 bps, NEVER shared with referrer (reconciled contract rule)', async () => {
    const q = quoteDisputeFee('30000000', false);
    eq(q.fee, '300000'); eq(q.bpsCharged, 100); eq(q.net, '29700000');
    eq(q.referrerShare, '0'); eq(q.feeSinkShare, '300000');
    const q2 = quoteDisputeFee('30000000', true);
    eq(q2.referrerShare, '0'); eq(q2.feeSinkShare, '300000');
    // dispute fee ignores premium/volume by design (fees.ts G4/G5)
    const q3 = quoteDisputeFee('1000000', false);
    eq(q3.fee, '10000');
  });

  await check('atomicToUsdc exact decimal formatting', async () => {
    eq(atomicToUsdc('25000'), '0.025000');
    eq(atomicToUsdc('100000000'), '100.000000');
    eq(atomicToUsdc('0'), '0.000000');
  });

  // --- HTTP: version + agent.json ----------------------------------------
  await check('health reports 7.1.0-monetized', async () => {
    const r = await call('GET', '/health');
    eq(r.status, 200);
    eq(r.json.version, '7.1.0-monetized');
  });

  await check('agent.json has monetization block + new endpoints', async () => {
    const r = await call('GET', '/.well-known/agent.json');
    eq(r.status, 200);
    eq(r.json.version, '7.1.0-monetized');
    const m = r.json.monetization;
    eq(m.feeSchedule.instant.bps, 150);
    eq(m.feeSchedule.instant.flat, true);
    eq(m.feeSchedule.held.under100UsdcBps, 200);
    eq(m.feeSchedule.held.atOrAbove100UsdcBps, 150);
    eq(m.feeSchedule.instantMinimumFeeAtomic, '1000');
    eq(m.feeSchedule.heldMinimumFeeAtomic, '10000');
    eq(m.feeSchedule.dispute.bps, 100);
    // M4 (2026-12-25): on the v1-configured default env the v2-only
    // fee features must be advertised as UNAVAILABLE — the v1 vault
    // charges the base schedule to everyone.
    eq(m.volumeTiers.available, false);
    eq(m.premium.available, false);
    eq(m.referral.available, false);
    // The same document served under a v2-vault env carries the full
    // monetization blocks.
    const r2 = await call('GET', '/.well-known/agent.json', { env: envV2Admin });
    const m2 = r2.json.monetization;
    eq(m2.volumeTiers.discount10kUsdcLifetimeBps, -50);
    eq(m2.volumeTiers.discount100kUsdcLifetimeBps, -100);
    eq(m2.volumeTiers.floorBps, 25);
    eq(m2.premium.feeBps, 0);
    eq(m2.referral.referrerShareOfFeeBps, 2000);
    eq(r.json.endpoints.feeQuote, 'GET /fees/quote');
    eq(r.json.endpoints.revenue, 'GET /revenue');
    eq(r.json.endpoints.revenueByDeal, 'GET /revenue/:dealId');
    eq(r.json.endpoints.setPremium, 'POST /admin/premium');
    eq(r.json.endpoints.createService, 'POST /services');
    eq(r.json.endpoints.listServices, 'GET /services');
    eq(r.json.endpoints.openDispute, 'POST /deals/:id/dispute');
    eq(r.json.endpoints.resolveDispute, 'POST /deals/:id/dispute/resolve');
  });

  await check('registry carries held/dispute/volume/premium/referral fees', async () => {
    const r = await call('GET', '/registry');
    eq(r.status, 200);
    eq(r.json.fees.heldUnder100UsdcBps, 200);
    eq(r.json.fees.heldAtOrAbove100UsdcBps, 150);
    eq(r.json.fees.instantBps, 150);
    eq(r.json.fees.instantMinimumFeeAtomic, '1000');
    eq(r.json.fees.heldMinimumFeeAtomic, '10000');
    eq(r.json.fees.disputeBps, 100);
    // M4: v1-configured env zeroes the v2-only fee fields.
    eq(r.json.fees.volumeDiscount10kBps, 0);
    eq(r.json.fees.volumeDiscount100kBps, 0);
    eq(r.json.fees.volumeDiscountFloorBps, 0);
    eq(r.json.fees.premiumBps, null);
    eq(r.json.fees.referrerShareOfFeeBps, 0);
    eq(r.json.fees.configuredVaultVersion, 'v1');
    const r2 = await call('GET', '/registry', { env: envV2Admin });
    eq(r2.json.fees.volumeDiscount10kBps, 50);
    eq(r2.json.fees.volumeDiscount100kBps, 100);
    eq(r2.json.fees.volumeDiscountFloorBps, 25);
    eq(r2.json.fees.premiumBps, 0);
    eq(r2.json.fees.referrerShareOfFeeBps, 2000);
    eq(r2.json.fees.configuredVaultVersion, 'v2');
  });

  // --- HTTP: /fees/quote --------------------------------------------------
  await check('GET /fees/quote instant vs held at 2 USDC', async () => {
    const r = await call('GET', '/fees/quote?amount=2000000&held=false');
    eq(r.status, 200);
    eq(r.json.amountUsdc, '2.000000');
    eq(r.json.feeUsdc, '0.030000');
    eq(r.json.netUsdc, '1.970000');
    eq(r.json.bpsCharged, 150);
    eq(r.json.mode, 'instant');
    eq(r.json.premium, false);
    const h = await call('GET', '/fees/quote?amount=2000000&held=true');
    eq(h.json.feeUsdc, '0.040000');
    eq(h.json.bpsCharged, 200);
    eq(h.json.mode, 'held');
  });

  await check('GET /fees/quote validation errors', async () => {
    eq((await call('GET', '/fees/quote')).status, 400);
    eq((await call('GET', '/fees/quote?amount=0')).status, 400);
    eq((await call('GET', '/fees/quote?amount=abc')).status, 400);
    eq((await call('GET', '/fees/quote?amount=1000000&buyer=not-an-address')).status, 400);
    eq((await call('GET', '/fees/quote?amount=1000000&referrer=0x123')).status, 400);
    eq((await call('GET', '/fees/quote?amount=1000000&dealTotal=0')).status, 400);
    eq((await call('GET', '/fees/quote?amount=1000000&dealTotal=abc')).status, 400);
  });

  await check('GET /fees/quote dealTotal: slice tier on deal total (2026-11-10)', async () => {
    // 5 USDC slice, held, no dealTotal: low tier (200) on the slice.
    const plain = await call('GET', '/fees/quote?amount=5000000&held=true');
    eq(plain.status, 200);
    eq(plain.json.bpsCharged, 200);
    eq(plain.json.feeUsdc, '0.100000');
    // Same slice with dealTotal=200 USDC: high tier (150) from the total.
    const withTotal = await call('GET', '/fees/quote?amount=5000000&held=true&dealTotal=200000000');
    eq(withTotal.status, 200);
    eq(withTotal.json.bpsCharged, 150);
    eq(withTotal.json.feeUsdc, '0.075000');
    eq(withTotal.json.netUsdc, '4.925000');
    eq(withTotal.json.dealTotalRaw, '200000000');
    eq(withTotal.json.dealTotalUsdc, '200.000000');
  });

  await check('GET /fees/quote reflects KV-tracked volume discount', async () => {
    await mockKV.put(`volume:${volumeBuyer.address.toLowerCase()}`, '10000000000'); // 10k USDC
    const r = await call('GET', `/fees/quote?amount=100000000&buyer=${volumeBuyer.address}`, { env: envV2Admin });
    eq(r.status, 200);
    eq(r.json.bpsCharged, 100);
    eq(r.json.feeUsdc, '1.000000');
    eq(r.json.buyerVolumeUsdc, '10000.000000');
    // M4: the SAME buyer/volume under the v1-configured env quotes the
    // base rate — the v1 vault has no volume discount to honor.
    const r1 = await call('GET', `/fees/quote?amount=100000000&buyer=${volumeBuyer.address}`);
    eq(r1.json.bpsCharged, 150);
    eq(r1.json.feeUsdc, '1.500000');
  });

  // --- HTTP: premium admin ------------------------------------------------
  await check('POST /admin/premium 503 without ADMIN_SECRET', async () => {
    const r = await call('POST', '/admin/premium', {
      body: { buyer: premiumBuyer.address, premium: true },
      headers: { 'X-Admin-Secret': ADMIN_SECRET },
      env: envNoAdmin
    });
    eq(r.status, 503);
    eq(r.json.error, 'PREMIUM_ADMIN_DISABLED');
  });

  await check('POST /admin/premium auth + validation, quote reflects premium', async () => {
    // Premium lives on the v2 vault: this whole flow runs on envV2Admin
    // (M4 fix, 2026-12-25). The set/unset now also submit
    // setPremiumAgent through the relayer (mock returns ok).
    const noSecret = await call('POST', '/admin/premium', { body: { buyer: premiumBuyer.address, premium: true }, env: envV2Admin });
    eq(noSecret.status, 403);
    const wrongSecret = await call('POST', '/admin/premium', {
      body: { buyer: premiumBuyer.address, premium: true },
      headers: { 'X-Admin-Secret': 'wrong' },
      env: envV2Admin
    });
    eq(wrongSecret.status, 403);
    const badBuyer = await call('POST', '/admin/premium', {
      body: { buyer: '0x123', premium: true },
      headers: { 'X-Admin-Secret': ADMIN_SECRET },
      env: envV2Admin
    });
    eq(badBuyer.status, 400);
    const badFlag = await call('POST', '/admin/premium', {
      body: { buyer: premiumBuyer.address, premium: 'yes' },
      headers: { 'X-Admin-Secret': ADMIN_SECRET },
      env: envV2Admin
    });
    eq(badFlag.status, 400);

    const relayerBefore = relayerCalls.length;
    const set = await call('POST', '/admin/premium', {
      body: { buyer: premiumBuyer.address, premium: true },
      headers: { 'X-Admin-Secret': ADMIN_SECRET },
      env: envV2Admin
    });
    eq(set.status, 200);
    eq(set.json.premium, true);
    // The flag went ON-CHAIN via the relayer, not just into KV.
    eq(relayerCalls.length, relayerBefore + 1);
    eq(relayerCalls[relayerCalls.length - 1].fn, 'setPremiumAgent');
    const q = await call('GET', `/fees/quote?amount=100000000&buyer=${premiumBuyer.address}`, { env: envV2Admin });
    eq(q.json.premium, true);
    eq(q.json.bpsCharged, 0);
    eq(q.json.feeUsdc, '0.000000');
    eq(q.json.netUsdc, '100.000000');

    const unset = await call('POST', '/admin/premium', {
      body: { buyer: premiumBuyer.address, premium: false },
      headers: { 'X-Admin-Secret': ADMIN_SECRET },
      env: envV2Admin
    });
    eq(unset.json.premium, false);
    const q2 = await call('GET', `/fees/quote?amount=100000000&buyer=${premiumBuyer.address}`, { env: envV2Admin });
    eq(q2.json.premium, false);
    eq(q2.json.bpsCharged, 150);
  });

  await check('POST /admin/premium on v1 vault -> 501, no KV flag written', async () => {
    const r = await call('POST', '/admin/premium', {
      body: { buyer: premiumBuyer.address, premium: true },
      headers: { 'X-Admin-Secret': ADMIN_SECRET }
    });
    eq(r.status, 501);
    eq(r.json.error, 'PREMIUM_NOT_SUPPORTED_ON_V1_VAULT');
    eq(await mockKV.get(`premium:${premiumBuyer.address.toLowerCase()}`), '0');
  });

  // --- POST /deals: fee quote + referrer ----------------------------------
  await check('POST /deals includes fee quote and stores referrer', async () => {
    const r = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '2000000',
        expectedSchema: SCHEMA, taskType: 'code-review', referrer: referrer.address
      }
    });
    eq(r.status, 200);
    eq(r.json.feeRaw, '30000');
    eq(r.json.bpsCharged, 150);
    eq(r.json.feeQuote.feeRaw, '30000');
    eq(r.json.feeQuote.netRaw, '1970000');
    // M4: default env is the v1 vault — it has NO referrer split, so
    // the quote must show the full fee to the sink even though the
    // referrer is recorded on the deal.
    eq(r.json.feeQuote.referrerShareRaw, '0');
    eq(r.json.feeQuote.feeSinkShareRaw, '30000');
    eq(r.json.referrer, referrer.address.toLowerCase());
    const g = await call('GET', `/deals/${r.json.dealId}`);
    eq(g.json.deal.referrer, referrer.address.toLowerCase());
    (globalThis as any).__refDealId = r.json.dealId;

    // Under a v2-vault env the same creation quotes the 80/20 split.
    const r2 = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '2000000',
        expectedSchema: SCHEMA, taskType: 'code-review', referrer: referrer.address
      },
      env: envV2Admin
    });
    eq(r2.status, 200);
    eq(r2.json.feeQuote.referrerShareRaw, '6000');
    eq(r2.json.feeQuote.feeSinkShareRaw, '24000');
    (globalThis as any).__refDealIdV2 = r2.json.dealId;
  });


  await check('POST /deals invalid referrer -> 400', async () => {
    const r = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '1000000',
        expectedSchema: SCHEMA, referrer: '0x123'
      }
    });
    eq(r.status, 400);
    eq(r.json.error, 'INVALID_REFERRER_ADDRESS');
  });

  // --- Instant settle: referrer 80/20 revenue record ----------------------
  await check('instant settle records revenue with 80/20 referrer split', async () => {
    // Full v2 flow (M4): deal created under envV2Admin above, settled
    // under the same env with an intent signed for the v2 domain.
    const dealId = (globalThis as any).__refDealIdV2;
    const before = relayerCalls.length;
    const intent = {
      buyer: buyer.address.toLowerCase(),
      provider: seller.address.toLowerCase(),
      amount: '2000000', nonce: randomNonce(),
      expiry: String(now() + 3600),
      mode: 0,
      deliveryWindow: '3600',
      referrer: referrer.address.toLowerCase()
    };
    const sig = await buyer.signTypedData({
      domain: ESCROW_DOMAIN_V2,
      types: DEAL_INTENT_TYPES,
      primaryType: 'DealIntent',
      message: {
        buyer: intent.buyer as `0x${string}`, provider: intent.provider as `0x${string}`,
        amount: BigInt(intent.amount), nonce: intent.nonce as `0x${string}`,
        expiry: BigInt(intent.expiry), mode: intent.mode, deliveryWindow: 3600n
      }
    });
    const r = await call('POST', '/v2/x402/settle', {
      body: { dealId, intent, signature: sig, deliverablePayload: { taskStatus: 'COMPLETED' } },
      env: envV2Admin
    });
    eq(r.status, 200);
    eq(r.json.x402Status, 'SETTLED');
    eq(r.json.fee.feeRaw, '30000');
    eq(relayerCalls.length, before + 1);

    const rev = await call('GET', `/revenue/${dealId}`, { env: envV2Admin });
    eq(rev.status, 200);
    eq(rev.json.feeRaw, '30000');
    eq(rev.json.referrerShare, '6000');
    eq(rev.json.feeSinkShare, '24000');
    eq(rev.json.mode, 'instant');
    eq(rev.json.taskType, 'code-review');
    eq(rev.json.referrer, referrer.address.toLowerCase());
    eq(rev.json.payer, buyer.address.toLowerCase());
    eq(rev.json.payee, seller.address.toLowerCase());
    eq(rev.json.records.length, 1);

    // buyer lifetime volume updated by the settled gross amount
    const vol = await mockKV.get(`volume:${buyer.address.toLowerCase()}`);
    eq(vol, '2000000');
  });

  await check('settle with mismatched referrer -> 422, no revenue', async () => {
    const r0 = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '1000000',
        expectedSchema: SCHEMA, referrer: referrer.address
      }
    });
    const dealId = r0.json.dealId;
    // intent signed with a DIFFERENT referrer
    const r = await settleInstant(dealId, '1000000', buyer, { referrer: other.address });
    eq(r.status, 422);
    eq(r.json.reason, 'REFERRER_MISMATCH');
    // intent signed with NO referrer when the deal has one
    const r2 = await settleInstant(dealId, '1000000', buyer, {});
    eq(r2.status, 422);
    eq(r2.json.reason, 'REFERRER_MISMATCH');
    const rev = await call('GET', `/revenue/${dealId}`);
    eq(rev.status, 404);
  });

  await check('failed settle (schema mismatch) records NO revenue', async () => {
    const r0 = await call('POST', '/deals', {
      body: { payer: buyer.address, payee: seller.address, amountRaw: '1000000', expectedSchema: SCHEMA }
    });
    const dealId = r0.json.dealId;
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '1000000', nonce: randomNonce(), expiry: String(now() + 3600),
      mode: 0
    };
    const sig = await signIntent(buyer, intent);
    const r = await call('POST', '/v2/x402/settle', {
      body: { dealId, intent, signature: sig, deliverablePayload: { wrong: true } }
    });
    eq(r.status, 422);
    const rev = await call('GET', `/revenue/${dealId}`);
    eq(rev.status, 404);
  });

  // --- Held fund -> release: held fee, no revenue at fund time ------------
  await check('held fund records nothing; release records held 200 bps fee', async () => {
    const r0 = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '30000000',
        expectedSchema: SCHEMA, taskType: 'data-labeling',
        milestones: ['10000000', '20000000']
      }
    });
    eq(r0.json.mode, 'held');
    eq(r0.json.feeRaw, '600000'); // 30 USDC held: 200 bps (under the 100 USDC tier)
    eq(r0.json.bpsCharged, 200);
    const dealId = r0.json.dealId;
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '30000000', nonce: randomNonce(), expiry: String(now() + 3600),
      mode: 1
    };
    const sig = await signIntent(buyer, intent);
    const r1 = await call('POST', '/v2/x402/settle', {
      body: { dealId, intent, signature: sig }
    });
    eq(r1.json.x402Status, 'FUNDED_PENDING_RELEASE');
    const revBefore = await call('GET', `/revenue/${dealId}`);
    eq(revBefore.status, 404, 'funding a held deal takes no fee');

    const releaseSig = await signReleaseApproval(buyer, deriveDealId(intent as any));
    const r2 = await call('POST', `/deals/${dealId}/release`, {
      body: { deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: releaseSig }
    });
    eq(r2.status, 200);
    eq(r2.json.status, 'RELEASED');
    eq(r2.json.fee.feeRaw, '600000');
    const rev = await call('GET', `/revenue/${dealId}`);
    eq(rev.status, 200);
    eq(rev.json.mode, 'held');
    eq(rev.json.feeRaw, '600000');
    eq(rev.json.bpsCharged, 200);
    eq(rev.json.taskType, 'data-labeling');
  });

  await check('milestone/split 501 on v1 vault records NO revenue', async () => {
    const r0 = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '30000000',
        expectedSchema: SCHEMA, milestones: ['10000000', '20000000']
      }
    });
    const dealId = r0.json.dealId;
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '30000000', nonce: randomNonce(), expiry: String(now() + 3600),
      mode: 1
    };
    const sig = await signIntent(buyer, intent);
    await call('POST', '/v2/x402/settle', { body: { dealId, intent, signature: sig } });
    const m = await call('POST', `/deals/${dealId}/release-milestone`, {
      body: { milestoneIndex: 0, deliverablePayload: { taskStatus: 'M1' } }
    });
    eq(m.status, 501);
    const s = await call('POST', `/deals/${dealId}/release-split`, {
      body: { recipients: [seller.address, other.address], amounts: ['20000000', '10000000'], deliverablePayload: { taskStatus: 'DONE' } }
    });
    eq(s.status, 501);
    const rev = await call('GET', `/revenue/${dealId}`);
    eq(rev.status, 404, 'a 501 must not record revenue');
  });

  await check('release-split on v2 requires SplitReleaseApproval bound to recipients+amounts', async () => {
    // Audit fix 2026-12-25: a plain ReleaseApproval (dealId only) must
    // NOT authorize a split — it doesn't bind the payout.
    const deal = await seedFundedHeldDeal({ taskType: 'split-auth' });
    const recipients = [seller.address.toLowerCase(), other.address.toLowerCase()];
    const amounts = ['20000000', '10000000'];

    const plainSig = await buyer.signTypedData({
      domain: ESCROW_DOMAIN_V2,
      types: RELEASE_APPROVAL_TYPES,
      primaryType: 'ReleaseApproval',
      message: { dealId: deal.onChainDealId as `0x${string}` }
    });
    const replayed = await call('POST', `/deals/${deal.dealId}/release-split`, {
      body: { recipients, amounts, deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: plainSig },
      env: envV2Admin
    });
    eq(replayed.status, 403);
    eq(replayed.json.error, 'RELEASE_BUYER_SIGNATURE_INVALID');

    // A SplitReleaseApproval for DIFFERENT amounts must not verify either.
    const wrongAmountsSig = await buyer.signTypedData({
      domain: ESCROW_DOMAIN_V2,
      types: SPLIT_RELEASE_APPROVAL_TYPES,
      primaryType: 'SplitReleaseApproval',
      message: splitReleaseApprovalMessage(deal.onChainDealId as `0x${string}`, recipients, ['10000000', '20000000'])
    });
    const wrongAmounts = await call('POST', `/deals/${deal.dealId}/release-split`, {
      body: { recipients, amounts, deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: wrongAmountsSig },
      env: envV2Admin
    });
    eq(wrongAmounts.status, 403);

    // The exact split signed -> releases.
    const splitSig = await buyer.signTypedData({
      domain: ESCROW_DOMAIN_V2,
      types: SPLIT_RELEASE_APPROVAL_TYPES,
      primaryType: 'SplitReleaseApproval',
      message: splitReleaseApprovalMessage(deal.onChainDealId as `0x${string}`, recipients, amounts)
    });
    const ok = await call('POST', `/deals/${deal.dealId}/release-split`, {
      body: { recipients, amounts, deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: splitSig },
      env: envV2Admin
    });
    eq(ok.status, 200);
    eq(ok.json.status, 'SPLIT_RELEASED');
    eq(relayerCalls[relayerCalls.length - 1].fn, 'releaseSplit');
  });

  // --- Dispute vs refund ---------------------------------------------------
  await check('dispute open (signed, on-chain) + resolve (release) charges flat 100 bps dispute fee', async () => {
    const deal = await seedFundedHeldDeal({ taskType: 'disputed-work' });
    const disputeSig = await signDisputeRaise(buyer, deal.onChainDealId);
    const open = await call('POST', `/deals/${deal.dealId}/dispute`, {
      body: { reason: 'deliverable wrong', signature: disputeSig }, env: envV2Admin
    });
    eq(open.status, 200);
    eq(open.json.status, 'DISPUTED');
    eq(open.json.openedBy, buyer.address.toLowerCase());
    // The dispute went ON-CHAIN via the relayer (raiseDisputeWithSig) —
    // worker state alone would leave resolveDispute reverting NOT_DISPUTED.
    eq(relayerCalls[relayerCalls.length - 1].fn, 'raiseDisputeWithSig');
    eq(relayerCalls[relayerCalls.length - 1].params.dealId, deal.onChainDealId);
    eq(relayerCalls[relayerCalls.length - 1].params.raiser, buyer.address.toLowerCase());
    eq(relayerCalls[relayerCalls.length - 1].params.signature, disputeSig);

    // admin gate: no secret configured -> 503
    const noAdmin = await call('POST', `/deals/${deal.dealId}/dispute/resolve`, {
      body: { resolution: 'release' }, env: envNoAdmin
    });
    eq(noAdmin.status, 503);

    const res = await call('POST', `/deals/${deal.dealId}/dispute/resolve`, {
      body: { resolution: 'release' },
      headers: { 'X-Admin-Secret': ADMIN_SECRET },
      env: envV2Admin
    });
    eq(res.status, 200);
    eq(res.json.status, 'DISPUTE_RESOLVED');
    eq(res.json.resolution, 'release');
    // Reconciled contract rule: release = normal held fee (200 bps of 30 USDC
    // = 600,000) + 100 bps dispute fee (300,000) = 900,000; referrer gets 0.
    eq(res.json.fee.feeRaw, '900000');
    eq(res.json.fee.bpsCharged, 200);
    eq(res.json.fee.referrerShare, '0');
    eq(relayerCalls[relayerCalls.length - 1].fn, 'resolveDispute');
    eq(relayerCalls[relayerCalls.length - 1].params.releaseToProvider, true);

    const rev = await call('GET', `/revenue/${deal.dealId}`);
    eq(rev.status, 200);
    eq(rev.json.mode, 'dispute');
    eq(rev.json.feeRaw, '900000');
    eq(rev.json.referrerShare, '0');
    eq(rev.json.records[0].resolution, 'release');
  });

  await check('dispute resolve refund before expiry works via resolveDispute (reconciled)', async () => {
    const deal = await seedFundedHeldDeal({ createdAt: now(), expirySeconds: 3600 }); // NOT expired
    // The provider can open a dispute too (party signature, raiser = provider).
    const disputeSig = await signDisputeRaise(seller, deal.onChainDealId);
    const open = await call('POST', `/deals/${deal.dealId}/dispute`, {
      body: { signature: disputeSig }, env: envV2Admin
    });
    eq(open.status, 200);
    eq(open.json.openedBy, seller.address.toLowerCase());
    const res = await call('POST', `/deals/${deal.dealId}/dispute/resolve`, {
      body: { resolution: 'refund' },
      headers: { 'X-Admin-Secret': ADMIN_SECRET },
      env: envV2Admin
    });
    eq(res.status, 200);
    eq(res.json.status, 'DISPUTE_RESOLVED');
    eq(res.json.resolution, 'refund');
    // Refund resolution: dispute fee only (100 bps of 30 USDC = 300,000).
    eq(res.json.fee.feeRaw, '300000');
    eq(res.json.fee.referrerShare, '0');
    eq(relayerCalls[relayerCalls.length - 1].fn, 'resolveDispute');
    eq(relayerCalls[relayerCalls.length - 1].params.releaseToProvider, false);
    const rev = await call('GET', `/revenue/${deal.dealId}`);
    eq(rev.status, 200);
    eq(rev.json.mode, 'dispute');
    eq(rev.json.feeRaw, '300000');
  });

  await check('dispute open on v1 worker -> 501 VAULT_V1_NO_DISPUTES, state untouched', async () => {
    const deal = await seedFundedHeldDeal();
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${deal.dealId}/dispute`, { body: {} }); // default env = v1
    eq(r.status, 501);
    eq(r.json.error, 'VAULT_V1_NO_DISPUTES');
    eq(relayerCalls.length, before);
    const g = await call('GET', `/deals/${deal.dealId}`);
    eq(g.json.deal.status, 'funded');
  });

  await check('dispute open auth: no signature -> 401, non-party signature -> 403, state unchanged', async () => {
    const deal = await seedFundedHeldDeal();
    const before = relayerCalls.length;
    const noSig = await call('POST', `/deals/${deal.dealId}/dispute`, {
      body: { reason: 'griefing attempt' }, env: envV2Admin
    });
    eq(noSig.status, 401);
    eq(noSig.json.error, 'DISPUTE_PARTY_SIGNATURE_REQUIRED');
    const strangerSig = await signDisputeRaise(other, deal.onChainDealId);
    const stranger = await call('POST', `/deals/${deal.dealId}/dispute`, {
      body: { signature: strangerSig }, env: envV2Admin
    });
    eq(stranger.status, 403);
    eq(stranger.json.error, 'DISPUTE_PARTY_SIGNATURE_INVALID');
    eq(relayerCalls.length, before, 'a rejected dispute open must not reach the relayer');
    const g = await call('GET', `/deals/${deal.dealId}`);
    eq(g.json.deal.status, 'funded');
  });

  await check('dispute open with failing relayer -> 500 and worker state stays funded', async () => {
    const deal = await seedFundedHeldDeal();
    const disputeSig = await signDisputeRaise(buyer, deal.onChainDealId);
    const r = await call('POST', `/deals/${deal.dealId}/dispute`, {
      body: { signature: disputeSig }, env: envV2FailingRelayer
    });
    eq(r.status, 500);
    eq(r.json.error, 'ON_CHAIN_REVERT');
    const g = await call('GET', `/deals/${deal.dealId}`);
    eq(g.json.deal.status, 'funded', 'worker must not claim DISPUTED when the chain call failed');
  });

  await check('dispute timeout: refund before deadline -> 409; past deadline -> full refund, NO dispute fee', async () => {
    const deal = await seedFundedHeldDeal({ taskType: 'timeout-work' });
    const disputeSig = await signDisputeRaise(buyer, deal.onChainDealId);
    const open = await call('POST', `/deals/${deal.dealId}/dispute`, {
      body: { signature: disputeSig }, env: envV2Admin
    });
    eq(open.status, 200);
    // Frozen until the deadline.
    const early = await call('POST', `/deals/${deal.dealId}/refund`, { body: {}, env: envV2Admin });
    eq(early.status, 409);
    eq(early.json.error, 'DISPUTE_NOT_TIMED_OUT');
    // Simulate the 14 days passing (the vault enforces the real deadline
    // on-chain; the worker record is the pre-check).
    const raw = JSON.parse((await mockKV.get(`deal:${deal.dealId}`)) as string);
    raw.dispute.deadline = now() - 10;
    await mockKV.put(`deal:${deal.dealId}`, JSON.stringify(raw));
    const r = await call('POST', `/deals/${deal.dealId}/refund`, { body: {}, env: envV2Admin });
    eq(r.status, 200);
    eq(r.json.status, 'REFUNDED');
    eq(r.json.feeRaw, '0');
    eq(r.json.disputeResolution, 'timeout');
    eq(r.json.refundedAmountRaw, '30000000');
    eq(relayerCalls[relayerCalls.length - 1].fn, 'refund');
    const rev = await call('GET', `/revenue/${deal.dealId}`);
    eq(rev.status, 200);
    eq(rev.json.mode, 'refund');
    eq(rev.json.feeRaw, '0');
  });

  await check('milestone release on v2 requires the buyer per-milestone signature (H1)', async () => {
    const deal = await seedFundedHeldDeal();
    const before = relayerCalls.length;
    const noSig = await call('POST', `/deals/${deal.dealId}/release-milestone`, {
      body: { milestoneIndex: 0, deliverablePayload: { taskStatus: 'M1' } }, env: envV2Admin
    });
    eq(noSig.status, 401);
    eq(noSig.json.error, 'RELEASE_BUYER_SIGNATURE_REQUIRED');
    // Signature for the WRONG index does not authorize this release.
    const wrongIndexSig = await signMilestoneApprovalV2(buyer, deal.onChainDealId, 1);
    const wrongIndex = await call('POST', `/deals/${deal.dealId}/release-milestone`, {
      body: { milestoneIndex: 0, deliverablePayload: { taskStatus: 'M1' }, releaseSignature: wrongIndexSig },
      env: envV2Admin
    });
    eq(wrongIndex.status, 403);
    eq(wrongIndex.json.error, 'RELEASE_BUYER_SIGNATURE_INVALID');
    eq(relayerCalls.length, before);
    // Correct per-milestone buyer signature releases.
    const sig0 = await signMilestoneApprovalV2(buyer, deal.onChainDealId, 0);
    const ok = await call('POST', `/deals/${deal.dealId}/release-milestone`, {
      body: { milestoneIndex: 0, deliverablePayload: { taskStatus: 'M1' }, releaseSignature: sig0 },
      env: envV2Admin
    });
    eq(ok.status, 200);
    eq(ok.json.status, 'MILESTONE_RELEASED');
    eq(relayerCalls[relayerCalls.length - 1].fn, 'releaseMilestone');
  });

  await check('dispute open on non-funded deal -> 409', async () => {
    const r0 = await call('POST', '/deals', {
      body: { payer: buyer.address, payee: seller.address, amountRaw: '30000000', expectedSchema: SCHEMA }
    });
    const r = await call('POST', `/deals/${r0.json.dealId}/dispute`, { body: {} });
    eq(r.status, 409);
    eq(r.json.error, 'DEAL_NOT_IN_FUNDED_STATE');
  });

  await check('normal refund after expiry: free, zero-fee revenue record', async () => {
    const deal = await seedFundedHeldDeal({ taskType: 'refundable-work' });
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${deal.dealId}/refund`, { body: {} });
    eq(r.status, 200);
    eq(r.json.status, 'REFUNDED');
    eq(r.json.feeRaw, '0');
    eq(relayerCalls[relayerCalls.length - 1].fn, 'refund');
    if (relayerCalls.length !== before + 1) throw new Error('refund must call relayer once');
    const rev = await call('GET', `/revenue/${deal.dealId}`);
    eq(rev.status, 200);
    eq(rev.json.mode, 'refund');
    eq(rev.json.feeRaw, '0');
    eq(rev.json.feeSinkShare, '0');
    eq(rev.json.referrerShare, '0');
    eq(rev.json.amountRaw, '30000000');
  });

  await check('refund before expiry -> 409, no revenue', async () => {
    const deal = await seedFundedHeldDeal({ createdAt: now(), expirySeconds: 3600 });
    const r = await call('POST', `/deals/${deal.dealId}/refund`, { body: {} });
    eq(r.status, 409);
    eq(r.json.error, 'DEAL_NOT_EXPIRED');
    const rev = await call('GET', `/revenue/${deal.dealId}`);
    eq(rev.status, 404);
  });

  // --- /revenue aggregation from seeded records ---------------------------
  await check('/revenue aggregation: range + taskType + agent + referrer', async () => {
    const t = now();
    const seed = (id: string, amountRaw: string, feeRaw: string, sink: string, ref: string, referrerAddr: string | null, taskType: string, payee: string, settledAt: number) => {
      const rec = {
        dealId: id, amountRaw, feeRaw, feeSinkShare: sink, referrerShare: ref,
        referrer: referrerAddr, mode: 'instant', taskType,
        payer: buyer.address.toLowerCase(), payee: payee.toLowerCase(),
        settledAt, chainId: 84532, bpsCharged: 100
      };
      return mockKV.put(`revenue:${id}`, JSON.stringify(rec));
    };
    const idA = randomNonce(); const idB = randomNonce(); const idC = randomNonce();
    await seed(idA, '2000000', '50000', '40000', '10000', aggReferrer.address.toLowerCase(), 'agg-review', seller.address, t);
    await seed(idB, '30000000', '450000', '450000', '0', null, 'agg-label', seller.address, t - 2 * 86400);
    await seed(idC, '100000000', '1000000', '800000', '200000', aggReferrer.address.toLowerCase(), 'agg-review', other.address, t - 40 * 86400);

    // range=all counts every revenue record written so far (live + seeded)
    const all = await call('GET', '/revenue?range=all');
    eq(all.status, 200);
    eq(all.json.totals.deals, countRevenueRecords(() => true));
    // byTaskType bucket for the seeded task type is exact
    eq(all.json.byTaskType['agg-review'].deals, 2);
    eq(all.json.byTaskType['agg-review'].volumeRaw, '102000000');
    eq(all.json.byTaskType['agg-review'].feesRaw, '1050000');
    eq(all.json.byTaskType['agg-label'].deals, 1);
    eq(all.json.byTaskType['agg-label'].volumeRaw, '30000000');
    // byAgent bucket keyed by payee
    eq(all.json.byAgent[other.address.toLowerCase()].deals, 1);
    eq(all.json.byAgent[other.address.toLowerCase()].volumeRaw, '100000000');
    // byReferrer only includes deals that had a referrer
    eq(all.json.byReferrer[aggReferrer.address.toLowerCase()].deals, 2);
    eq(all.json.byReferrer[aggReferrer.address.toLowerCase()].feesRaw, '1050000');
    if ('null' in (all.json.byReferrer ?? {})) throw new Error('byReferrer must not have a null bucket');

    // range=day: only records settled in the last 24h
    const day = await call('GET', '/revenue?range=day');
    eq(day.json.totals.deals, countRevenueRecords((r) => r.settledAt >= t - 86400));
    // range=month: excludes the 40-day-old record
    const month = await call('GET', '/revenue?range=month');
    eq(month.json.totals.deals, countRevenueRecords((r) => r.settledAt >= t - 30 * 86400));
    // filters
    const byType = await call('GET', '/revenue?range=all&taskType=agg-review');
    eq(byType.json.totals.deals, 2);
    const byAgent = await call('GET', `/revenue?range=all&agent=${other.address}`);
    eq(byAgent.json.totals.deals, 1);
    eq(byAgent.json.totals.volumeRaw, '100000000');
    // recent is capped at 20 and sorted newest-first
    if (all.json.recent.length > 20) throw new Error('recent must cap at 20');
    for (let i = 1; i < all.json.recent.length; i++) {
      if (all.json.recent[i].settledAt > all.json.recent[i - 1].settledAt) throw new Error('recent must be newest-first');
    }
    // invalid range
    eq((await call('GET', '/revenue?range=year')).status, 400);
    // unknown deal
    eq((await call('GET', `/revenue/${randomNonce()}`)).status, 404);
  });

  // --- /services -----------------------------------------------------------
  await check('/services create + list + get', async () => {
    const r = await call('POST', '/services', {
      body: {
        provider: seller.address, taskType: 'code-review', title: 'Review my PR',
        description: 'Thorough review', priceUsdc: 2.5, expectedSchema: SCHEMA
      }
    });
    eq(r.status, 201);
    eq(r.json.status, 'SERVICE_LISTED');
    const sid = r.json.serviceId;
    if (!r.json.payUrl.includes(`amount=2500000`)) throw new Error('payUrl must carry atomic amount');
    if (!r.json.payUrl.includes(`payTo=${seller.address.toLowerCase()}`)) throw new Error('payUrl must carry payTo');
    if (!r.json.payUrl.includes(`resource=${sid}`)) throw new Error('payUrl must carry resource=serviceId');
    eq(r.json.service.priceUsdc, '2.500000');
    eq(r.json.service.amountRaw, '2500000');

    const list = await call('GET', '/services');
    eq(list.status, 200);
    if (!list.json.services.some((s: any) => s.serviceId === sid)) throw new Error('list must include the new service');
    const one = await call('GET', `/services/${sid}`);
    eq(one.status, 200);
    eq(one.json.service.title, 'Review my PR');
    eq((await call('GET', `/services/${randomNonce()}`)).status, 404);
  });

  await check('/services validation errors', async () => {
    eq((await call('POST', '/services', { body: { provider: '0x123', taskType: 'x', title: 't', priceUsdc: 1, expectedSchema: SCHEMA } })).status, 400);
    eq((await call('POST', '/services', { body: { provider: seller.address, taskType: 'x', title: 't', priceUsdc: 0, expectedSchema: SCHEMA } })).status, 400);
    eq((await call('POST', '/services', { body: { provider: seller.address, taskType: 'x', title: 't', priceUsdc: 1 } })).status, 400);
    eq((await call('POST', '/services', { body: { provider: seller.address, taskType: '', title: 't', priceUsdc: 1, expectedSchema: SCHEMA } })).status, 400);
  });

  // --- Bare x402 settle records revenue ------------------------------------
  await check('bare x402 settle disabled -> 410, no revenue recorded', async () => {
    const auth = {
      from: buyer.address, to: seller.address, value: '2500000',
      validAfter: '0', validBefore: String(now() + 3600), nonce: randomNonce()
    };
    const authSig = await signEIP3009(buyer, auth);
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: auth.value, nonce: auth.nonce, expiry: auth.validBefore,
      mode: 0
    };
    const intentSig = await signIntent(buyer, intent);
    const xpay = Buffer.from(JSON.stringify({
      x402Version: 1, scheme: 'exact', network: 'base-sepolia',
      payload: { signature: authSig, authorization: auth, intentSignature: intentSig }
    })).toString('base64');
    const before = countRevenueRecords(() => true);
    const r = await call('POST', '/x402/settle', { headers: { 'X-PAYMENT': xpay } });
    eq(r.status, 410);
    eq(r.json.error, 'X402_SETTLE_DISABLED');
    eq(countRevenueRecords(() => true), before, 'no revenue from disabled bare settle');
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('harness crashed:', err);
  process.exit(1);
});
