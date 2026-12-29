// One paid call for agents, listed on Coinbase's x402 Bazaar.
//   POST /paid/check-work   check delivered work before paying for it
//
// Standard x402 v2. Coinbase's facilitator moves the buyer's USDC straight to
// FEE_SINK_ADDRESS; the vault, the relayer key and escrow deals are not
// involved. Order: verify payment -> do the check -> take payment -> answer.
// A check that cannot run (bad input) is never charged.
//
// Off until CDP_API_KEY_ID and CDP_API_KEY_SECRET are set.
import { Hono } from 'hono';
import { createVerifyApp } from './verify';

const CDP_HOST = 'api.cdp.coinbase.com';
const CDP_PATH = '/platform/v2/x402';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const PRICE_RAW = '5000'; // 0.005 USDC
const PATH = '/paid/check-work';
type Env = { CDP_API_KEY_ID?: string; CDP_API_KEY_SECRET?: string; FEE_SINK_ADDRESS?: string };

const b64 = (v: unknown) => { let s = ''; for (const b of new TextEncoder().encode(JSON.stringify(v))) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const url64 = (b: Uint8Array) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const utf8 = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

/** Coinbase API token: EdDSA JWT bound to one method and path, 120s. */
export async function cdpToken(id: string, secret: string, method: string, path: string): Promise<string> {
  let raw: Uint8Array;
  try { raw = unb64(secret.trim()); } catch { raw = new Uint8Array(); }
  if (raw.length !== 64) throw new Error('CDP_API_KEY_SECRET must be a Coinbase Ed25519 key (base64, 64 bytes)');
  const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', d: url64(raw.slice(0, 32)), x: url64(raw.slice(32)) }, { name: 'Ed25519' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const head = url64(utf8({ alg: 'EdDSA', kid: id, typ: 'JWT', nonce }));
  const body = url64(utf8({ sub: id, iss: 'cdp', uris: [`${method} ${CDP_HOST}${path}`], iat: now, nbf: now, exp: now + 120 }));
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key as CryptoKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${url64(new Uint8Array(sig))}`;
}

const EXAMPLE_IN = {
  schema: { type: 'object', required: ['summary', 'sources'], properties: { summary: { type: 'string', minLength: 1 }, sources: { type: 'array', minItems: 1 } } },
  data: { summary: 'Example report', sources: [{ url: 'https://example.com/', quote: 'This domain is for use in' }] },
  sourcesPath: '$.sources'
};
const EXAMPLE_OUT = { valid: true, needsReview: false, errors: [], sources: [{ url: 'https://example.com/', status: 'confirmed', reason: 'QUOTE_FOUND', httpStatus: 200 }], warnings: [] };

export function requirements(env: Env) {
  return { scheme: 'exact', network: 'eip155:8453', asset: USDC, amount: PRICE_RAW, payTo: env.FEE_SINK_ADDRESS!, maxTimeoutSeconds: 120, extra: { name: 'USD Coin', version: '2' } };
}
export function resource(origin: string) {
  return {
    url: origin + PATH,
    description: 'Check work from another agent before you pay for it. Validates JSON output against a JSON Schema and rules (totals, freshness, ranges, required terms), and opens up to 5 cited pages to confirm each exists and contains the quoted words. Returns pass or fail, the exact errors, and a signed result. Use when accepting a deliverable, releasing escrow, or publishing a report with citations.',
    mimeType: 'application/json',
    serviceName: 'Paylane',
    tags: ['verification', 'citations', 'json-schema', 'escrow', 'quality']
  };
}
export const BAZAAR = {
  info: { input: { type: 'http', method: 'POST', bodyType: 'json', body: EXAMPLE_IN }, output: { type: 'json', example: EXAMPLE_OUT } },
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', required: ['input'],
    properties: {
      input: {
        type: 'object', required: ['type', 'method', 'bodyType', 'body'], additionalProperties: false,
        properties: {
          type: { type: 'string', const: 'http' }, method: { type: 'string', enum: ['POST'] }, bodyType: { type: 'string', enum: ['json'] },
          body: {
            type: 'object', required: ['schema', 'data'],
            properties: {
              schema: { type: 'object', description: 'JSON Schema (draft-07) the work must satisfy, max 16384 characters' },
              data: { description: 'The JSON work to check' },
              semantic: { type: 'object', description: 'Optional rules: citations, freshness, numericRanges, crossField, minLength, requiredTerms. Format: GET /validate' },
              sourcesPath: { type: 'string', description: 'Optional path to cited sources in the work, e.g. $.sources: up to 5 URLs or {url, quote}' }
            }
          }
        }
      },
      output: { type: 'object', required: ['type'], properties: { type: { type: 'string' }, example: { type: 'object' } } }
    }
  }
};

async function facilitator(env: Env, step: 'verify' | 'settle', body: unknown) {
  const token = await cdpToken(env.CDP_API_KEY_ID!, env.CDP_API_KEY_SECRET!, 'POST', `${CDP_PATH}/${step}`);
  const res = await fetch(`https://${CDP_HOST}${CDP_PATH}/${step}`, {
    method: 'POST', signal: AbortSignal.timeout(step === 'verify' ? 10_000 : 45_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body)
  });
  return { status: res.status, listing: res.headers.get('EXTENSION-RESPONSES'), json: (await res.json().catch(() => null)) as any };
}

export function createPaidApp(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const work = createVerifyApp();
  app.post(PATH, async (c) => {
    const env = c.env;
    if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET || !/^0x[0-9a-fA-F]{40}$/.test(env.FEE_SINK_ADDRESS ?? ''))
      return c.json({ error: 'PAID_CALLS_NOT_CONFIGURED', detail: 'Nothing was charged.' }, 503);
    const need = requirements(env);
    const res = resource(new URL(c.req.url).origin);
    const ask = (error: string) => {
      const body = { x402Version: 2, error, resource: res, accepts: [need], extensions: { bazaar: BAZAAR } };
      c.header('PAYMENT-REQUIRED', b64(body));
      return c.json(body, 402);
    };
    const header = c.req.header('PAYMENT-SIGNATURE');
    if (!header) return ask('Payment required');
    let sent: any;
    try { sent = JSON.parse(new TextDecoder().decode(unb64(header))); } catch { return ask('PAYMENT-SIGNATURE is not base64 JSON'); }
    if (sent?.x402Version !== 2 || !sent.payload || typeof sent.payload !== 'object') return ask('Send an x402 version 2 payment');
    // Price, payee and listing text always come from here, never the buyer.
    const pay = { x402Version: 2, paymentPayload: { x402Version: 2, payload: sent.payload, accepted: need, resource: res, extensions: { bazaar: BAZAAR } }, paymentRequirements: need };

    let checked;
    try { checked = await facilitator(env, 'verify', pay); } catch (e: any) {
      console.error('x402 verify failed:', e?.message ?? String(e));
      return c.json({ error: 'PAYMENT_CHECK_UNAVAILABLE', detail: 'Nothing was charged. Try again.' }, 503);
    }
    if (checked.json?.isValid !== true) {
      if (checked.json?.isValid === false) return ask(String(checked.json.invalidReason ?? 'Payment is not valid').slice(0, 200));
      console.error('x402 verify refused:', checked.status);
      return c.json({ error: 'PAYMENT_CHECK_UNAVAILABLE', detail: 'Nothing was charged. Try again.' }, 503);
    }

    const done = await work.fetch(new Request(new URL('/verify/work', c.req.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: await c.req.text() }), env as any);
    const answer = (await done.json()) as Record<string, unknown>;
    if (!done.ok) return c.json({ ...answer, charged: false }, done.status as 400);

    let settled;
    try { settled = await facilitator(env, 'settle', pay); } catch (e: any) {
      // It may have gone through. Hand over the result rather than risk
      // charging for nothing.
      console.error('x402 settle unknown:', e?.message ?? String(e));
      return c.json({ ...answer, payment: { status: 'unknown' } });
    }
    if (settled.json?.success !== true) return ask(String(settled.json?.errorReason ?? 'Payment could not be taken').slice(0, 200));
    c.header('PAYMENT-RESPONSE', b64(settled.json));
    if (settled.listing) c.header('EXTENSION-RESPONSES', settled.listing);
    return c.json(answer);
  });
  return app;
}
