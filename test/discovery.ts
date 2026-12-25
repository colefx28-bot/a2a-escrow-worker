// Discovery-surface tests — run with: npm run test:discovery
// (npx tsx test/discovery.ts)
// In-process, mocked bindings, no network, no deploy. Covers the three
// machine-discovery routes added for agent/directory indexing:
//   - GET /.well-known/agent-card.json  (A2A-protocol standard card)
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
  VAULT_ADDRESS: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d'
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
    eq(r.json.provider.organization, 'Low Level Logic Labs LLC');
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
    eq(JSON.stringify(ids), JSON.stringify(['create-escrow-deal', 'refund-held-deal', 'release-held-deal', 'settle-deal']));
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
    includes(card.json.description, 'Base Sepolia testnet only');
    includes(card.json.description, 'NOT audited');
    includes(card.json.description, 'mainnet not deployed');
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
    includes(r.text, 'mainnet is NOT deployed');
    includes(r.text, 'NOT audited');
    includes(r.text, '/.well-known/agent.json');
    includes(r.text, '/.well-known/agent-card.json');
    includes(r.text, 'https://github.com/colefx28-bot/a2a-escrow-worker');
    includes(r.text, 'https://github.com/colefx28-bot/paylane');
    includes(r.text, '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d');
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

  console.log(`\n${passed} passed, ${failed} failed${failed ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  process.exit(failed ? 1 : 0);
}

main_().catch((err) => {
  console.error('discovery suite crashed:', err);
  process.exit(1);
});
