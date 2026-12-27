// Provider profiles + ERC-8021 Builder Code + receipt signing
// (2026-12-27) — run: npm run test:provider-builder-receipt
// In-process, mocked bindings, no network, no real keys: the
// receipt-signing key below is the public integer-1 test key.
declare const process: { exit(code: number): never };
import app from '../src/index';
import { canonicalHash } from '../src/utils/canonical';
import {
  appendBuilderCodeSuffix,
  builderCodeAttributionEnabled,
  erc8021Suffix,
  hasErc8021Suffix,
  maybeAppendBuilderCode,
  parseErc8021Suffix,
  PAYLANE_BUILDER_CODE
} from '../src/utils/builderCode';
import { receiptSignerAddress, verifyReceipt } from '../src/utils/receipt';
import { encodeFunctionData, parseAbi } from 'viem';

const kvMap = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kvMap.get(k) ?? null,
  put: async (k: string, v: string) => { kvMap.set(k, v); },
  list: async (opts: any = {}) => {
    const prefix = opts.prefix ?? '';
    const keys = [...kvMap.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    return { keys, list_complete: true };
  }
};
function mockNS(stub: any): any {
  return { idFromName: (n: string) => n, get: (_id: any) => stub };
}
const baseEnv: any = {
  IDEMPOTENCY_DO: mockNS({ fetch: async () => new Response(JSON.stringify({ status: 'RESERVED' })) }),
  RELAYER_QUEUE: mockNS({ fetch: async () => new Response(JSON.stringify({ ok: true })) }),
  DEAL_EXPIRY: mockNS({ fetch: async () => new Response(JSON.stringify({ status: 'SCHEDULED' })) }),
  DEALS_KV: mockKV,
  VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d'
};

const now = Math.floor(Date.now() / 1000);
const PROVIDER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const PAYER1 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PAYER2 = '0xcccccccccccccccccccccccccccccccccccccccc';
function revenue(id: string, over: any) {
  kvMap.set(`revenue:${id}`, JSON.stringify({
    dealId: id, amountRaw: '10000000', feeRaw: '150000', feeSinkShare: '150000',
    referrerShare: '0', referrer: null, mode: 'instant', taskType: 'research',
    payer: PAYER1, payee: PROVIDER, settledAt: now - 3600, chainId: 8453,
    bpsCharged: 150, txHash: '0x' + 'ef'.repeat(32), ...over
  }));
}
revenue('0x' + '11'.repeat(32), {});
revenue('0x' + '22'.repeat(32), {
  amountRaw: '20000000', feeRaw: '400000', mode: 'held', taskType: 'coding',
  payer: PAYER2, settledAt: now - 1800
});
revenue('0x' + '33'.repeat(32), {
  amountRaw: '5000000', feeRaw: '0', feeSinkShare: '0', mode: 'refund',
  payer: PAYER2, settledAt: now - 7200, bpsCharged: 0
});
kvMap.set('service:svc1', JSON.stringify({
  serviceId: 'svc1', provider: PROVIDER, taskType: 'research', title: 'Research report',
  description: 'Deep dive', priceUsdc: '10.000000', amountRaw: '10000000',
  expectedSchema: { type: 'object' }, createdAt: now - 100
}));
kvMap.set('service:svc2', JSON.stringify({
  serviceId: 'svc2', provider: '0xdddddddddddddddddddddddddddddddddddddddd',
  taskType: 'coding', title: 'Code review', description: '', priceUsdc: '5.000000',
  amountRaw: '5000000', expectedSchema: { type: 'object' }, createdAt: now - 50
}));

const SETTLED_ID = '0x' + 'ab'.repeat(32);
const schema = { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] };
kvMap.set(`deal:${SETTLED_ID}`, JSON.stringify({
  dealId: SETTLED_ID, payer: PAYER1, payee: PROVIDER, amountRaw: '1000000',
  expectedSchema: schema, mode: 'instant', status: 'released',
  settlementTxHash: '0x' + 'ef'.repeat(32),
  deliverableHash: canonicalHash({ done: true }),
  validatedAt: now - 60, createdAt: now - 600, expirySeconds: 3600,
  feeQuoteAtCreation: { feeRaw: '15000', netRaw: '985000', bpsCharged: 150 }
}));

// Public test key (integer 1) — never a real key, holds nothing.
const TEST_SIGNING_KEY = '0x' + '00'.repeat(31) + '01';

async function call(path: string, env: any = baseEnv, init: any = {}) {
  const res = await app.fetch(new Request(`http://test${path}`, init), env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}
const rpc = (method: string, params?: unknown) =>
  call('/mcp', baseEnv, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });

let passed = 0, failed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (err: any) { failed++; failures.push(name); console.log(`  FAIL ${name}: ${err.message}`); }
}
function eq(a: any, b: any, msg = '') {
  if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

async function main_() {
  // --- Provider profile ---------------------------------------------
  await check('profile: aggregates stats, volume, modes, task types', async () => {
    const r = await call(`/providers/${PROVIDER}`);
    eq(r.status, 200);
    eq(r.json.provider, PROVIDER);
    eq(r.json.stats.settledDeals, 2);
    eq(r.json.stats.volumeUsdc, '30.000000');
    eq(r.json.stats.feesPaidUsdc, '0.550000');
    eq(r.json.stats.distinctBuyers, 2);
    eq(r.json.stats.refunds, 1);
    eq(r.json.stats.refundVolumeUsdc, '5.000000');
    eq(r.json.stats.refundRate, 1 / 3);
    eq(r.json.stats.byMode.instant.deals, 1);
    eq(r.json.stats.byMode.held.volumeUsdc, '20.000000');
    eq(r.json.stats.byTaskType.research.deals, 1);
    eq(r.json.stats.byTaskType.coding.deals, 1);
    eq(r.json.activeListings, 1);
    eq(r.json.services[0].serviceId, 'svc1');
    if ('expectedSchema' in r.json.services[0]) throw new Error('profile must not inline expectedSchema');
  });
  await check('profile: validation pass rate honestly null, no payer leak', async () => {
    const r = await call(`/providers/${PROVIDER}`);
    eq(r.json.validation.validatedSettlements, 2);
    eq(r.json.validation.validationPassRate, null);
    if (!String(r.json.validation.validationPassRateNote).includes('Not recorded')) {
      throw new Error('missing honesty note');
    }
    if (r.text.includes(PAYER1) || r.text.includes(PAYER2)) {
      throw new Error('profile leaks payer addresses');
    }
    if (!String(r.json.limitations).includes('self-dealing')) throw new Error('missing limitations');
  });
  await check('profile: unknown provider zeroed, bad address 400, checksum case ok', async () => {
    const r = await call('/providers/0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
    eq(r.status, 200);
    eq(r.json.stats.settledDeals, 0);
    eq(r.json.stats.refundRate, null);
    eq(r.json.stats.lastSettledAt, null);
    eq((await call('/providers/nope')).status, 400);
    eq((await call(`/providers/${PROVIDER.toUpperCase().replace('0X', '0x')}`)).status, 200);
  });
  await check('services search: provider/taskType/q filters', async () => {
    eq((await call(`/services?provider=${PROVIDER}`)).json.count, 1);
    eq((await call('/services?taskType=coding')).json.services[0].serviceId, 'svc2');
    eq((await call('/services?q=deep%20dive')).json.services[0].serviceId, 'svc1');
    eq((await call('/services?q=nomatch')).json.count, 0);
    eq((await call('/services?provider=nope')).status, 400);
    const all = await call('/services');
    eq(all.json.count, 2);
    if (!all.json.services[0].providerStats) throw new Error('providerStats missing');
  });
  await check('mcp: 13 tools incl provider/search, calls round-trip', async () => {
    const list = await rpc('tools/list');
    const names = list.json.result.tools.map((t: any) => t.name);
    eq(names.length, 13);
    for (const n of ['get_provider_profile', 'get_provider_reputation', 'search_services']) {
      if (!names.includes(n)) throw new Error(`missing tool ${n}`);
    }
    const prof = await rpc('tools/call', { name: 'get_provider_profile', arguments: { provider: PROVIDER } });
    eq(prof.json.result.structuredContent.stats.settledDeals, 2);
    const rep = await rpc('tools/call', { name: 'get_provider_reputation', arguments: { provider: PROVIDER } });
    eq(rep.json.result.structuredContent.settledDeals, 2);
    const search = await rpc('tools/call', { name: 'search_services', arguments: { q: 'research' } });
    eq(search.json.result.structuredContent.count, 1);
  });

  // --- ERC-8021 Builder Code ----------------------------------------
  await check('erc8021: suffix encoding matches spec schema 0', () => {
    eq(PAYLANE_BUILDER_CODE, 'bc_2j2byqhu');
    // "bc_2j2byqhu" ascii || 0x0b (11) || 0x00 || marker
    eq(
      erc8021Suffix(),
      '0x62635f326a3262797168750b0080218021802180218021802180218021'
    );
    // Spec example: "baseapp" || 7 || 0 || marker
    eq(
      erc8021Suffix(['baseapp']),
      '0x62617365617070070080218021802180218021802180218021'
    );
  });
  await check('erc8021: append/parse round-trip on real calldata, idempotent', () => {
    const abi = parseAbi(['function refund(bytes32 dealId)']);
    const data = encodeFunctionData({ abi, functionName: 'refund', args: ['0x' + '11'.repeat(32) as any] });
    const suffixed = appendBuilderCodeSuffix(data);
    if (!suffixed.startsWith(data)) throw new Error('original calldata must be a prefix');
    eq(hasErc8021Suffix(suffixed), true);
    eq(JSON.stringify(parseErc8021Suffix(suffixed)), JSON.stringify(['bc_2j2byqhu']));
    eq(appendBuilderCodeSuffix(suffixed), suffixed, 'no double-append');
    eq(parseErc8021Suffix(data), null);
    eq(JSON.stringify(parseErc8021Suffix(appendBuilderCodeSuffix(data, ['a', 'b']))), JSON.stringify(['a', 'b']));
  });
  await check('erc8021: flag default off byte-identical, on appends', () => {
    const data = '0x12345678' as const;
    eq(builderCodeAttributionEnabled(undefined), false);
    eq(builderCodeAttributionEnabled({}), false);
    eq(builderCodeAttributionEnabled({ BUILDER_CODE_ATTRIBUTION: 'true' }), false);
    eq(maybeAppendBuilderCode(data, {}), data);
    eq(maybeAppendBuilderCode(data, { BUILDER_CODE_ATTRIBUTION: '1' }), appendBuilderCodeSuffix(data));
  });
  await check('erc8021: invalid codes/calldata throw, parser never throws', () => {
    for (const bad of [[], [''], ['has,comma'], ['has space'], ['é']]) {
      let threw = false;
      try { erc8021Suffix(bad as any); } catch { threw = true; }
      if (!threw) throw new Error(`expected throw for ${JSON.stringify(bad)}`);
    }
    let threw = false;
    try { appendBuilderCodeSuffix('0xzz' as any); } catch { threw = true; }
    if (!threw) throw new Error('expected throw on non-hex calldata');
    eq(parseErc8021Suffix('garbage'), null);
    eq(parseErc8021Suffix('0x80218021802180218021802180218021'), null, 'marker alone');
    // schemaId 1 is not schema 0
    const s1 = ('0x' + '62'.repeat(2) + '02' + '01' + '8021'.repeat(8));
    eq(parseErc8021Suffix(s1), null);
  });

  // --- Receipt signing ----------------------------------------------
  await check('receipt: unsigned by default, hash verifies', async () => {
    const r = await call(`/deals/${SETTLED_ID}/receipt`);
    eq(r.status, 200);
    eq(r.json.signature, null);
    const v = await verifyReceipt(r.json);
    eq(v.hashOk, true);
    eq(v.signed, false);
  });
  await check('receipt: signed when dedicated key bound, verifies end to end', async () => {
    const env = { ...baseEnv, RECEIPT_SIGNING_KEY: TEST_SIGNING_KEY };
    const r = await call(`/deals/${SETTLED_ID}/receipt`, env);
    eq(r.status, 200);
    eq(r.json.signature.scheme, 'eip712-secp256k1/v1');
    eq(r.json.signature.signer, receiptSignerAddress(TEST_SIGNING_KEY));
    if (!String(r.json.signingNote).includes('dedicated receipt-signing key')) {
      throw new Error('signingNote must match signed state');
    }
    const v = await verifyReceipt(r.json, receiptSignerAddress(TEST_SIGNING_KEY));
    eq(v.hashOk, true);
    eq(v.signed, true);
    eq(v.signatureOk, true);
    // receiptHash preimage unchanged by signing (signature normalized)
    const { receiptHash, ...rest } = r.json;
    eq(receiptHash, canonicalHash({ ...rest, signature: null }));
  });
  await check('receipt: tampering and wrong expected signer fail verification', async () => {
    const env = { ...baseEnv, RECEIPT_SIGNING_KEY: TEST_SIGNING_KEY };
    const r = await call(`/deals/${SETTLED_ID}/receipt`, env);
    const tampered = { ...r.json, amountRaw: '999999999' };
    eq((await verifyReceipt(tampered)).hashOk, false);
    eq((await verifyReceipt(tampered)).signatureOk, false);
    const wrong = await verifyReceipt(r.json, '0x' + '99'.repeat(20));
    eq(wrong.signatureOk, false);
    eq((await verifyReceipt(null)).hashOk, false);
    eq((await verifyReceipt({ signature: { signer: 'x', signature: '0xzz' } })).signatureOk, false);
  });
  await check('receipt: malformed key fails closed 500, never unsigned downgrade', async () => {
    for (const bad of ['not-a-key', '0x1234', '0x' + '00'.repeat(32), '0x' + 'ff'.repeat(32)]) {
      const r = await call(`/deals/${SETTLED_ID}/receipt`, { ...baseEnv, RECEIPT_SIGNING_KEY: bad });
      eq(r.status, 500, `key ${bad.slice(0, 12)}`);
      eq(r.json.error, 'RECEIPT_SIGNING_MISCONFIGURED');
    }
  });
  await check('receipt: relayer key refused as signing key', async () => {
    const env = {
      ...baseEnv,
      RECEIPT_SIGNING_KEY: TEST_SIGNING_KEY,
      RELAYER_PRIVATE_KEY: TEST_SIGNING_KEY.toUpperCase().replace('0X', '0x')
    };
    const r = await call(`/deals/${SETTLED_ID}/receipt`, env);
    eq(r.status, 500);
    eq(r.json.error, 'RECEIPT_SIGNING_MISCONFIGURED');
    // Empty string = absent = unsigned (not malformed)
    const r2 = await call(`/deals/${SETTLED_ID}/receipt`, { ...baseEnv, RECEIPT_SIGNING_KEY: '' });
    eq(r2.status, 200);
    eq(r2.json.signature, null);
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}
main_().catch((err) => { console.error('provider-builder-receipt suite crashed:', err); process.exit(1); });
