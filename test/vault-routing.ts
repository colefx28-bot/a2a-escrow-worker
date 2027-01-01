// Vault routing suite (EscrowVaultGuarded branch, 2027-01-01) — run with:
//   npx tsx test/vault-routing.ts
// In-process, mocked bindings, no network (one check performs a
// receipt lookup for a fake tx hash whose outcome — unconfirmed — is
// the same whether the RPC answers or not).
//
// What this pins (reviewer, 2027-01-01):
//   1. Old-vault and Guarded-vault deals open at the same time each
//      release against their OWN vault: the old vault keeps its
//      original release(dealId) call; the Guarded vault gets
//      release(dealId, buyerSignature) with the exact signature the
//      worker verified.
//   2. Signatures are vault-bound. An approval signed for one vault is
//      refused by the WORKER (403) for a deal on the other vault,
//      BEFORE anything reaches the relayer — both directions. (Same
//      message format, fresh signature per vault: the EIP-712 domain
//      separator includes the verifying contract, so no signature
//      carries over between vaults.)
//   3. The vault is read from the STORED DEAL, never from the request
//      or the current default: flipping VAULT_ADDRESS while a deal is
//      open does not change where that deal releases.
//   4. Retry discipline: a release whose confirmation is outstanding
//      cannot be double-submitted, and a retry presenting a DIFFERENT
//      (still valid) signature is refused — the verified signature is
//      the only one ever forwarded.
//   5. Relayer-queue guards: Guarded-vault releases require the buyer
//      signature, old-vault releases refuse one, unknown/cross-chain
//      targets are refused — all before any RPC work.
//   6. Desk: a held deal on the Guarded vault is refused by desk
//      delivery with an explicit early error (the desk carries no
//      buyer ReleaseApproval to forward), before any submission.
declare const process: { exit(code: number): never };
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import app from '../src/index';
import { escrowDomain, deriveDealId, RELEASE_APPROVAL_TYPES, releaseApprovalMessage } from '../src/utils/dealIntent';
import { canonicalHash } from '../src/utils/canonical';
import { deskDeliverMessage } from '../src/utils/desk';
import { RelayerQueue, GUARDED_SEPOLIA_VAULT } from '../src/RelayerQueue';
import { chainIdForVaultAddress, GUARDED_SEPOLIA_VAULT_ADDRESS } from '../src/x402';

const OLD_VAULT = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f'; // v1, Base Sepolia
const GUARDED_VAULT = GUARDED_SEPOLIA_VAULT_ADDRESS; // EscrowVaultGuarded, Base Sepolia
const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const WORK = { answer: 'real work' };
const FAKE_TX = `0x${'fa'.repeat(32)}` as `0x${string}`;

// --- Mocks ---------------------------------------------------------------
const kv = new Map<string, string>();
const mockKV: any = {
  get: async (k: string) => kv.get(k) ?? null,
  put: async (k: string, v: string) => { kv.set(k, v); },
  delete: async (k: string) => { kv.delete(k); },
  list: async () => ({ keys: [], list_complete: true })
};
const relayerCalls: any[] = [];
let relayerResponder: (payload: any) => any = () => ({ ok: true, txHash: FAKE_TX });
const capturingRelayerNS: any = {
  idFromName: (n: string) => n,
  get: (_id: any) => ({
    fetch: async (_url: string, init: any) => {
      const payload = JSON.parse(init.body);
      relayerCalls.push(payload);
      return new Response(JSON.stringify(await relayerResponder(payload)), {
        headers: { 'content-type': 'application/json' }
      });
    }
  })
};
function makeIdempotencyStub(): any {
  const storage = new Map<string, any>();
  return {
    fetch: async (url: string, init: any) => {
      const action = new URL(url).pathname.replace('/', '');
      const body = JSON.parse(init.body);
      if (action === 'reserve') {
        if (storage.get(body.key)) return new Response(JSON.stringify({ status: 'LOCKED', existing: storage.get(body.key) }), { status: 409 });
        storage.set(body.key, { status: 'PENDING', reservedAt: Date.now() });
        return new Response(JSON.stringify({ status: 'RESERVED' }), { status: 200 });
      }
      if (action === 'finalize') { storage.set(body.key, { status: 'COMPLETED', receipt: body.receipt }); return new Response(JSON.stringify({ status: 'SUCCESS' }), { status: 200 }); }
      if (action === 'release' || action === 'reset') { storage.delete(body.key); return new Response(JSON.stringify({ status: 'RELEASED' }), { status: 200 }); }
      if (action === 'volume-reserve') {
        return new Response(JSON.stringify({ status: 'RESERVED', committedRaw: '0' }), { status: 200 });
      }
      if (action.startsWith('volume-') || action.startsWith('admin-')) {
        return new Response(JSON.stringify({ status: 'ALLOWED', committedRaw: '0' }), { status: 200 });
      }
      return new Response('Invalid action', { status: 400 });
    }
  };
}
const idempotencyNS: any = {
  idFromName: (n: string) => n,
  get: (id: string) => makeIdempotencyStub()
};
const expiryNS: any = { idFromName: (n: string) => n, get: (_id: any) => ({ fetch: async () => new Response(JSON.stringify({ status: 'SCHEDULED' })) }) };

function envFor(vault: string, extra: Record<string, any> = {}): any {
  return {
    IDEMPOTENCY_DO: idempotencyNS,
    RELAYER_QUEUE: capturingRelayerNS,
    DEAL_EXPIRY: expiryNS,
    DEALS_KV: mockKV,
    VAULT_ADDRESS: vault,
    ...extra
  };
}

async function call(method: string, path: string, env: any, body?: any) {
  const req = new Request(`http://test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const res = await app.fetch(req, env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

// --- Signers / deal seeding ----------------------------------------------
const buyer = privateKeyToAccount(generatePrivateKey());
const provider = privateKeyToAccount(generatePrivateKey());

function randomBytes32(): `0x${string}` {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
}

function seedHeldDeal(vault: string, opts: { desk?: boolean } = {}) {
  const dealId = randomBytes32();
  const now = Math.floor(Date.now() / 1000);
  const intent = {
    buyer: buyer.address.toLowerCase(),
    provider: provider.address.toLowerCase(),
    amount: '1000000',
    nonce: dealId,
    expiry: String(now + 86400),
    mode: 1,
    deliveryWindow: '3600'
  };
  const onChainDealId = deriveDealId(intent as any);
  const rulesHash = canonicalHash({ schema: SCHEMA, semantic: null, sourcesPath: null });
  const deal: any = {
    dealId,
    payer: buyer.address.toLowerCase(),
    payee: provider.address.toLowerCase(),
    amountRaw: '1000000',
    expectedSchema: SCHEMA,
    mode: 'held',
    rulesHash,
    status: 'funded',
    expirySeconds: 3600,
    deliveryWindowSeconds: 3600,
    createdAt: now,
    intent,
    onChainDealId,
    vaultAddress: vault,
    taskType: 'vault-routing-test'
  };
  if (opts.desk) {
    deal.deskConsent = { dealId, rulesHash, verifyRequired: false, via: 'test', authorizedAt: now, explicit: true };
  }
  kv.set(`deal:${dealId}`, JSON.stringify(deal));
  return { dealId, onChainDealId };
}

async function signRelease(vault: string, onChainDealId: string): Promise<`0x${string}`> {
  return buyer.signTypedData({
    domain: escrowDomain(chainIdForVaultAddress(vault), vault as `0x${string}`),
    types: RELEASE_APPROVAL_TYPES,
    primaryType: 'ReleaseApproval',
    message: releaseApprovalMessage(onChainDealId as `0x${string}`)
  });
}

/** ECDSA-malleable twin of a signature: different bytes, same signer,
 *  same digest — a valid but DIFFERENT signature for the retry test. */
function flipSignature(sig: string): string {
  const n = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');
  const r = sig.slice(2, 66);
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = parseInt(sig.slice(130, 132), 16);
  const s2 = (n - s).toString(16).padStart(64, '0');
  const v2 = (v === 27 ? 28 : 27).toString(16).padStart(2, '0');
  return `0x${r}${s2}${v2}`;
}

// --- Runner ----------------------------------------------------------------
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
  console.log('Paylane vault routing tests (mocked bindings)');
  console.log(`buyer=${buyer.address} provider=${provider.address}`);
  eq(GUARDED_VAULT, GUARDED_SEPOLIA_VAULT, 'x402 and RelayerQueue must agree on the Guarded vault address');

  // Two deals open at the same time, one per vault.
  const oldDeal = seedHeldDeal(OLD_VAULT);
  const newDeal = seedHeldDeal(GUARDED_VAULT);
  const oldSig = await signRelease(OLD_VAULT, oldDeal.onChainDealId);
  const newSig = await signRelease(GUARDED_VAULT, newDeal.onChainDealId);

  await check('1a: old-vault deal releases with the ORIGINAL call shape (dealId only, no signature)', async () => {
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${oldDeal.dealId}/release`, envFor(OLD_VAULT), { deliverablePayload: WORK, releaseSignature: oldSig });
    eq(r.status, 200, JSON.stringify(r.json));
    eq(r.json.status, 'RELEASED');
    eq(relayerCalls.length, before + 1);
    const p = relayerCalls[relayerCalls.length - 1];
    eq(p.fn, 'release');
    eq(p.params.dealId, oldDeal.onChainDealId);
    eq(p.params.vault, OLD_VAULT);
    if ('buyerSignature' in p.params) throw new Error('old-vault release must NOT carry a buyerSignature');
  });

  await check('1b: Guarded-vault deal releases with release(dealId, buyerSignature) — the exact verified signature', async () => {
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${newDeal.dealId}/release`, envFor(GUARDED_VAULT), { deliverablePayload: WORK, releaseSignature: newSig });
    eq(r.status, 200, JSON.stringify(r.json));
    eq(r.json.status, 'RELEASED');
    eq(relayerCalls.length, before + 1);
    const p = relayerCalls[relayerCalls.length - 1];
    eq(p.fn, 'release');
    eq(p.params.dealId, newDeal.onChainDealId);
    eq(p.params.vault, GUARDED_VAULT);
    eq(p.params.buyerSignature, newSig, 'forwarded signature must be byte-identical to the verified one');
  });

  await check('2a: approval signed for the OLD vault is refused for a Guarded-vault deal BEFORE any submission', async () => {
    const d = seedHeldDeal(GUARDED_VAULT);
    const wrongSig = await signRelease(OLD_VAULT, d.onChainDealId);
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${d.dealId}/release`, envFor(GUARDED_VAULT), { deliverablePayload: WORK, releaseSignature: wrongSig });
    eq(r.status, 403, JSON.stringify(r.json));
    eq(r.json.error, 'RELEASE_BUYER_SIGNATURE_INVALID');
    eq(relayerCalls.length, before, 'relayer must not be called');
  });

  await check('2b: approval signed for the GUARDED vault is refused for an old-vault deal BEFORE any submission', async () => {
    const d = seedHeldDeal(OLD_VAULT);
    const wrongSig = await signRelease(GUARDED_VAULT, d.onChainDealId);
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${d.dealId}/release`, envFor(OLD_VAULT), { deliverablePayload: WORK, releaseSignature: wrongSig });
    eq(r.status, 403, JSON.stringify(r.json));
    eq(r.json.error, 'RELEASE_BUYER_SIGNATURE_INVALID');
    eq(relayerCalls.length, before, 'relayer must not be called');
  });

  await check('3a: default flipped to the OLD vault — a Guarded-vault deal still releases to the GUARDED vault', async () => {
    const d = seedHeldDeal(GUARDED_VAULT);
    const sig = await signRelease(GUARDED_VAULT, d.onChainDealId);
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${d.dealId}/release`, envFor(OLD_VAULT), { deliverablePayload: WORK, releaseSignature: sig });
    eq(r.status, 200, JSON.stringify(r.json));
    eq(relayerCalls.length, before + 1);
    const p = relayerCalls[relayerCalls.length - 1];
    eq(p.params.vault, GUARDED_VAULT, 'vault must come from the stored deal, not the flipped default');
    eq(p.params.buyerSignature, sig);
  });

  await check('3b: default flipped to the GUARDED vault — an old-vault deal still releases to the OLD vault', async () => {
    const d = seedHeldDeal(OLD_VAULT);
    const sig = await signRelease(OLD_VAULT, d.onChainDealId);
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${d.dealId}/release`, envFor(GUARDED_VAULT), { deliverablePayload: WORK, releaseSignature: sig });
    eq(r.status, 200, JSON.stringify(r.json));
    eq(relayerCalls.length, before + 1);
    const p = relayerCalls[relayerCalls.length - 1];
    eq(p.params.vault, OLD_VAULT, 'vault must come from the stored deal, not the flipped default');
    if ('buyerSignature' in p.params) throw new Error('old-vault release must NOT carry a buyerSignature');
  });

  // Retry discipline on a fresh Guarded-vault deal.
  const retryDeal = seedHeldDeal(GUARDED_VAULT);
  const retrySig = await signRelease(GUARDED_VAULT, retryDeal.onChainDealId);
  relayerResponder = () => ({ ok: false, txHash: FAKE_TX, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' });

  await check('4a: confirmation-unknown release -> 202, attempt recorded with tx hash, deal stays funded', async () => {
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${retryDeal.dealId}/release`, envFor(GUARDED_VAULT), { deliverablePayload: WORK, releaseSignature: retrySig });
    eq(r.status, 202, JSON.stringify(r.json));
    eq(r.json.status, 'RELEASE_PENDING_CONFIRMATION');
    eq(relayerCalls.length, before + 1);
    const stored = JSON.parse(kv.get(`deal:${retryDeal.dealId}`)!);
    eq(stored.status, 'funded');
    eq(stored.releaseAttempt?.txHash, FAKE_TX);
    eq(stored.releaseAttempt?.vault, GUARDED_VAULT);
  });

  await check('4b: retry with a DIFFERENT valid signature -> 409 RELEASE_SIGNATURE_CHANGED, nothing resubmitted', async () => {
    const flipped = flipSignature(retrySig);
    if (flipped === retrySig) throw new Error('flip produced the same signature');
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${retryDeal.dealId}/release`, envFor(GUARDED_VAULT), { deliverablePayload: WORK, releaseSignature: flipped });
    eq(r.status, 409, JSON.stringify(r.json));
    eq(r.json.error, 'RELEASE_SIGNATURE_CHANGED');
    eq(relayerCalls.length, before, 'relayer must not be called');
  });

  await check('4c: retry with the SAME signature while unconfirmed -> 409 RELEASE_CONFIRMATION_PENDING, nothing resubmitted', async () => {
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${retryDeal.dealId}/release`, envFor(GUARDED_VAULT), { deliverablePayload: WORK, releaseSignature: retrySig });
    eq(r.status, 409, JSON.stringify(r.json));
    eq(r.json.error, 'RELEASE_CONFIRMATION_PENDING');
    eq(relayerCalls.length, before, 'relayer must not be called');
  });
  relayerResponder = () => ({ ok: true, txHash: FAKE_TX });

  await check('5: relayer queue guards fire before any RPC work; buildArgs picks the right overload', async () => {
    const state: any = {
      storage: { get: async () => undefined, put: async () => {}, delete: async () => {} },
      blockConcurrencyWhile: async (fn: any) => { await fn(); }
    };
    const q = new RelayerQueue(state, {
      RELAYER_PRIVATE_KEY: generatePrivateKey(),
      VAULT_ADDRESS: GUARDED_VAULT
    } as any);
    const submit = async (payload: any) => {
      const res = await q.fetch(new Request('https://relayer.internal/submit', { method: 'POST', body: JSON.stringify(payload) }));
      return res.json() as Promise<any>;
    };
    const dealId = randomBytes32();
    let out = await submit({ fn: 'release', params: { dealId } });
    eq(out.error, 'BUYER_SIGNATURE_REQUIRED_FOR_GUARDED_VAULT');
    out = await submit({ fn: 'release', params: { dealId, buyerSignature: retrySig, vault: OLD_VAULT } });
    eq(out.error, 'BUYER_SIGNATURE_NOT_ACCEPTED_BY_VAULT');
    out = await submit({ fn: 'release', params: { dealId, vault: '0x000000000000000000000000000000000000dEaD' } });
    eq(out.error, 'UNKNOWN_VAULT_ADDRESS');
    out = await submit({ fn: 'release', params: { dealId, vault: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d' } });
    eq(out.error, 'VAULT_CHAIN_MISMATCH');
    const withSig = (q as any).buildArgs({ fn: 'release', params: { dealId, buyerSignature: retrySig } });
    eq(JSON.stringify(withSig), JSON.stringify([dealId, retrySig]));
    const withoutSig = (q as any).buildArgs({ fn: 'release', params: { dealId } });
    eq(JSON.stringify(withoutSig), JSON.stringify([dealId]));
  });

  await check('6: desk delivery on a Guarded-vault held deal is refused early — no submission, no work stored', async () => {
    const d = seedHeldDeal(GUARDED_VAULT, { desk: true });
    const hash = canonicalHash(WORK);
    const providerSig = await provider.signMessage({ message: deskDeliverMessage(d.dealId, hash) });
    const before = relayerCalls.length;
    const r = await call('POST', `/deals/${d.dealId}/desk/deliver`, envFor(GUARDED_VAULT, { DESK_ENABLED: '1' }), {
      deliverablePayload: WORK,
      providerSignature: providerSig
    });
    eq(r.status, 409, JSON.stringify(r.json));
    eq(r.json.error, 'DESK_RELEASE_UNSUPPORTED_ON_GUARDED_VAULT');
    eq(relayerCalls.length, before, 'relayer must not be called');
    if (kv.has(`deskwork:${d.dealId}`)) throw new Error('deliverable must not be stored for a refused desk release');
  });

  // TEST 8 — Guarded caps precheck: before the permit step of a
  // settle, the worker reads maxDealAmount() and
  // remainingDailyVolume() from the DEAL's vault. No room = refuse,
  // send nothing. RPC reads are stubbed at the fetch layer by
  // selector (same pattern as test/settle-permit.ts).
  const { toFunctionSelector } = await import('viem');
  const SEL_MAX = toFunctionSelector('function maxDealAmount() view returns (uint256)');
  const SEL_REM = toFunctionSelector('function remainingDailyVolume() view returns (uint256)');
  const withCapsRpc = async <T,>(maxDeal: bigint, remaining: bigint, fn: () => Promise<T>): Promise<T> => {
    const realFetch = globalThis.fetch;
    (globalThis as any).fetch = async (_: any, i: any) => {
      const q = JSON.parse(i.body);
      const one = (x: any) => {
        const data = x?.params?.[0]?.data ?? '0x';
        const sel = typeof data === 'string' ? data.slice(0, 10) : '0x';
        const v = sel === SEL_MAX ? maxDeal : sel === SEL_REM ? remaining : sel === '0xdd62ed3e' ? 1_000_000n : 1_000_000n;
        return { jsonrpc: '2.0', id: x?.id ?? 1, result: `0x${v.toString(16).padStart(64, '0')}` };
      };
      return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)), { headers: { 'content-type': 'application/json' } });
    };
    try { return await fn(); } finally { globalThis.fetch = realFetch; }
  };
  const createGuardedInstant = async () => {
    const r = await call('POST', '/deals', envFor(GUARDED_VAULT), { payer: buyer.address, payee: provider.address, amountRaw: '1000000', mode: 'instant', expectedSchema: SCHEMA });
    eq(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const settleCreated = async (d: any) => {
    const intent = { ...d.sign.dealIntent.message };
    const signature = await buyer.signTypedData({ ...d.sign.dealIntent, message: intent } as any);
    return call('POST', '/v2/x402/settle', envFor(GUARDED_VAULT), { dealId: d.dealId, intent, signature, deliverablePayload: WORK });
  };

  await check('8a: caps precheck — amount over maxDealAmount refuses DEAL_CAP_EXCEEDED, nothing submitted', async () => {
    const d = await createGuardedInstant();
    const before = relayerCalls.length;
    const r = await withCapsRpc(500_000n, 500_000_000n, () => settleCreated(d));
    eq(r.status, 422, JSON.stringify(r.json));
    eq(r.json.reason, 'DEAL_CAP_EXCEEDED');
    eq(relayerCalls.length, before, 'relayer must not be called');
  });

  await check('8b: caps precheck — amount over remainingDailyVolume refuses DAILY_CAP_EXCEEDED, nothing submitted', async () => {
    const d = await createGuardedInstant();
    const before = relayerCalls.length;
    const r = await withCapsRpc(100_000_000n, 500_000n, () => settleCreated(d));
    eq(r.status, 422, JSON.stringify(r.json));
    eq(r.json.reason, 'DAILY_CAP_EXCEEDED');
    eq(relayerCalls.length, before, 'relayer must not be called');
  });

  await check('8c: caps precheck — room under both caps lets the settle through to the relayer', async () => {
    const d = await createGuardedInstant();
    const before = relayerCalls.length;
    const r = await withCapsRpc(100_000_000n, 500_000_000n, () => settleCreated(d));
    eq(r.status, 200, JSON.stringify(r.json));
    eq(r.json.x402Status, 'SETTLED');
    eq(relayerCalls.length, before + 1);
    const p = relayerCalls[relayerCalls.length - 1];
    eq(p.fn, 'fundAndSettle');
    // Settle submissions carry no vault field by design: the handler
    // verified the intent signature against the STORED deal's vault
    // (Guarded) before submitting, and the queue re-derives the vault
    // from that signature — reaching the relayer at all proves the
    // pairing. The submitted intent must be the created deal's own.
    eq(p.params.intent.nonce, d.dealId);
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('vault-routing suite crashed:', err);
  process.exit(1);
});
