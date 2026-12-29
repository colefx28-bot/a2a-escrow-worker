// Discovery-surface tests — run with: npm run test:discovery
// (npx tsx test/discovery.ts)
// In-process, mocked bindings, no network, no deploy. Covers the three
// machine-discovery routes added for agent/directory indexing:
//   - GET /.well-known/agent-card.json  (A2A-protocol standard card)
//   - GET /.well-known/agent-registration.json (ERC-8004 verification)
//   - GET /llms.txt                     (LLM-crawler summary)
//   - GET /robots.txt                   (explicit allow for discovery paths)
// and pins them against /.well-known/agent.json so the three documents
// cannot drift apart on version, fees, or status honesty.
// (No @types/node in this repo: process is declared locally.)
declare const process: { exit(code: number): never };
import app from '../src/index';

function makeKV() {
  const map = new Map<string, string>();
  const mock: any = {
    get: async (k: string) => map.get(k) ?? null,
    put: async (k: string, v: string) => { map.set(k, v); },
    list: async () => ({ keys: [], list_complete: true })
  };
  return mock;
}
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
  DEALS_KV: makeKV(),
  VAULT_ADDRESS: '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f'
};

async function call(method: string, path: string) {
  const req = new Request(`http://test${path}`, { method });
  const res = await app.fetch(req, env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text, contentType: res.headers.get('content-type') ?? '' };
}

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
  if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function includes(haystack: string, needle: string) {
  if (!haystack.includes(needle)) throw new Error(`expected text to include ${JSON.stringify(needle)}`);
}

async function main_() {
  await check('agent-card.json: 200 + A2A v1.0 required fields', async () => {
    const r = await call('GET', '/.well-known/agent-card.json');
    eq(r.status, 200);
    eq(r.json.name, 'Paylane');
    if (!r.json.description || r.json.description.length < 50) throw new Error('description missing/too short');
    eq(r.json.protocolVersion, '1.0');
    const iface = r.json.supportedInterfaces?.[0];
    if (!iface) throw new Error('supportedInterfaces missing');
    eq(iface.protocolBinding, 'HTTP+JSON');
    eq(iface.protocolVersion, '1.0');
    if (!String(iface.url).startsWith('http://test')) throw new Error('interface url must be the request origin');
    eq(r.json.url, iface.url);
    eq(r.json.provider.organization, 'Low Level Logic Labs LLC'); // LLC formed 2026-12-28
    if (!r.json.capabilities) throw new Error('capabilities missing');
    eq(r.json.capabilities.streaming, false);
    eq(r.json.capabilities.pushNotifications, false);
    if (!r.json.defaultInputModes.includes('application/json')) throw new Error('defaultInputModes must include application/json');
    if (!r.json.defaultOutputModes.includes('application/json')) throw new Error('defaultOutputModes must include application/json');
    if (!String(r.json.documentationUrl).endsWith('/.well-known/agent.json')) throw new Error('documentationUrl must point at agent.json');
  });

  await check('agent-card.json: skills cover create/settle/release/refund, each fully formed', async () => {
    const r = await call('GET', '/.well-known/agent-card.json');
    const ids = (r.json.skills ?? []).map((s: any) => s.id).sort();
    eq(JSON.stringify(ids), JSON.stringify(['create-escrow-deal', 'refund-held-deal', 'release-held-deal', 'settle-deal', 'validate-deliverable']));
    for (const s of r.json.skills) {
      if (!s.name || !s.description) throw new Error(`skill ${s.id} missing name/description`);
      if (!Array.isArray(s.tags) || s.tags.length === 0) throw new Error(`skill ${s.id} missing tags`);
    }
    const byId = Object.fromEntries(r.json.skills.map((s: any) => [s.id, s.description as string]));
    includes(byId['create-escrow-deal'], 'POST /deals');
    includes(byId['settle-deal'], '/x402/settle');
    includes(byId['release-held-deal'], '/release');
    includes(byId['refund-held-deal'], 'permissionless');
  });

  await check('agent-card.json: version + honesty match agent.json', async () => {
    const card = await call('GET', '/.well-known/agent-card.json');
    const aj = await call('GET', '/.well-known/agent.json');
    eq(card.json.version, aj.json.version);
    includes(card.json.description, 'live on Base mainnet');
    includes(card.json.description, 'caps 100 USDC/deal');
    if (!/unaudited/i.test(card.json.description)) throw new Error('agent card must disclose unaudited status');
    if (/\baudited\b(?!\s*[:—-]?\s*no)/i.test(card.json.description.replace(/unaudited/gi,''))) throw new Error('agent card must not claim audited');
    includes(card.json.description, 'chainId 8453');
  });

  await check('agent-registration.json: ERC-8004 domain verification for agentId 1242894', async () => {
    const r = await call('GET', '/.well-known/agent-registration.json');
    eq(r.status, 200);
    if (!r.contentType.includes('application/json')) throw new Error(`content-type was ${r.contentType}`);
    eq(r.json.type, 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
    eq(r.json.name, 'Paylane');
    includes(r.json.description, 'Base mainnet');
    includes(r.json.description, 'Caps $100/deal');
    eq(r.json.image, 'https://raw.githubusercontent.com/colefx28-bot/paylane/main/assets/paylane-logo.svg');
    eq(r.json.x402Support, true);
    eq(JSON.stringify(r.json.supportedTrust), JSON.stringify(['reputation']));
    eq(
      JSON.stringify(r.json.registrations),
      JSON.stringify([
        {
          agentId: 1242894,
          agentRegistry: 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432'
        }
      ])
    );
    const services = Object.fromEntries((r.json.services ?? []).map((s: any) => [s.name, s]));
    eq(services.A2A?.endpoint, 'http://test/.well-known/agent-card.json');
    eq(services.A2A?.version, '1.0');
    eq(services.web?.endpoint, 'http://test/.well-known/agent.json');
    eq(services.MCP?.endpoint, 'http://test/mcp'); // callable remote MCP (2026-12-27), not the repo URL
  });

  await check('llms.txt: 200 text/plain with the locked fee schedule', async () => {
    const r = await call('GET', '/llms.txt');
    eq(r.status, 200);
    if (!r.contentType.includes('text/plain')) throw new Error(`content-type was ${r.contentType}`);
    includes(r.text, '# Paylane');
    includes(r.text, 'Instant settle: 1.5% flat');
    includes(r.text, 'Held escrow: 2% under 100 USDC; 1.5% at or above 100 USDC');
    includes(r.text, 'Minimum fee: 0.001 USDC on instant settlements, 0.01 USDC on held settlements');
    includes(r.text, 'Refunds are free');
  });

  await check('llms.txt: safety properties + honesty + links', async () => {
    const r = await call('GET', '/llms.txt');
    includes(r.text, 'ANY amount');
    includes(r.text, 'Permissionless refund');
    includes(r.text, 'max 100 USDC per deal');
    includes(r.text, 'live on Base mainnet');
    includes(r.text, 'Safety caps are always on');
    if (/audited/i.test(r.text)) throw new Error('llms.txt must not carry an audit tag/claim');
    includes(r.text, '/.well-known/agent.json');
    includes(r.text, '/.well-known/agent-card.json');
    includes(r.text, 'https://github.com/colefx28-bot/a2a-escrow-worker');
    includes(r.text, 'https://github.com/colefx28-bot/paylane');
    includes(r.text, '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f');
  });

  await check('robots.txt: discovery paths explicitly allowed, no blanket block', async () => {
    const r = await call('GET', '/robots.txt');
    eq(r.status, 200);
    includes(r.text, 'User-agent: *');
    includes(r.text, 'Allow: /.well-known/agent.json');
    includes(r.text, 'Allow: /.well-known/agent-card.json');
    includes(r.text, 'Allow: /llms.txt');
    includes(r.text, 'Disallow: /admin/');
    const lines = r.text.split('\n').map((l) => l.trim());
    if (lines.includes('Disallow: /')) throw new Error('blanket Disallow: / present — discovery would be blocked');
    if (lines.includes('Disallow: /.well-known/agent.json')) throw new Error('agent.json disallowed');
  });

  await check('agent.json: no trustless/Stripe claim, signing spec present, v1 universal gated', async () => {
    const aj = await call('GET', '/.well-known/agent.json');
    if (/trustless/i.test(aj.json.description)) throw new Error('unqualified trustless claim');
    if (/Stripe for AI/.test(aj.json.name)) throw new Error('Stripe name claim');
    eq(aj.json.signing?.dealIntent?.domain?.name, 'A2AEscrowMonopolyEngine');
    eq(aj.json.signing?.dealIntent?.types?.DealIntent?.length, 7);
    if (aj.json.configuredChainId === 8453) {
      eq(JSON.stringify(aj.json.chains), JSON.stringify([8453]));
    }
    // Mock env has no VAULT_ADDRESS -> Sepolia v1 default: universal gated.
    eq(aj.json.universal.milestones, false);
    eq(aj.json.universal.splitRelease, false);
    const reg = await call('GET', '/registry');
    eq(reg.json.universal.milestones, false);
  });

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}

main_().catch((err) => {
  console.error('discovery suite crashed:', err);
  process.exit(1);
});
