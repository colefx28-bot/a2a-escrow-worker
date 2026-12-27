// Universal worker tests — run with: npx tsx test/universal.ts
// No network, no deploy: the worker app is invoked in-process with mocked
// KV + Durable Object bindings. The relayer DO is mocked to return success
// so the HTTP layer (validation, signature checks, schema gating, 501s)
// is exercised end to end; on-chain execution itself is NOT tested here.
// (No @types/node in this repo: Buffer/process are declared locally.)
declare const Buffer: { from(s: string, enc?: string): { toString(enc: string): string } };
declare const process: { exit(code: number): never };
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { encodeAbiParameters, keccak256 } from 'viem';
import app from '../src/index';
import {
  PaylaneClient,
  VAULT_MAINNET as SDK_VAULT_MAINNET,
  VAULT_SEPOLIA as SDK_VAULT_SEPOLIA,
  DEFAULT_WORKER_URL
} from '../src/sdk/index';

const VAULT = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f' as `0x${string}`;
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`;
const VAULT_MAINNET = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d' as `0x${string}`;
const USDC_MAINNET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as `0x${string}`;
const MOCK_TX = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

// --- Mocks ---------------------------------------------------------------
const kv = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kv.get(k) ?? null,
  put: async (k: string, v: string) => { kv.set(k, v); },
  list: async () => ({ keys: [], list_complete: true })
};

const relayerCalls: any[] = [];
const mockRelayerStub = {
  fetch: async (_url: string, init: any) => {
    relayerCalls.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, txHash: MOCK_TX }));
  }
};
const mockExpiryStub = {
  fetch: async () => new Response(JSON.stringify({ status: 'SCHEDULED' }))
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
  RELAYER_QUEUE: mockNS(mockRelayerStub),
  DEAL_EXPIRY: mockNS(mockExpiryStub),
  DEALS_KV: mockKV,
  VAULT_ADDRESS: VAULT
};

async function call(method: string, path: string, opts?: { body?: any; headers?: Record<string, string> }) {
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
const other = privateKeyToAccount(generatePrivateKey());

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

const ESCROW_DOMAIN = {
  name: 'A2AEscrowMonopolyEngine',
  version: '6',
  chainId: 84532,
  verifyingContract: VAULT
} as const;

function randomNonce(): `0x${string}` {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
}

async function signIntent(signer: any, intent: any) {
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

/** Buyer release authorization (H1): ReleaseApproval over the ON-CHAIN deal id. */
async function signReleaseApproval(signer: any, onChainDealId: string) {
  return signer.signTypedData({
    domain: ESCROW_DOMAIN,
    types: RELEASE_APPROVAL_TYPES,
    primaryType: 'ReleaseApproval',
    message: { dealId: onChainDealId }
  });
}

async function signEIP3009(signer: any, auth: any, primaryType = 'TransferWithAuthorization') {
  return signer.signTypedData({
    domain: { name: 'USD Coin', version: '2', chainId: 84532, verifyingContract: USDC_SEPOLIA },
    types: {
      [primaryType]: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' }
      ]
    },
    primaryType: primaryType as any,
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

function deriveDealId(intent: any): string {
  // Mirrors src/utils/dealIntent.ts deriveDealId — includes the signed
  // mode since 2026-12-24 and the signed deliveryWindow since 2026-12-25.
  return keccak256(
    encodeAbiParameters(
      [
        { name: 'buyer', type: 'address' },
        { name: 'provider', type: 'address' },
        { name: 'amount', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
        { name: 'expiry', type: 'uint64' },
        { name: 'mode', type: 'uint8' },
        { name: 'deliveryWindow', type: 'uint64' }
      ],
      [intent.buyer, intent.provider, BigInt(intent.amount), intent.nonce, BigInt(intent.expiry), intent.mode, BigInt(intent.deliveryWindow ?? '0')]
    )
  );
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
function includes(arr: any, v: any, msg = '') {
  if (!arr?.includes?.(v)) throw new Error(`expected array to include ${JSON.stringify(v)} ${msg}`);
}

const SCHEMA = {
  type: 'object',
  properties: { taskStatus: { type: 'string' } },
  required: ['taskStatus']
};

async function main() {
  console.log('Paylane universal worker tests (mocked bindings, no network)');
  console.log(`buyer=${buyer.address} seller=${seller.address}`);

  await check('health reports 7.1.0-monetized', async () => {
    const r = await call('GET', '/health');
    eq(r.status, 200);
    eq(r.json.version, '7.1.0-monetized');
  });

  await check('agent.json has new universal fields', async () => {
    const r = await call('GET', '/.well-known/agent.json');
    eq(r.status, 200);
    eq(r.json.version, '7.1.0-monetized');
    eq(r.json.vaults.sepolia, VAULT);
    eq(r.json.vaults.mainnet, '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d');
    includes(r.json.x402.networks, 'base-sepolia');
    eq(r.json.x402.asset, USDC_SEPOLIA);
    eq(r.json.universal.milestones, false);
    eq(r.json.universal.splitRelease, false);
    eq(r.json.universal.chaining, 'parentDealId');
    eq(r.json.sdk.typescript, 'sdk/paylane.ts');
    eq(r.json.sdk.python, 'sdk/paylane.py');
    // old fields kept
    eq(r.json.endpoints.verifyEscrowSignature, 'POST /verify-escrow');
    eq(r.json.feeTiers.instant, '150 bps flat');
    eq(r.json.feeTiers.held, '200 bps under 100 USDC, 150 bps at or above 100 USDC');
    eq(r.json.feeTiers.minimumFee, '0.001 USDC on instant settlements, 0.01 USDC on held settlements, never more than the settled amount');
  });

  await check('registry lists vaults + fees from config', async () => {
    const r = await call('GET', '/registry');
    eq(r.status, 200);
    eq(r.json.vaults.sepolia.address, VAULT);
    eq(r.json.fees.instantBps, 150);
    eq(r.json.fees.instantFlat, true);
    eq(r.json.fees.heldUnder100UsdcBps, 200);
    eq(r.json.fees.heldAtOrAbove100UsdcBps, 150);
    eq(r.json.fees.instantMinimumFeeAtomic, '1000');
    eq(r.json.fees.heldMinimumFeeAtomic, '10000');
    eq(r.json.thresholds.heldTierAtomic, '25000000');
    eq(r.json.usdc.sepolia, USDC_SEPOLIA);
  });

  await check('GET /x402/pay returns HTTP 402 with exact/base-sepolia shape', async () => {
    const r = await call('GET', `/x402/pay?amount=2500000&payTo=${seller.address}&resource=https://example.com/task/1&description=demo&taskType=any`);
    eq(r.status, 402);
    eq(r.json.x402Version, 1);
    const a = r.json.accepts[0];
    eq(a.scheme, 'exact');
    eq(a.network, 'base-sepolia');
    eq(a.maxAmountRequired, '2500000');
    eq(a.payTo, seller.address);
    eq(a.asset, USDC_SEPOLIA);
    eq(a.mimeType, 'application/json');
    eq(a.maxTimeoutSeconds, 3600);
    eq(a.extra.name, 'USD Coin');
  });

  await check('GET /x402/pay rejects bad amount', async () => {
    const r = await call('GET', `/x402/pay?payTo=${seller.address}`);
    eq(r.status, 400);
  });

  await check('POST /x402/settle without X-PAYMENT -> 402', async () => {
    const r = await call('POST', '/x402/settle', { body: {} });
    eq(r.status, 402);
    eq(r.json.error, 'MISSING_X_PAYMENT_HEADER');
  });

  await check('POST /x402/settle garbage X-PAYMENT -> 402', async () => {
    const r = await call('POST', '/x402/settle', { headers: { 'X-PAYMENT': '!!!not-base64!!!' } });
    eq(r.status, 402);
  });

  // Build a real EIP-3009 authorization for the x402 tests.
  const now = Math.floor(Date.now() / 1000);
  const auth = {
    from: buyer.address,
    to: seller.address,
    value: '2500000',
    validAfter: '0',
    validBefore: String(now + 3600),
    nonce: randomNonce()
  };
  const authSig = await signEIP3009(buyer, auth);
  const xpay = (sig: string, extra: any = {}) =>
    Buffer.from(JSON.stringify({
      x402Version: 1, scheme: 'exact', network: 'base-sepolia',
      payload: { signature: sig, authorization: auth, ...extra }
    })).toString('base64');

  await check('POST /x402/settle tampered EIP-3009 sig -> 422', async () => {
    // sign a different value, submit the original auth
    const badSig = await signEIP3009(buyer, { ...auth, value: '9999999' });
    const r = await call('POST', '/x402/settle', { headers: { 'X-PAYMENT': xpay(badSig) } });
    eq(r.status, 422);
    eq(r.json.error, 'SIGNATURE_VERIFICATION_FAILED');
  });

  await check('POST /x402/settle valid EIP-3009, no intentSignature -> 422 INTENT_SIGNATURE_REQUIRED', async () => {
    const before = relayerCalls.length;
    const r = await call('POST', '/x402/settle', { headers: { 'X-PAYMENT': xpay(authSig) } });
    eq(r.status, 422);
    eq(r.json.error, 'INTENT_SIGNATURE_REQUIRED');
    if (!r.json.typedDataToSign) throw new Error('missing typedDataToSign');
    eq(r.json.intent.buyer, buyer.address.toLowerCase());
    eq(relayerCalls.length, before, 'relayer must not be called');
  });

  await check('POST /x402/settle valid EIP-3009 + intentSignature -> success via fundAndSettle', async () => {
    const intent = {
      buyer: buyer.address.toLowerCase(),
      provider: seller.address.toLowerCase(),
      amount: auth.value,
      nonce: auth.nonce,
      expiry: auth.validBefore,
      mode: 0 // bare x402 path settles instantly; must match the worker-derived intent
    };
    const intentSig = await signIntent(buyer, intent);
    const before = relayerCalls.length;
    const r = await call('POST', '/x402/settle', { headers: { 'X-PAYMENT': xpay(authSig, { intentSignature: intentSig }) } });
    eq(r.status, 200);
    eq(r.json.success, true);
    eq(r.json.txHash, MOCK_TX);
    eq(r.json.network, 'base-sepolia');
    eq(relayerCalls.length, before + 1);
    const lastCall = relayerCalls[relayerCalls.length - 1];
    eq(lastCall.fn, 'fundAndSettle');
    // NEW DealIntent shape: intent tuple + signature, no v/r/s flat args
    eq(lastCall.params.intent.buyer, buyer.address.toLowerCase());
    eq(lastCall.params.intent.amount, '2500000');
    eq(lastCall.params.signature, intentSig);
    if ('v' in (lastCall.params as any) || 'r' in (lastCall.params as any)) {
      throw new Error('old EIP-3009 flat args still present in relayer call');
    }
  });

  // --- /deals universal fields -------------------------------------------
  let instantDealId = '';
  await check('POST /deals stores taskType/schemaHash/parentDealId/milestones', async () => {
    const parent = '0x' + '11'.repeat(32);
    const r = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '2000000',
        expectedSchema: SCHEMA, taskType: 'code-review',
        schemaHash: '0x' + 'ab'.repeat(32), parentDealId: parent,
        milestones: ['1000000', '1000000']
      }
    });
    eq(r.status, 200);
    eq(r.json.status, 'DEAL_PRE_REGISTERED');
    eq(r.json.mode, 'instant');
    instantDealId = r.json.dealId;
    const g = await call('GET', `/deals/${instantDealId}`);
    eq(g.status, 200);
    eq(g.json.deal.taskType, 'code-review');
    eq(g.json.deal.schemaHash, '0x' + 'ab'.repeat(32));
    eq(g.json.deal.parentDealId, parent);
    eq(JSON.stringify(g.json.deal.milestones), JSON.stringify(['1000000', '1000000']));
  });

  await check('POST /deals milestone sum mismatch -> 400, nothing stored', async () => {
    const r = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '2000000',
        expectedSchema: SCHEMA, milestones: ['1000000', '500000']
      }
    });
    eq(r.status, 400);
    eq(r.json.error, 'MILESTONE_SUM_MISMATCH');
  });

  await check('GET /deals/:id unknown -> 404', async () => {
    const r = await call('GET', `/deals/0x${'00'.repeat(32)}`);
    eq(r.status, 404);
  });

  // --- /v2/x402/settle DealIntent flow ------------------------------------
  await check('v2 settle instant happy path -> SETTLED, relayer gets DealIntent shape', async () => {
    const intent = {
      buyer: buyer.address.toLowerCase(),
      provider: seller.address.toLowerCase(),
      amount: '2000000',
      nonce: randomNonce(),
      expiry: String(Math.floor(Date.now() / 1000) + 3600),
      mode: 0
    };
    const sig = await signIntent(buyer, intent);
    const before = relayerCalls.length;
    const r = await call('POST', '/v2/x402/settle', {
      body: { dealId: instantDealId, intent, signature: sig, deliverablePayload: { taskStatus: 'COMPLETED' } }
    });
    eq(r.status, 200);
    eq(r.json.x402Status, 'SETTLED');
    eq(r.json.txHash, MOCK_TX);
    eq(r.json.onChainDealId, deriveDealId(intent));
    eq(relayerCalls.length, before + 1);
    const lastCall = relayerCalls[relayerCalls.length - 1];
    eq(lastCall.fn, 'fundAndSettle');
    eq(lastCall.params.intent.nonce, intent.nonce);
    eq(lastCall.params.signature, sig);
  });

  await check('v2 settle schema mismatch -> 422, relayer NOT called', async () => {
    const r0 = await call('POST', '/deals', {
      body: { payer: buyer.address, payee: seller.address, amountRaw: '1000000', expectedSchema: SCHEMA }
    });
    const dealId = r0.json.dealId;
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '1000000', nonce: randomNonce(),
      expiry: String(Math.floor(Date.now() / 1000) + 3600),
      mode: 0
    };
    const sig = await signIntent(buyer, intent);
    const before = relayerCalls.length;
    const r = await call('POST', '/v2/x402/settle', {
      body: { dealId, intent, signature: sig, deliverablePayload: { wrong: true } }
    });
    eq(r.status, 422);
    eq(r.json.reason, 'DELIVERABLE_SCHEMA_MISMATCH');
    eq(relayerCalls.length, before, 'schema mismatch must block settlement');
  });

  await check('v2 settle intent amount mismatch -> 422', async () => {
    const r0 = await call('POST', '/deals', {
      body: { payer: buyer.address, payee: seller.address, amountRaw: '1000000', expectedSchema: SCHEMA }
    });
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '999999', nonce: randomNonce(),
      expiry: String(Math.floor(Date.now() / 1000) + 3600),
      mode: 0
    };
    const sig = await signIntent(buyer, intent);
    const r = await call('POST', '/v2/x402/settle', {
      body: { dealId: r0.json.dealId, intent, signature: sig, deliverablePayload: { taskStatus: 'x' } }
    });
    eq(r.status, 422);
    eq(r.json.reason, 'PAYMENT_PAYLOAD_TERMS_MISMATCH');
  });

  await check('v2 settle wrong-signer signature -> 422', async () => {
    const r0 = await call('POST', '/deals', {
      body: { payer: buyer.address, payee: seller.address, amountRaw: '1000000', expectedSchema: SCHEMA }
    });
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '1000000', nonce: randomNonce(),
      expiry: String(Math.floor(Date.now() / 1000) + 3600),
      mode: 0
    };
    const sig = await signIntent(other, intent); // signed by someone else
    const r = await call('POST', '/v2/x402/settle', {
      body: { dealId: r0.json.dealId, intent, signature: sig, deliverablePayload: { taskStatus: 'x' } }
    });
    eq(r.status, 422);
    eq(r.json.reason, 'SIGNATURE_VERIFICATION_FAILED');
  });

  await check('v2 settle old paymentPayload shape -> 422 deprecation', async () => {
    const r0 = await call('POST', '/deals', {
      body: { payer: buyer.address, payee: seller.address, amountRaw: '1000000', expectedSchema: SCHEMA }
    });
    const r = await call('POST', '/v2/x402/settle', {
      body: {
        dealId: r0.json.dealId,
        paymentPayload: { payer: buyer.address, payee: seller.address, amount: '1000000' },
        deliverablePayload: { taskStatus: 'x' }
      }
    });
    eq(r.status, 422);
    eq(r.json.reason, 'PAYMENT_PAYLOAD_DEPRECATED_USE_DEAL_INTENT');
  });

  // --- Held flow + release + milestone/split 501 --------------------------
  let heldDealId = '';
  let heldIntent: any = null;
  await check('held deal funds via fund() then releases with DERIVED on-chain dealId', async () => {
    const r0 = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '30000000',
        expectedSchema: SCHEMA, milestones: ['10000000', '20000000']
      }
    });
    eq(r0.json.mode, 'held');
    heldDealId = r0.json.dealId;
    heldIntent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '30000000', nonce: randomNonce(),
      expiry: String(Math.floor(Date.now() / 1000) + 3600),
      mode: 1
    };
    const sig = await signIntent(buyer, heldIntent);
    const r1 = await call('POST', '/v2/x402/settle', {
      body: { dealId: heldDealId, intent: heldIntent, signature: sig }
    });
    eq(r1.status, 200);
    eq(r1.json.x402Status, 'FUNDED_PENDING_RELEASE');
    const g = await call('GET', `/deals/${heldDealId}`);
    eq(g.json.deal.status, 'funded');
    eq(g.json.deal.onChainDealId, deriveDealId(heldIntent));
    const before = relayerCalls.length;
    const releaseSig = await signReleaseApproval(buyer, deriveDealId(heldIntent));
    const r2 = await call('POST', `/deals/${heldDealId}/release`, {
      body: { deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: releaseSig }
    });
    eq(r2.status, 200);
    eq(r2.json.status, 'RELEASED');
    const lastCall = relayerCalls[relayerCalls.length - 1];
    eq(lastCall.fn, 'release');
    // release must use the DERIVED id, never the random KV id
    eq(lastCall.params.dealId, deriveDealId(heldIntent));
    if (lastCall.params.dealId === heldDealId) throw new Error('release used KV id');
    eq(relayerCalls.length, before + 1);
  });

  await check('release requires the BUYER signature (H1): missing -> 401, non-buyer -> 403, provider self-release -> 403', async () => {
    const r0 = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '30000000',
        expectedSchema: SCHEMA, milestones: ['10000000', '20000000']
      }
    });
    const dealId = r0.json.dealId;
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '30000000', nonce: randomNonce(),
      expiry: String(Math.floor(Date.now() / 1000) + 3600),
      mode: 1
    };
    const sig = await signIntent(buyer, intent);
    const r1 = await call('POST', '/v2/x402/settle', {
      body: { dealId, intent, signature: sig }
    });
    eq(r1.json.x402Status, 'FUNDED_PENDING_RELEASE');
    const onChain = deriveDealId(intent);
    const before = relayerCalls.length;

    // No signature at all -> 401 with the stable code.
    const noSig = await call('POST', `/deals/${dealId}/release`, {
      body: { deliverablePayload: { taskStatus: 'DONE' } }
    });
    eq(noSig.status, 401);
    eq(noSig.json.error, 'RELEASE_BUYER_SIGNATURE_REQUIRED');

    // Signature from a third party (not the buyer) -> 403.
    const strangerSig = await signReleaseApproval(other, onChain);
    const stranger = await call('POST', `/deals/${dealId}/release`, {
      body: { deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: strangerSig }
    });
    eq(stranger.status, 403);
    eq(stranger.json.error, 'RELEASE_BUYER_SIGNATURE_INVALID');

    // The provider signing its own release (the H1 attack) -> 403.
    const providerSig = await signReleaseApproval(seller, onChain);
    const selfRelease = await call('POST', `/deals/${dealId}/release`, {
      body: { deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: providerSig }
    });
    eq(selfRelease.status, 403);
    eq(selfRelease.json.error, 'RELEASE_BUYER_SIGNATURE_INVALID');

    // Nothing moved and the deal is still funded.
    eq(relayerCalls.length, before, 'no relayer call may happen on a rejected release');
    const g = await call('GET', `/deals/${dealId}`);
    eq(g.json.deal.status, 'funded');

    // The buyer's own signature releases.
    const buyerSig = await signReleaseApproval(buyer, onChain);
    const ok = await call('POST', `/deals/${dealId}/release`, {
      body: { deliverablePayload: { taskStatus: 'DONE' }, releaseSignature: buyerSig }
    });
    eq(ok.status, 200);
    eq(ok.json.status, 'RELEASED');
  });

  await check('release-milestone on v1 vault -> 501 VAULT_V2_REQUIRED', async () => {
    // re-fund a fresh held deal with milestones (previous one is released)
    const r0 = await call('POST', '/deals', {
      body: {
        payer: buyer.address, payee: seller.address, amountRaw: '30000000',
        expectedSchema: SCHEMA, milestones: ['10000000', '20000000']
      }
    });
    const dealId = r0.json.dealId;
    const intent = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: '30000000', nonce: randomNonce(),
      expiry: String(Math.floor(Date.now() / 1000) + 3600),
      mode: 1
    };
    const sig = await signIntent(buyer, intent);
    const r1 = await call('POST', '/v2/x402/settle', {
      body: { dealId, intent, signature: sig }
    });
    eq(r1.json.x402Status, 'FUNDED_PENDING_RELEASE');
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${dealId}/release-milestone`, {
      body: { milestoneIndex: 0, deliverablePayload: { taskStatus: 'M1 DONE' } }
    });
    eq(r.status, 501);
    eq(r.json.error, 'VAULT_V2_REQUIRED');
    eq(relayerCalls.length, before, 'no funds may move on a 501');
    // stash for the split test
    (globalThis as any).__splitDealId = dealId;
  });

  await check('release-split on v1 vault -> 501 VAULT_V2_REQUIRED', async () => {
    const dealId = (globalThis as any).__splitDealId;
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${dealId}/release-split`, {
      body: {
        recipients: [seller.address, other.address],
        amounts: ['20000000', '10000000'],
        deliverablePayload: { taskStatus: 'DONE' }
      }
    });
    eq(r.status, 501);
    eq(r.json.error, 'VAULT_V2_REQUIRED');
    eq(relayerCalls.length, before, 'no funds may move on a 501');
  });

  await check('release-milestone bad index -> 400 (validated before vault gate)', async () => {
    const dealId = (globalThis as any).__splitDealId;
    const r = await call('POST', `/deals/${dealId}/release-milestone`, {
      body: { milestoneIndex: 99, deliverablePayload: { taskStatus: 'x' } }
    });
    eq(r.status, 400);
    eq(r.json.error, 'INVALID_MILESTONE_INDEX');
  });

  await check('/verify-escrow untouched: valid ReceiveWithAuthorization -> VERIFIED', async () => {
    const auth2 = {
      from: buyer.address, to: seller.address, value: '2500000',
      validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 3600),
      nonce: randomNonce()
    };
    const sig = await signEIP3009(buyer, auth2, 'ReceiveWithAuthorization');
    const r = await call('POST', '/verify-escrow', { body: { ...auth2, signature: sig, chainId: 84532 } });
    eq(r.status, 200);
    eq(r.json.status, 'VERIFIED');
    eq(r.json.grossValueUsdc, '2.500000');
  });


  // --- x402 exact scheme on a MAINNET-configured worker (2026-12-27) -----
  // Same mocks, VAULT_ADDRESS = mainnet v1 vault. The exact-scheme path
  // must flip to network 'base', chainId 8453, mainnet USDC domain; the
  // Sepolia tests above prove testnet config still works.
  const mainnetEnv: any = { ...env, IDEMPOTENCY_DO: makeIdempotencyNS(), VAULT_ADDRESS: VAULT_MAINNET };
  async function callMainnet(method: string, path: string, opts?: { body?: any; headers?: Record<string, string> }) {
    const req = new Request(`http://test${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(opts?.headers ?? {}) },
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
    const res = await app.fetch(req, mainnetEnv);
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: res.status, json, text };
  }
  const MAINNET_ESCROW_DOMAIN = {
    name: 'A2AEscrowMonopolyEngine', version: '6', chainId: 8453, verifyingContract: VAULT_MAINNET
  } as const;
  async function signEIP3009Mainnet(signer: any, authM: any) {
    return signer.signTypedData({
      domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC_MAINNET },
      types: {
        TransferWithAuthorization: [
          { name: 'from', type: 'address' }, { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }
        ]
      },
      primaryType: 'TransferWithAuthorization',
      message: {
        from: authM.from, to: authM.to, value: BigInt(authM.value),
        validAfter: BigInt(authM.validAfter), validBefore: BigInt(authM.validBefore),
        nonce: authM.nonce
      }
    });
  }

  await check('mainnet env: GET /x402/pay returns exact/base + mainnet USDC', async () => {
    const r = await callMainnet('GET', `/x402/pay?amount=2500000&payTo=${seller.address}`);
    eq(r.status, 402);
    const a = r.json.accepts[0];
    eq(a.scheme, 'exact');
    eq(a.network, 'base');
    eq(a.asset, USDC_MAINNET);
    eq(a.extra.name, 'USD Coin');
    eq(a.extra.version, '2');
  });

  await check('mainnet env: agent.json + registry x402 discovery flips to base', async () => {
    const r = await callMainnet('GET', '/.well-known/agent.json');
    eq(r.status, 200);
    includes(r.json.x402.networks, 'base');
    eq(r.json.x402.asset, USDC_MAINNET);
    const reg = await callMainnet('GET', '/registry');
    includes(reg.json.x402.networks, 'base');
    eq(reg.json.x402.asset, USDC_MAINNET);
  });

  const authM = {
    from: buyer.address, to: seller.address, value: '2500000',
    validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 3600),
    nonce: randomNonce()
  };
  const authSigM = await signEIP3009Mainnet(buyer, authM);
  const xpayM = (sig: string, extra: any = {}, network = 'base') =>
    Buffer.from(JSON.stringify({
      x402Version: 1, scheme: 'exact', network,
      payload: { signature: sig, authorization: authM, ...extra }
    })).toString('base64');

  await check('mainnet env: base-sepolia envelope -> 402 UNSUPPORTED_NETWORK [base]', async () => {
    const r = await callMainnet('POST', '/x402/settle', { headers: { 'X-PAYMENT': xpayM(authSigM, {}, 'base-sepolia') } });
    eq(r.status, 402);
    eq(r.json.error, 'UNSUPPORTED_NETWORK');
    eq(r.json.supportedNetworks[0], 'base');
  });

  await check('mainnet env: Sepolia-domain EIP-3009 sig in base envelope -> 422', async () => {
    const sepoliaSig = await signEIP3009(buyer, authM);
    const r = await callMainnet('POST', '/x402/settle', { headers: { 'X-PAYMENT': xpayM(sepoliaSig) } });
    eq(r.status, 422);
    eq(r.json.error, 'SIGNATURE_VERIFICATION_FAILED');
  });

  await check('mainnet env: valid mainnet EIP-3009, no intentSignature -> 422 + mainnet typed data', async () => {
    const before = relayerCalls.length;
    const r = await callMainnet('POST', '/x402/settle', { headers: { 'X-PAYMENT': xpayM(authSigM) } });
    eq(r.status, 422);
    eq(r.json.error, 'INTENT_SIGNATURE_REQUIRED');
    eq(r.json.typedDataToSign.domain.chainId, 8453);
    eq(r.json.typedDataToSign.domain.verifyingContract, VAULT_MAINNET);
    eq(relayerCalls.length, before, 'relayer must not be called');
  });

  await check('mainnet env: valid mainnet EIP-3009 + intentSignature -> success, network base', async () => {
    const intentM = {
      buyer: buyer.address.toLowerCase(), provider: seller.address.toLowerCase(),
      amount: authM.value, nonce: authM.nonce, expiry: authM.validBefore, mode: 0
    };
    const intentSigM = await buyer.signTypedData({
      domain: MAINNET_ESCROW_DOMAIN, types: DEAL_INTENT_TYPES, primaryType: 'DealIntent',
      message: {
        buyer: intentM.buyer as `0x${string}`, provider: intentM.provider as `0x${string}`,
        amount: BigInt(intentM.amount), nonce: intentM.nonce,
        expiry: BigInt(intentM.expiry), mode: 0, deliveryWindow: 0n
      }
    });
    const before = relayerCalls.length;
    const r = await callMainnet('POST', '/x402/settle', { headers: { 'X-PAYMENT': xpayM(authSigM, { intentSignature: intentSigM }) } });
    eq(r.status, 200);
    eq(r.json.success, true);
    eq(r.json.network, 'base');
    eq(relayerCalls.length, before + 1);
    eq(relayerCalls[relayerCalls.length - 1].fn, 'fundAndSettle');
  });

  // --- SDK defaults (mainnet) ---------------------------------------------
  await check('SDK defaults: mainnet worker/vault/chain, base network header', async () => {
    const client = new PaylaneClient();
    eq(client.baseUrl, DEFAULT_WORKER_URL);
    eq(client.chainId, 8453);
    eq(client.vaultAddress, SDK_VAULT_MAINNET);
    eq(client.network, 'base');
    const header = PaylaneClient.buildXPaymentHeader(
      { from: buyer.address, to: seller.address, value: '1', validAfter: '0', validBefore: '1', nonce: randomNonce() },
      '0x' + '11'.repeat(65) as `0x${string}`
    );
    eq(JSON.parse(Buffer.from(header, 'base64').toString('utf8')).network, 'base');
  });

  await check('SDK testnet selectable: explicit chainId/vault pull their pair', async () => {
    const byChain = new PaylaneClient(undefined, { chainId: 84532 });
    eq(byChain.vaultAddress, SDK_VAULT_SEPOLIA);
    eq(byChain.network, 'base-sepolia');
    const byVault = new PaylaneClient(undefined, { vaultAddress: SDK_VAULT_SEPOLIA as `0x${string}` });
    eq(byVault.chainId, 84532);
    const header = PaylaneClient.buildXPaymentHeader(
      { from: buyer.address, to: seller.address, value: '1', validAfter: '0', validBefore: '1', nonce: randomNonce() },
      '0x' + '11'.repeat(65) as `0x${string}`, undefined, 'base-sepolia'
    );
    eq(JSON.parse(Buffer.from(header, 'base64').toString('utf8')).network, 'base-sepolia');
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('harness crashed:', err);
  process.exit(1);
});
