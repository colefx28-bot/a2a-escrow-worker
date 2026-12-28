import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PaylaneClient, usdcToRaw, type FetchFn } from '../nodes/Paylane/client';

const PAYER = '0x1111111111111111111111111111111111111111';
const PAYEE = '0x2222222222222222222222222222222222222222';
const SCHEMA = { type: 'object', required: ['result'] };

function mockFetch(status: number, payload: unknown, calls: Array<[string, unknown]>): FetchFn {
  return async (url, init) => {
    calls.push([url, init]);
    return { status, json: async () => payload };
  };
}

test('usdcToRaw converts decimals to atomic units', () => {
  assert.equal(usdcToRaw(1), '1000000');
  assert.equal(usdcToRaw('1.5'), '1500000');
  assert.equal(usdcToRaw('0.000001'), '1');
  assert.equal(usdcToRaw(100), '100000000');
  assert.throws(() => usdcToRaw('1.0000001'), /at most 6 decimal/);
  assert.throws(() => usdcToRaw(0), /greater than 0/);
  assert.throws(() => usdcToRaw('-5'), /Invalid USDC amount/);
});

test('createDeal posts the documented body with no auth header', async () => {
  const calls: Array<[string, unknown]> = [];
  const client = new PaylaneClient(
    'https://example.test/',
    mockFetch(200, { dealId: '0xabc' }, calls),
  );
  const out = await client.createDeal({
    payer: PAYER,
    payee: PAYEE,
    amountRaw: usdcToRaw(1),
    expectedSchema: SCHEMA,
    mode: 'held',
  });
  assert.equal(out.dealId, '0xabc');
  const [url, init] = calls[0] as [string, { method: string; headers: unknown; body: string }];
  assert.equal(url, 'https://example.test/deals');
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(init.body), {
    payer: PAYER,
    payee: PAYEE,
    amountRaw: '1000000',
    expectedSchema: SCHEMA,
    mode: 'held',
  });
});

test('createDeal validates addresses and amount before any request', async () => {
  const client = new PaylaneClient('https://example.test', mockFetch(200, {}, []));
  await assert.rejects(
    client.createDeal({ payer: 'nope', payee: PAYEE, amountRaw: '1', expectedSchema: SCHEMA }),
    /Invalid payer address/,
  );
  await assert.rejects(
    client.createDeal({ payer: PAYER, payee: PAYEE, amountRaw: '0', expectedSchema: SCHEMA }),
    /amountRaw/,
  );
});

test('getReceipt hits /deals/:id/receipt and surfaces worker error codes', async () => {
  const calls: Array<[string, unknown]> = [];
  const ok = new PaylaneClient('https://example.test', mockFetch(200, { receiptHash: '0x1' }, calls));
  assert.equal((await ok.getReceipt('0xdeal')).receiptHash, '0x1');
  assert.equal(calls[0][0], 'https://example.test/deals/0xdeal/receipt');

  const pending = new PaylaneClient(
    'https://example.test',
    mockFetch(409, { error: 'RECEIPT_NOT_AVAILABLE', detail: 'not settled' }, []),
  );
  await assert.rejects(pending.getReceipt('0xdeal'), /409 RECEIPT_NOT_AVAILABLE\): not settled/);
});

test('quoteFees and health use the documented routes', async () => {
  const calls: Array<[string, unknown]> = [];
  const client = new PaylaneClient('https://example.test', mockFetch(200, { ready: true }, calls));
  await client.quoteFees('10000000', false);
  await client.health();
  assert.equal(calls[0][0], 'https://example.test/fees/quote?amount=10000000&held=false');
  assert.equal(calls[1][0], 'https://example.test/health');
});

test('baseUrl must be https; validation rejects self-deal/null schema/bad quote', async () => {
  assert.throws(() => new PaylaneClient('http://example.test'), /https/);
  const client = new PaylaneClient('https://example.test', mockFetch(200, {}, []));
  await assert.rejects(
    client.createDeal({ payer: PAYER, payee: PAYER, amountRaw: '1000000', expectedSchema: SCHEMA }),
    /must differ/,
  );
  await assert.rejects(
    client.createDeal({ payer: PAYER, payee: PAYEE, amountRaw: '1000000', expectedSchema: null }),
    /non-empty JSON Schema/,
  );
  await assert.rejects(client.quoteFees('0', false), /positive atomic/);
});

test('GET retries once on 503 with a timeout signal; POST does not', async () => {
  let calls = 0;
  const signals: unknown[] = [];
  const flaky: FetchFn = async (_url, init) => {
    calls++;
    signals.push(init?.signal);
    return { status: calls === 1 ? 503 : 200, json: async () => ({ ready: true }) };
  };
  const client = new PaylaneClient('https://example.test', flaky);
  assert.deepEqual(await client.health(), { ready: true });
  assert.equal(calls, 2);
  assert.ok(signals[0] instanceof AbortSignal);

  let postCalls = 0;
  const down: FetchFn = async () => {
    postCalls++;
    return { status: 503, json: async () => ({ error: 'DOWN' }) };
  };
  const client2 = new PaylaneClient('https://example.test', down);
  await assert.rejects(
    client2.createDeal({ payer: PAYER, payee: PAYEE, amountRaw: '1000000', expectedSchema: SCHEMA }),
    /503/,
  );
  assert.equal(postCalls, 1);
});
