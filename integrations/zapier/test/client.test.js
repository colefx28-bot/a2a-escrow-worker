'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { usdcToRaw, createDeal, getReceipt } = require('../lib/client');
const createDealAction = require('../creates/create_deal');
const getReceiptSearch = require('../searches/get_receipt');
const authentication = require('../authentication');

const PAYER = '0x1111111111111111111111111111111111111111';
const PAYEE = '0x2222222222222222222222222222222222222222';

function stubZ(responseData, calls) {
  return {
    request: async (options) => {
      calls.push(options);
      return { data: responseData };
    },
  };
}

test('usdcToRaw converts decimals to atomic units', () => {
  assert.equal(usdcToRaw(1), '1000000');
  assert.equal(usdcToRaw('2.25'), '2250000');
  assert.throws(() => usdcToRaw('0'), /greater than 0/);
  assert.throws(() => usdcToRaw('1.1234567'), /at most 6 decimal/);
});

test('createDeal posts documented body, parses schema string, sends no auth', async () => {
  const calls = [];
  const out = await createDeal(stubZ({ dealId: '0xabc' }, calls), {
    payer: PAYER,
    payee: PAYEE,
    amountUsdc: 1.5,
    expectedSchema: '{"type":"object","required":["result"]}',
    mode: 'held',
    expirySeconds: '7200',
  });
  assert.equal(out.dealId, '0xabc');
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /\/deals$/);
  assert.deepEqual(calls[0].headers, { 'content-type': 'application/json' });
  assert.deepEqual(calls[0].body, {
    payer: PAYER,
    payee: PAYEE,
    amountRaw: '1500000',
    expectedSchema: { type: 'object', required: ['result'] },
    mode: 'held',
    expirySeconds: 7200,
  });
});

test('createDeal rejects bad addresses and bad schema JSON', async () => {
  const z = stubZ({}, []);
  await assert.rejects(
    createDeal(z, { payer: 'x', payee: PAYEE, amountUsdc: 1, expectedSchema: {} }),
    /Invalid payer/,
  );
  await assert.rejects(
    createDeal(z, { payer: PAYER, payee: PAYEE, amountUsdc: 1, expectedSchema: '{nope' }),
    /valid JSON/,
  );
});

test('getReceipt + search wrapper shape', async () => {
  const calls = [];
  const z = stubZ({ receiptHash: '0x1' }, calls);
  assert.equal((await getReceipt(z, '0xdeal')).receiptHash, '0x1');
  assert.match(calls[0].url, /\/deals\/0xdeal\/receipt$/);
  const results = await getReceiptSearch.operation.perform(z, { inputData: { dealId: '0xdeal' } });
  assert.equal(results.length, 1);
  assert.equal(results[0].receiptHash, '0x1');
});

test('auth is field-less and its test asserts worker readiness', async () => {
  assert.deepEqual(authentication.fields, []);
  await assert.rejects(
    authentication.test(stubZ({ ready: false, problems: ['RPC_UNAVAILABLE'] }, [])),
    /not ready/,
  );
  const ok = await authentication.test(stubZ({ ready: true }, []));
  assert.equal(ok.ready, true);
});

test('create action declares required fields', () => {
  const required = createDealAction.operation.inputFields.filter((f) => f.required).map((f) => f.key);
  assert.deepEqual(required, ['payer', 'payee', 'amountUsdc', 'expectedSchema']);
});

test('createDeal rejects self-deal, null schema, bad mode/expiry; base URL must be https', async () => {
  const base = { payer: PAYER, payee: PAYEE, amountUsdc: '1', expectedSchema: { type: 'object' } };
  await assert.rejects(createDeal(stubZ({}, []), { ...base, payee: PAYER }), /must differ/);
  await assert.rejects(createDeal(stubZ({}, []), { ...base, expectedSchema: 'null' }), /non-empty JSON Schema/);
  await assert.rejects(createDeal(stubZ({}, []), { ...base, mode: 'fast' }), /mode must be/);
  await assert.rejects(createDeal(stubZ({}, []), { ...base, expirySeconds: 'abc' }), /expirySeconds/);
  process.env.PAYLANE_BASE_URL = 'http://example.test';
  try {
    await assert.rejects(createDeal(stubZ({}, []), base), /https/);
  } finally {
    delete process.env.PAYLANE_BASE_URL;
  }
});
