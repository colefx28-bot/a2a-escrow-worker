// HTTP hardening layer (2026-12-27 live-audit fixes + hardening pass).
//
// One root middleware gives every route — REST, discovery, dashboard,
// MCP, health — the same envelope hygiene without touching settlement
// logic, fees, caps or auth:
//   * X-Request-Id on every response (caller-supplied when sane, else
//     generated) and `requestId` inside JSON error bodies, so a client
//     error report can be matched to worker logs.
//   * Structured errors: non-JSON error bodies (Hono's plain-text 404,
//     body-limit's plain-text 413) become {error, detail?, requestId};
//     settle-style {x402Status, reason} bodies gain a mirrored `error`
//     field. JSON-RPC bodies (/mcp) and the x402 402 challenge are
//     protocol envelopes and are left byte-identical (the request id
//     still rides the header; MCP errors also carry it in error.data).
//   * Security headers on all responses (nosniff, frame denial,
//     referrer/permissions policy, CSP — strict for the JSON API, the
//     dashboard page gets the inline/font allowances it actually uses,
//     HSTS on https only).
//   * Cache discipline: no-store by default (deal/health/payment data
//     must never sit in an intermediary); static discovery documents
//     and the dashboard page get short public caching + ETag /
//     If-None-Match conditional GET; /dashboard/data revalidates via
//     ETag on every poll (max-age=0) so aggregates stay fresh.
//   * Input bounds the body limit does not cover: URL length and the
//     payment headers. (Body size itself: root bodyLimit in index.ts.)
//   * Malformed-JSON guard for POST routes: a non-empty body that is
//     not a JSON object is 400 INVALID_JSON / INVALID_BODY, never a
//     handler-thrown 500. /mcp is exempt — it answers JSON-RPC parse
//     errors itself. Empty bodies are allowed only where the route
//     genuinely takes none (refund, bare x402 settle).
import { bodyLimit } from 'hono/body-limit';

export const MAX_BODY_BYTES = 1024 * 1024;
const MAX_URL_CHARS = 8192;
const MAX_PAYMENT_HEADER_CHARS = 16_384;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validRequestId(v: string | null | undefined): string | null {
  return v && REQUEST_ID_RE.test(v) ? v : null;
}

export function newRequestId(): string {
  return crypto.randomUUID();
}

const ERROR_CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  414: 'URI_TOO_LONG',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'RATE_LIMITED',
  431: 'REQUEST_HEADER_FIELDS_TOO_LARGE',
  500: 'INTERNAL_ERROR',
  501: 'NOT_IMPLEMENTED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE'
};

export function errorCodeForStatus(status: number): string {
  return ERROR_CODE_BY_STATUS[status] ?? `HTTP_${status}`;
}

// Static documents: safe to cache briefly and revalidate by ETag.
// Content depends only on worker config/version, never on the caller.
const STATIC_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';
const ETAG_PATHS: Record<string, string> = {
  '/.well-known/agent.json': STATIC_CACHE_CONTROL,
  '/.well-known/agent-card.json': STATIC_CACHE_CONTROL,
  '/.well-known/agent-registration.json': STATIC_CACHE_CONTROL,
  '/.well-known/x402': STATIC_CACHE_CONTROL,
  '/.well-known/security.txt': STATIC_CACHE_CONTROL,
  '/security.txt': STATIC_CACHE_CONTROL,
  '/registry': STATIC_CACHE_CONTROL,
  '/llms.txt': STATIC_CACHE_CONTROL,
  '/llms-full.txt': STATIC_CACHE_CONTROL,
  '/sdk-manifest.json': STATIC_CACHE_CONTROL,
  '/openapi.json': STATIC_CACHE_CONTROL,
  '/robots.txt': STATIC_CACHE_CONTROL,
  '/dashboard': STATIC_CACHE_CONTROL,
  '/validate': STATIC_CACHE_CONTROL,
  // Dynamic aggregates: ETag revalidation only, never served stale.
  '/dashboard/data': 'public, max-age=0, must-revalidate'
};

const DASHBOARD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src https://fonts.gstatic.com; img-src https://raw.githubusercontent.com data:; " +
  "connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const API_CSP = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

function applySecurityHeaders(headers: Headers, url: URL, pathname: string): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  // The API is deliberately cross-origin readable (CORS *); say so
  // explicitly instead of letting a default CORP policy break embeds.
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  headers.set('Content-Security-Policy', pathname === '/dashboard' ? DASHBOARD_CSP : API_CSP);
  if (url.protocol === 'https:') {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map((t) => t.trim().replace(/^W\//, ''))
    .some((t) => t === '*' || t === etag);
}

/** Structured JSON error response with the full header set. Used by the
 *  root onError/notFound and the guards below. */
export function structuredError(
  c: any,
  status: number,
  error: string,
  detail?: string,
  extra?: Record<string, unknown>
): Response {
  const requestId = (c.get?.('requestId') as string) ?? validRequestId(c.req.header('X-Request-Id')) ?? newRequestId();
  const url = new URL(c.req.url);
  const headers = new Headers({ 'Content-Type': 'application/json' });
  applySecurityHeaders(headers, url, url.pathname);
  headers.set('X-Request-Id', requestId);
  headers.set('Cache-Control', 'no-store');
  headers.set('Access-Control-Allow-Origin', '*');
  const body: Record<string, unknown> = { error, ...(detail ? { detail } : {}), ...(extra ?? {}), requestId };
  return new Response(JSON.stringify(body), { status, headers });
}

/** Root body-size limit with a structured 413 (hono's default is
 *  plain text and, via the old onError, surfaced as a 500). */
export function jsonBodyLimit() {
  return bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c: any) =>
      structuredError(c, 413, 'PAYLOAD_TOO_LARGE', `Request body exceeds the ${MAX_BODY_BYTES}-byte limit.`)
  });
}

// Route table for the whole worker surface (root + sub-apps). Used
// by the root 404/405 envelope and to scope the JSON guard to real
// body-taking routes — malformed JSON to an unknown path is a 404,
// and to a wrong-method path a 405, not a 400. Keep in sync with the
// routes registered in index.ts and the sub-apps.
export const KNOWN_ROUTES: Array<[string, string]> = [
  ['GET', '/health'], ['GET', '/registry'], ['GET', '/dashboard'],
  ['GET', '/dashboard/data'], ['GET', '/llms.txt'], ['GET', '/llms-full.txt'],
  ['GET', '/robots.txt'], ['GET', '/security.txt'],
  ['GET', '/.well-known/agent.json'], ['GET', '/.well-known/agent-card.json'],
  ['GET', '/.well-known/agent-registration.json'], ['GET', '/.well-known/x402'],
  ['GET', '/.well-known/security.txt'], ['GET', '/sdk-manifest.json'],
  ['POST', '/paid/check-work'], ['POST', '/verify/work'], ['POST', '/verify/sources'], ['POST', '/verify/result'], ['GET', '/verify/key'],
  ['GET', '/openapi.json'], ['POST', '/mcp'], ['GET', '/mcp'], ['DELETE', '/mcp'],
  ['POST', '/message:send'], ['POST', '/v1/message:send'],
  ['POST', '/message:stream'], ['POST', '/v1/message:stream'],
  ['GET', '/tasks'], ['GET', '/v1/tasks'],
  ['GET', '/tasks/:id'], ['GET', '/v1/tasks/:id'],
  ['POST', '/a2a'], ['POST', '/'],
  ['POST', '/verify-escrow'], ['GET', '/validate'], ['POST', '/validate'],
  ['POST', '/receipts/verify'], ['POST', '/deals'], ['GET', '/deals/:id'],
  ['GET', '/deals/:id/receipt'], ['POST', '/v2/x402/settle'],
  ['POST', '/deals/:id/release'], ['POST', '/deals/:id/release-milestone'],
  ['POST', '/deals/:id/release-split'], ['GET', '/fees/quote'], ['GET', '/fees'],
  ['POST', '/admin/premium'], ['GET', '/revenue'], ['GET', '/revenue/:dealId'],
  ['POST', '/services'], ['GET', '/services'], ['GET', '/services/:id'],
  ['GET', '/providers/:address'], ['GET', '/providers/:address/reputation'],
  ['POST', '/deals/:id/refund'], ['POST', '/deals/:id/dispute'],
  ['POST', '/deals/:id/dispute/resolve'], ['GET', '/x402/pay'],
  ['POST', '/x402/settle'], ['GET', '/erc8004/reputation'],
  ['GET', '/erc8004/agent'], ['GET', '/erc8004/feedback/:dealId'],
  ['GET', '/erc8004/feedback/:dealId/calldata']
];
export function routePatternMatches(pattern: string, pathname: string): boolean {
  const p = pattern.split('/');
  const a = pathname.split('/');
  return p.length === a.length && p.every((seg, i) => seg.startsWith(':') ? a[i].length > 0 : seg === a[i]);
}

// POST routes that legitimately take no body.
const EMPTY_BODY_OK = [/^\/deals\/[^/]+\/refund$/, /^\/x402\/settle$/];

/** Reject malformed / non-object JSON bodies before any handler runs,
 *  so every POST route answers 400 INVALID_JSON instead of throwing
 *  into a 500. Runs after the body limit; reads a clone, the handler
 *  still reads the original. */
export function jsonBodyGuard() {
  return async (c: any, next: any) => {
    const method = c.req.method;
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') return next();
    const pathname = new URL(c.req.url).pathname;
    if (pathname === '/mcp') return next(); // JSON-RPC parse errors there
    if (pathname === '/paid/check-work') return next(); // price first: marketplaces probe with no body
    // A2A bindings answer with their own error envelope (-32700 etc.).
    if (pathname === '/a2a' || pathname === '/' || pathname === '/message:send' || pathname === '/v1/message:send') return next();
    const isKnownBodyRoute = KNOWN_ROUTES.some(
      ([m, pat]) => m === method && routePatternMatches(pat, pathname)
    );
    if (!isKnownBodyRoute) return next(); // 404/405 envelope decides
    let text = '';
    try {
      text = await c.req.raw.clone().text();
    } catch {
      return next(); // unreadable body: let the handler/body-limit decide
    }
    if (text.trim() === '') {
      if (EMPTY_BODY_OK.some((re) => re.test(pathname))) return next();
      return structuredError(c, 400, 'INVALID_JSON', 'Request body must be a JSON object; an empty body was sent.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return structuredError(c, 400, 'INVALID_JSON', 'Request body is not valid JSON.');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return structuredError(c, 400, 'INVALID_BODY', 'Request body must be a JSON object.');
    }
    return next();
  };
}

/** The root hardening middleware. Register FIRST so it wraps CORS,
 *  every sub-app, and error responses alike. */
export function httpHardening() {
  return async (c: any, next: any) => {
    const url = new URL(c.req.url);
    const requestId = validRequestId(c.req.header('X-Request-Id')) ?? newRequestId();
    c.set('requestId', requestId);

    if (c.req.url.length > MAX_URL_CHARS) {
      return structuredError(c, 414, 'URI_TOO_LONG', `Request URL exceeds ${MAX_URL_CHARS} characters.`);
    }
    for (const h of ['X-PAYMENT', 'PAYMENT-SIGNATURE']) {
      const v = c.req.header(h);
      if (v && v.length > MAX_PAYMENT_HEADER_CHARS) {
        return structuredError(c, 431, 'REQUEST_HEADER_FIELDS_TOO_LARGE', `${h} header exceeds ${MAX_PAYMENT_HEADER_CHARS} characters.`);
      }
    }

    await next();

    const res: Response = c.res;
    const headers = new Headers(res.headers);
    applySecurityHeaders(headers, url, url.pathname);
    headers.set('X-Request-Id', requestId);
    const etagCacheControl =
      c.req.method === 'GET' && res.status === 200 ? ETAG_PATHS[url.pathname] : undefined;
    headers.set('Cache-Control', etagCacheControl ?? 'no-store');

    // Conditional GET for static discovery / dashboard-data.
    if (etagCacheControl) {
      const text = await res.clone().text();
      // /dashboard/data carries a per-second generatedAt; hashing it
      // would defeat revalidation. Hash the aggregates themselves —
      // a 304 then means "the data you hold is still the data",
      // generatedAt included, which stays truthful.
      let hashInput = text;
      if (url.pathname === '/dashboard/data') {
        try {
          const parsed = JSON.parse(text);
          delete parsed.generatedAt;
          hashInput = JSON.stringify(parsed);
        } catch {
          /* hash the raw body */
        }
      }
      const etag = `"${(await sha256Hex(hashInput)).slice(0, 32)}"`;
      headers.set('ETag', etag);
      if (ifNoneMatchMatches(c.req.header('If-None-Match'), etag)) {
        headers.delete('Content-Type');
        headers.delete('Content-Length');
        c.res = new Response(null, { status: 304, headers });
        return;
      }
      c.res = new Response(text, { status: res.status, headers });
      return;
    }

    // Structured error envelope. 402 is the x402 payment challenge
    // (a protocol document, not an error) and JSON-RPC bodies are
    // spec-shaped; both keep their bytes, request id in the header.
    if (res.status >= 400 && res.status !== 402) {
      const contentType = res.headers.get('Content-Type') ?? '';
      const declaredLength = Number(res.headers.get('Content-Length') ?? '0');
      if (declaredLength <= 262_144) {
        const text = await res.clone().text().catch(() => '');
        if (contentType.includes('application/json')) {
          try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !('jsonrpc' in parsed)) {
              // Protocol-shaped error objects (A2A HTTP+JSON envelope
              // {error:{code:-32001,…}}) keep their shape; only the
              // request id is added alongside.
              if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.code === 'number') {
                parsed.requestId = requestId;
                headers.set('Content-Type', 'application/json');
                headers.delete('Content-Length');
                c.res = new Response(JSON.stringify(parsed), { status: res.status, headers });
                return;
              }
              if (typeof parsed.error !== 'string' && typeof parsed.reason === 'string') {
                parsed.error = parsed.reason;
              }
              if (typeof parsed.error !== 'string') parsed.error = errorCodeForStatus(res.status);
              parsed.requestId = requestId;
              headers.set('Content-Type', 'application/json');
              headers.delete('Content-Length');
              c.res = new Response(JSON.stringify(parsed), { status: res.status, headers });
              return;
            }
          } catch {
            /* fall through to the plain-text wrap */
          }
        } else if (text.length <= 262_144) {
          const detail = text.trim();
          const body: Record<string, unknown> = {
            error: errorCodeForStatus(res.status),
            ...(detail && detail !== `${res.status} ${res.statusText}`.trim() ? { detail: detail.slice(0, 512) } : {}),
            requestId
          };
          headers.set('Content-Type', 'application/json');
          headers.delete('Content-Length');
          c.res = new Response(JSON.stringify(body), { status: res.status, headers });
          return;
        }
      }
    }

    c.res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}

/** Shared onError: HTTPExceptions keep their status (body-limit 413s
 *  used to surface as 500s); everything else is a clean JSON 500 with
 *  no internal message. */
export function structuredOnError(err: any, c: any): Response {
  const status = typeof err?.status === 'number' ? err.status : null;
  if (status && status >= 400 && status < 600) {
    return structuredError(c, status, errorCodeForStatus(status));
  }
  console.error('unhandled worker error:', err?.message ?? String(err));
  return structuredError(c, 500, 'INTERNAL_ERROR');
}
