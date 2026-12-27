// Local dev server for the Paylane worker (branch 7.1.0-monetized).
// Serves the real app in-process on http://localhost:8787 with in-memory
// KV + mocked Durable Objects, so the onboarding endpoints (/health,
// /.well-known/agent.json, /fees/quote, /revenue, /registry, POST /deals,
// GET /deals/:id) can be smoke-tested without a deploy. /health still reads
// LIVE Sepolia state via https://sepolia.base.org. Settling/funding is NOT
// live here: the relayer DO is mocked to return a fake txHash, so never
// treat a local settle as an on-chain result.
//
//   npx tsx src/dev.ts
//
// Env overrides (set inline in the shell; dotenv is NOT a dependency):
//   VAULT_ADDRESS=0x... BASE_RPC_URL=https://sepolia.base.org npx tsx src/dev.ts
import { serve } from '@hono/node-server';
import app from './index';

const VAULT_ADDRESS = (process.env.VAULT_ADDRESS ??
  '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f') as `0x${string}`;

const memoryKV = new Map<string, string>();
const mockKV = {
  get: async (key: string) => memoryKV.get(key) || null,
  put: async (key: string, val: string) => {
    memoryKV.set(key, val);
  },
  // Honor prefix/limit like real KV: /services lists prefix 'service:'
  // and /revenue lists prefix 'revenue:'. A prefix-blind list leaks deal
  // records into both endpoints (found in the Nov 10 smoke test).
  list: async (opts?: { prefix?: string; limit?: number; cursor?: string }) => {
    const keys = [...memoryKV.keys()]
      .filter((name) => !opts?.prefix || name.startsWith(opts.prefix))
      .sort()
      .slice(0, opts?.limit ?? 1000)
      .map((name) => ({ name }));
    return { keys, list_complete: true };
  }
};

const MOCK_TX = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const mockRelayerStub = {
  fetch: async (_url: string, _init: any) =>
    new Response(JSON.stringify({ ok: true, txHash: MOCK_TX }))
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
// ignored (a stuck reservation in dev lasts until the server restarts).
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
        // Mirrors prod (2026-12-25): only PENDING/COMPLETED may finalize.
        const existing = storage.get(key);
        if (!existing || (existing.status !== 'PENDING' && existing.status !== 'COMPLETED')) {
          return new Response(JSON.stringify({ status: 'NOT_RESERVED' }), { status: 409 });
        }
        storage.set(key, { status: 'COMPLETED', receipt });
        return new Response(JSON.stringify({ status: 'SUCCESS' }), { status: 200 });
      }
      if (action === 'release') {
        // Mirrors prod (2026-12-25): release never deletes a COMPLETED record.
        const existing = storage.get(key);
        if (existing && existing.status !== 'PENDING') {
          return new Response(JSON.stringify({ status: 'LOCKED', existing }), { status: 409 });
        }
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
const idempotencyNS = makeIdempotencyNS();

const PORT = Number(process.env.PORT ?? 8787);
console.log(`[+] Paylane worker (local dev) on http://localhost:${PORT}`);
console.log(`[+] Vault: ${VAULT_ADDRESS} (chain follows VAULT_ADDRESS; dev default is Base Sepolia 84532)`);

serve({
  fetch: (req) => {
    return app.fetch(req, {
      IDEMPOTENCY_DO: idempotencyNS,
      RELAYER_QUEUE: mockNS(mockRelayerStub),
      DEAL_EXPIRY: mockNS(mockExpiryStub),
      DEALS_KV: mockKV as any,
      VAULT_ADDRESS,
      BASE_RPC_URL: process.env.BASE_RPC_URL || 'https://sepolia.base.org'
    });
  },
  port: PORT
});
