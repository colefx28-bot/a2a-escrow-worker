// Mocked-fetch tests. No network, no real keys (one throwaway 0x111.. key
// for the viem signing shape check; it controls nothing).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount } from 'viem/accounts';
import { verifyTypedData } from 'viem';
import {
  PaylaneClient,
  PaylaneError,
  accountSigner,
  callbackSigner,
  dealIntentTypedData,
  paylaneTools,
  privateKeySignerFromEnv,
  usdcToAtomic,
  type Hex,
} from '../src/index.js';

const BUYER = '0x1111111111111111111111111111111111111111' as Hex;
const SELLER = '0x2222222222222222222222222222222222222222' as Hex;
const DEAL_ID = ('0x' + 'ab'.repeat(32)) as Hex;
const ON_CHAIN_ID = ('0x' + 'cd'.repeat(32)) as Hex;
const SIG = '0x' + '11'.repeat(65);
const SCHEMA = {
  type: 'object',
  properties: { done: { type: 'boolean' } },
  required: ['done'],
};

type Route = [string, string, number, unknown];

function fakeFetch(routes: Route[]) {
  const calls: { method: string; url: string; body: any }[] = [];
  const fetchFn = async (url: any, init: any = {}) => {
    const method = init.method ?? 'GET';
    calls.push({
      method,
      url: String(url),
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    for (const [m, prefix, status, payload] of routes) {
      if (method === m && String(url).includes(prefix)) {
        return new Response(JSON.stringify(payload), { status });
      }
    }
    return new Response(JSON.stringify({ error: 'UNKNOWN_DEAL' }), {
      status: 404,
    });
  };
  return { fetchFn: fetchFn as any, calls };
}

function dealRecord(over: Record<string, unknown> = {}) {
  return {
    dealId: DEAL_ID,
    payer: BUYER,
    payee: SELLER,
    amountRaw: '2500000',
    mode: 'instant',
    status: 'created',
    expiresAt: 1893456000,
    ...over,
  };
}

function makeTools(routes: Route[], signer?: any) {
  const { fetchFn, calls } = fakeFetch(routes);
  const client = new PaylaneClient({ fetchFn });
  return { tools: paylaneTools({ client, signer }), calls, client };
}

function fakeSigner(address: Hex = BUYER) {
  const seen: any[] = [];
  const signer = callbackSigner(address, (typedData) => {
    seen.push(typedData);
    return SIG;
  });
  return { signer, seen };
}

const exec = (t: any, args: any) =>
  t.execute(args, { toolCallId: 'test', messages: [] });

test('usdcToAtomic exact conversion and rejections', () => {
  assert.equal(usdcToAtomic('2.50'), '2500000');
  assert.equal(usdcToAtomic('0.000001'), '1');
  assert.equal(usdcToAtomic(100), '100000000');
  assert.throws(() => usdcToAtomic('1.0000001'));
  assert.throws(() => usdcToAtomic('0'));
  assert.throws(() => usdcToAtomic('-1'));
  assert.throws(() => usdcToAtomic('abc'));
});

test('client validation: cap, instant threshold, addresses, pairing', async () => {
  const client = new PaylaneClient({ fetchFn: fakeFetch([]).fetchFn });
  await assert.rejects(
    client.createDeal({
      payer: BUYER, payee: SELLER, expectedSchema: SCHEMA, amountUsdc: '100.01',
    }),
    /cap/,
  );
  await assert.rejects(
    client.createDeal({
      payer: BUYER, payee: SELLER, expectedSchema: SCHEMA,
      amountUsdc: '25', mode: 'instant',
    }),
    /instant/,
  );
  await assert.rejects(
    client.createDeal({
      payer: '0x123', payee: SELLER, expectedSchema: SCHEMA, amountUsdc: '1',
    }),
  );
  assert.throws(() => new PaylaneClient({ baseUrl: 'http://example.com' }));
  assert.throws(
    () =>
      new PaylaneClient({
        chainId: 8453,
        vaultAddress: '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f',
      }),
  );
  const sepolia = new PaylaneClient({ chainId: 84532 });
  assert.equal(
    sepolia.vaultAddress.toLowerCase(),
    '0xdbe6429d7f436bded3f1e620c7878afe18fd221f',
  );
});

test('worker error maps to PaylaneError with code', async () => {
  const client = new PaylaneClient({
    fetchFn: fakeFetch([['GET', '/deals/', 404, { error: 'UNKNOWN_DEAL' }]]).fetchFn,
  });
  await assert.rejects(client.getDeal(DEAL_ID), (e: any) => {
    assert.ok(e instanceof PaylaneError);
    assert.equal(e.status, 404);
    assert.equal(e.code, 'UNKNOWN_DEAL');
    return true;
  });
});

test('tool surface', () => {
  const { tools } = makeTools([]);
  assert.deepEqual(Object.keys(tools).sort(), [
    'paylane_create_deal',
    'paylane_discover',
    'paylane_get_deal',
    'paylane_health',
    'paylane_quote_fees',
    'paylane_refund_deal',
    'paylane_release_deal',
    'paylane_settle_deal',
  ]);
  for (const t of Object.values(tools)) {
    assert.ok((t as any).description);
    assert.ok((t as any).inputSchema);
  }
});

test('zod schema rejects bad address and amount', () => {
  const { tools } = makeTools([], fakeSigner().signer);
  const schema = (tools.paylane_create_deal as any).inputSchema;
  assert.equal(
    schema.safeParse({ payee: 'nope', amountUsdc: '1', expectedSchema: SCHEMA }).success,
    false,
  );
  assert.equal(
    schema.safeParse({ payee: SELLER, amountUsdc: '1.0000001', expectedSchema: SCHEMA }).success,
    false,
  );
  assert.equal(
    schema.safeParse({ payee: SELLER, amountUsdc: '2.50', expectedSchema: SCHEMA }).success,
    true,
  );
});

test('create deal payload + signer payer default', async () => {
  const { tools, calls } = makeTools(
    [['POST', '/deals', 200, { status: 'DEAL_PRE_REGISTERED', dealId: DEAL_ID, mode: 'held' }]],
    fakeSigner().signer,
  );
  const out: any = await exec(tools.paylane_create_deal, {
    payee: SELLER, amountUsdc: '2.50', expectedSchema: SCHEMA, mode: 'held',
  });
  assert.equal(out.ok, true);
  assert.equal(out.dealId, DEAL_ID);
  assert.equal(calls[0].body.payer, BUYER);
  assert.equal(calls[0].body.amountRaw, '2500000');
  assert.equal(calls[0].body.mode, 'held');
  assert.deepEqual(calls[0].body.expectedSchema, SCHEMA);
});

test('create without payer or signer errors locally', async () => {
  const { tools, calls } = makeTools([]);
  const out: any = await exec(tools.paylane_create_deal, {
    payee: SELLER, amountUsdc: '1', expectedSchema: SCHEMA,
  });
  assert.equal(out.error, 'PAYER_REQUIRED');
  assert.equal(calls.length, 0);
});

test('settle signs intent and posts exact shape', async () => {
  const { signer, seen } = fakeSigner();
  const { tools, calls } = makeTools(
    [
      ['GET', '/deals/', 200, { status: 'OK', deal: dealRecord() }],
      ['POST', '/v2/x402/settle', 200,
        { x402Status: 'SETTLED', dealId: DEAL_ID, txHash: '0x' + 'ef'.repeat(32) }],
    ],
    signer,
  );
  const out: any = await exec(tools.paylane_settle_deal, {
    dealId: DEAL_ID, deliverablePayload: { done: true }, deliveryWindowSeconds: 0,
  });
  assert.equal(out.ok, true);
  assert.equal(out.x402Status, 'SETTLED');
  const td = seen[0];
  assert.deepEqual(td.domain, {
    name: 'A2AEscrowMonopolyEngine',
    version: '6',
    chainId: 8453,
    verifyingContract: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d',
  });
  assert.equal(td.primaryType, 'DealIntent');
  assert.equal(td.message.amount, 2500000n);
  assert.equal(td.message.mode, 0);
  assert.equal(td.message.expiry, 1893456000n);
  const body = calls.at(-1)!.body;
  assert.equal(body.dealId, DEAL_ID);
  assert.equal(body.signature, SIG);
  assert.equal(body.intent.buyer, BUYER);
  assert.equal(body.intent.amount, '2500000');
  assert.deepEqual(body.deliverablePayload, { done: true });
});

test('settle held mode signed as 1 with delivery window', async () => {
  const { signer, seen } = fakeSigner();
  const { tools } = makeTools(
    [
      ['GET', '/deals/', 200,
        { status: 'OK', deal: dealRecord({ mode: 'held', amountRaw: '50000000' }) }],
      ['POST', '/v2/x402/settle', 200,
        { x402Status: 'FUNDED_PENDING_RELEASE', dealId: DEAL_ID }],
    ],
    signer,
  );
  const out: any = await exec(tools.paylane_settle_deal, {
    dealId: DEAL_ID, deliveryWindowSeconds: 86400,
  });
  assert.equal(out.ok, true);
  assert.equal(seen[0].message.mode, 1);
  assert.equal(seen[0].message.deliveryWindow, 86400n);
});

test('settle without signer / presigned without intent / wrong signer', async () => {
  const noSigner = makeTools([]);
  let out: any = await exec(noSigner.tools.paylane_settle_deal, {
    dealId: DEAL_ID, deliveryWindowSeconds: 0,
  });
  assert.equal(out.error, 'SIGNER_REQUIRED');
  assert.equal(noSigner.calls.length, 0);

  out = await exec(noSigner.tools.paylane_settle_deal, {
    dealId: DEAL_ID, deliveryWindowSeconds: 0, signature: SIG,
  });
  assert.equal(out.error, 'INTENT_REQUIRED');

  const wrong = makeTools(
    [['GET', '/deals/', 200, { status: 'OK', deal: dealRecord() }]],
    fakeSigner(SELLER).signer,
  );
  out = await exec(wrong.tools.paylane_settle_deal, {
    dealId: DEAL_ID, deliveryWindowSeconds: 0,
  });
  assert.equal(out.error, 'SIGNER_NOT_BUYER');
  assert.equal(wrong.calls.length, 1); // only the GET
});

test('settle schema mismatch returned, not thrown', async () => {
  const { tools } = makeTools(
    [
      ['GET', '/deals/', 200, { status: 'OK', deal: dealRecord() }],
      ['POST', '/v2/x402/settle', 422,
        { x402Status: 'SETTLEMENT_FAILED', reason: 'DELIVERABLE_SCHEMA_MISMATCH' }],
    ],
    fakeSigner().signer,
  );
  const out: any = await exec(tools.paylane_settle_deal, {
    dealId: DEAL_ID, deliverablePayload: {}, deliveryWindowSeconds: 0,
  });
  assert.equal(out.ok, false);
  assert.equal(out.status, 422);
  assert.equal(out.error, 'DELIVERABLE_SCHEMA_MISMATCH');
});

test('release signs approval over on-chain id', async () => {
  const { signer, seen } = fakeSigner();
  const { tools, calls } = makeTools(
    [
      ['GET', '/deals/', 200,
        { status: 'OK', deal: dealRecord({ mode: 'held', status: 'funded', onChainDealId: ON_CHAIN_ID }) }],
      ['POST', '/release', 200,
        { status: 'RELEASED', dealId: DEAL_ID, txHash: '0x' + 'ef'.repeat(32) }],
    ],
    signer,
  );
  const out: any = await exec(tools.paylane_release_deal, {
    dealId: DEAL_ID, deliverablePayload: { done: true },
  });
  assert.equal(out.ok, true);
  assert.equal(seen[0].primaryType, 'ReleaseApproval');
  assert.deepEqual(seen[0].message, { dealId: ON_CHAIN_ID });
  assert.ok(calls.at(-1)!.url.endsWith(`/deals/${DEAL_ID}/release`));
  assert.equal(calls.at(-1)!.body.releaseSignature, SIG);
});

test('release unfunded deal errors locally', async () => {
  const { tools } = makeTools(
    [['GET', '/deals/', 200, { status: 'OK', deal: dealRecord({ mode: 'held' }) }]],
    fakeSigner().signer,
  );
  const out: any = await exec(tools.paylane_release_deal, {
    dealId: DEAL_ID, deliverablePayload: { done: true },
  });
  assert.equal(out.error, 'ONCHAIN_DEAL_ID_UNKNOWN');
});

test('refund, get, quote, health', async () => {
  const { tools, calls } = makeTools([
    ['POST', '/refund', 200, { status: 'REFUNDED', dealId: DEAL_ID, feeRaw: '0' }],
    ['GET', '/deals/', 200, { status: 'OK', deal: dealRecord() }],
    ['GET', '/fees/quote', 200, { amountRaw: '10000000', feeUsdc: '0.15', bpsCharged: 150 }],
    ['GET', '/health', 200, { ready: true, chainId: 8453 }],
  ]);
  assert.equal((await exec(tools.paylane_refund_deal, { dealId: DEAL_ID }) as any).ok, true);
  const got: any = await exec(tools.paylane_get_deal, { dealId: DEAL_ID });
  assert.equal(got.deal.status, 'created');
  const quote: any = await exec(tools.paylane_quote_fees, { amountUsdc: '10', held: false });
  assert.equal(quote.bpsCharged, 150);
  assert.ok(calls[2].url.includes('amount=10000000'));
  assert.ok(calls[2].url.includes('held=false'));
  assert.equal((await exec(tools.paylane_health, {}) as any).ready, true);
});

test('discover hits all three docs', async () => {
  const { tools, calls } = makeTools([
    ['GET', 'agent.json', 200, { name: 'Paylane' }],
    ['GET', 'agent-card.json', 200, { name: 'Paylane' }],
    ['GET', 'agent-registration.json', 200, { registrations: [{ agentId: 1242894 }] }],
  ]);
  const out: any = await exec(tools.paylane_discover, {});
  assert.equal(out.ok, true);
  assert.equal(out.registration.registrations[0].agentId, 1242894);
  assert.equal(calls.length, 3);
});

test('env signer missing env throws; real throwaway signature verifies', async () => {
  assert.throws(() => privateKeySignerFromEnv('PAYLANE_TEST_KEY_UNSET', {}));
  // Throwaway key (0x111..) — controls nothing, test-only.
  const account = privateKeyToAccount(('0x' + '11'.repeat(32)) as Hex);
  const signer = accountSigner(account);
  const intent = {
    buyer: account.address,
    provider: SELLER,
    amount: '2500000',
    nonce: ('0x' + '22'.repeat(32)) as Hex,
    expiry: '1893456000',
    mode: 0 as const,
    deliveryWindow: '0',
  };
  const vault = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d' as Hex;
  const sig = await signer.signDealIntent(intent, 8453, vault);
  const td = dealIntentTypedData(intent, 8453, vault);
  const valid = await verifyTypedData({
    address: account.address,
    ...td,
    signature: sig,
  });
  assert.equal(valid, true);
});

test('client sets a timeout signal; GET retries once on 503, POST never', async () => {
  let getCalls = 0;
  const signals: unknown[] = [];
  const flakyGet = async (_url: any, init: any = {}) => {
    getCalls++;
    signals.push(init.signal);
    const status = getCalls === 1 ? 503 : 200;
    return { ok: status === 200, status, json: async () => ({ ready: true }) };
  };
  const client = new PaylaneClient({ fetchFn: flakyGet as any });
  assert.deepEqual(await client.health(), { ready: true });
  assert.equal(getCalls, 2);
  assert.ok(signals[0] instanceof AbortSignal);

  let postCalls = 0;
  const failingPost = async () => {
    postCalls++;
    return { ok: false, status: 503, json: async () => ({ error: 'DOWN' }) };
  };
  const client2 = new PaylaneClient({ fetchFn: failingPost as any });
  await assert.rejects(
    client2.createDeal({
      payer: BUYER as any, payee: SELLER as any, amountUsdc: '1',
      expectedSchema: SCHEMA,
    }),
    /503/,
  );
  assert.equal(postCalls, 1);
});
