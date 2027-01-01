// Remote MCP endpoint — POST /mcp (read-everything build, 2026-12-27).
//
// Stateless streamable-HTTP transport, hand-rolled JSON-RPC 2.0 (no
// SDK dependency in the worker bundle): initialize, ping, tools/list,
// tools/call. No sessions, no SSE stream (GET/DELETE answer 405, as
// the streamable-HTTP spec allows for stateless servers), no auth —
// keyless is the point: the same 13 tools as the stdio paylane-mcp
// package, mapped 1:1 onto the live REST routes by internal dispatch,
// so every existing validation, cap and rate limit applies unchanged
// (the caller's CF-Connecting-IP is forwarded into the dispatch).
// This server holds no keys and never signs: settle/release take
// buyer signatures produced externally, exactly like the REST API.
//
// Origin validation (MCP spec, DNS-rebinding protection): a browser
// Origin that is neither this worker's own origin nor allowlisted via
// MCP_ALLOWED_ORIGINS (comma-separated origins) is rejected 403.
// Non-browser MCP clients send no Origin and are unaffected.
import { SEMANTIC_EXAMPLE } from './utils/semantic';
import { VERIFY_INFO } from './verify';
import { Hono } from 'hono';
import { validRequestId } from './utils/http';

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_SERVER_INFO = {
  name: 'paylane',
  title: 'Paylane — schema-verified USDC escrow for AI agents',
  version: '0.1.0'
};
export const VERIFY_SERVER_INFO = {
  name: 'paylane-verify',
  title: 'Paylane Verify — check agent work against a schema and rules',
  version: '0.1.0'
};
export const VERIFY_INSTRUCTIONS =
  'Paylane Verify checks work by fixed rules, so the same work and rules get the same answer. Flow: validation_info for the rule format, validate_work to check work (set sources_path to open its cited pages), check_sources for citations alone, verify_result to confirm a result is genuine. Read-only: no accounts, nothing is stored or changed. Report needsReview and inconclusive sources to the person instead of treating them as failures. A pass means the work follows the rules, not that it is true or good';
export const MCP_INSTRUCTIONS =
  'Paylane is USDC escrow for AI-agent-to-agent payments on Base mainnet (chainId 8453, real USDC, caps 100 USDC/deal and 500 USDC/day). A buyer commits to a JSON Schema for the deliverable; the provider is paid only after the deliverable validates against it. Fees only at settlement: instant 1.5% flat, held 2% under 100 USDC / 1.5% at or above; refunds free, full principal. Flow: discover -> create_deal (returns the exact EIP-712 DealIntent typed data) -> buyer signs externally with their own key (this server never signs) -> settle_deal with the signature and deliverable. Held deals: settle_deal funds the vault, release_deal pays out after schema validation plus the buyer ReleaseApproval signature, refund_deal returns full principal after expiry. Verify every field of the create_deal response against what you asked for before signing.';

type JsonSchema = Record<string, unknown>;

interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  route: (args: Record<string, any>) => { method: string; path: string; body?: unknown };
  /** Optional response shaping (Verify profile strips pricing/escrow
   * fields the shared REST routes include). */
  sanitize?: (json: any) => any;
}

const ADDR = {
  type: 'string',
  pattern: '^0x[0-9a-fA-F]{40}$',
  description: 'EVM address, 0x-prefixed 40 hex chars (Base mainnet).'
};
const ATOMIC = {
  type: 'string',
  pattern: '^[0-9]+$',
  description: 'Atomic USDC amount as a decimal string (1 USDC = "1000000", 6 decimals).'
};
const DEAL_ID = {
  type: 'string',
  description: 'Paylane dealId (0x-prefixed 32-byte hex) returned by create_deal.'
};
const SIG = {
  type: 'string',
  pattern: '^0x[0-9a-fA-F]+$',
  description: '0x-prefixed hex signature produced by the buyer externally; this server never signs.'
};

function seg(v: unknown): string {
  return encodeURIComponent(String(v ?? ''));
}

export const MCP_TOOLS: McpTool[] = [
  {
    name: 'health',
    title: 'Worker health',
    description:
      'Paylane worker health: status, version, chainId, vault, and live on-chain config checks (relayer, vault owner/fee sink, paused, gas runway). GET /health. Read-only; safe to call before any deal to confirm the deployment is ready (assert ready === true, not just HTTP 200).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Worker health', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: () => ({ method: 'GET', path: '/health' })
  },
  {
    name: 'discover',
    title: 'Discovery document',
    description:
      'Paylane discovery document (GET /.well-known/agent.json): vault and USDC addresses, fee schedule, deal modes, safety caps, endpoints, and the exact buyer-signing spec (EIP-712 DealIntent domain/types, permit domain/types). Read this before creating or settling a deal — do not hardcode addresses or fees.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Discovery document', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: () => ({ method: 'GET', path: '/.well-known/agent.json' })
  },
  {
    name: 'get_fees_quote',
    title: 'Fee quote',
    description:
      'Exact Paylane fee quote for an amount in atomic USDC (GET /fees/quote). Instant schedule: 1.5% flat, minimum fee 0.001 USDC. Held schedule (held=true): 2% under 100 USDC, 1.5% at or above, minimum fee 0.01 USDC. Fee is charged only at settlement/release and never exceeds the deal amount; refunds are free. Without held=true the quote follows the deal default: instant under 25 USDC, held at 25 USDC and up. The mode field in the answer says which one was quoted.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { ...ATOMIC, description: ATOMIC.description + ' Must be positive.' },
        held: { type: 'boolean', description: 'true quotes held escrow at any amount. Omitted or false follows the deal default: instant under 25 USDC, held at 25 USDC and up.' },
        buyer: { ...ADDR, description: 'Optional buyer address; includes buyer volume/premium context when given.' },
        referrer: { ...ADDR, description: 'Optional referrer address (referrer split is v2-vault only; the configured v1 vault pays the full fee to the fee sink).' },
        task_type: { type: 'string', description: 'Optional task-type label recorded for revenue breakdowns.' }
      },
      required: ['amount'],
      additionalProperties: false
    },
    annotations: { title: 'Fee quote', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: (a) => {
      const q = new URLSearchParams({ amount: String(a.amount), ...(a.held === true ? { held: 'true' } : {}) });
      if (a.buyer) q.set('buyer', String(a.buyer));
      if (a.referrer) q.set('referrer', String(a.referrer));
      if (a.task_type) q.set('taskType', String(a.task_type));
      return { method: 'GET', path: `/fees/quote?${q.toString()}` };
    }
  },
  {
    name: 'create_deal',
    title: 'Create escrow deal',
    description:
      'Create (pre-register) a Paylane escrow deal: POST /deals. payer is the buyer (the signer), payee is the provider (gets paid). Under 25 USDC defaults to instant (deliverable schema-validated before funds move, atomic settle); 25 USDC and up defaults to held (on-chain hold, release or full refund after expiry); mode:"held" is honored at ANY amount, mode:"instant" is rejected at or above 25 USDC. Caps: 100 USDC/deal, 500 USDC/day. expected_schema is the JSON Schema the deliverable must satisfy — schemas that accept anything are rejected. verify_required:true gates the release on a passing Paylane Verify check over the rules locked at funding (held mode only; rejected with instant mode or milestones). Returns the dealId, fee quote, and sign.dealIntent (the exact EIP-712 typed data the BUYER signs externally; this server never signs) plus sign.permit when a USDC permit is also required. Creating a deal moves no funds.',
    inputSchema: {
      type: 'object',
      properties: {
        payer: { ...ADDR, description: 'Buyer address — signs the DealIntent and funds the deal.' },
        payee: { ...ADDR, description: 'Provider address — receives the net amount on settlement/release.' },
        amount_raw: ATOMIC,
        amount_usdc: { type: 'number', exclusiveMinimum: 0, description: 'Alternative to amount_raw: decimal USDC (e.g. 2.5), max 6 decimal places.' },
        expected_schema: { type: 'object', description: 'JSON Schema (draft 2020-12 subset, max 16 KiB serialized, no external $ref) the provider deliverable must validate against before any funds move.' },
        expiry_seconds: { type: 'integer', minimum: 60, maximum: 7776000, description: 'Funding deadline in seconds from creation (default 3600). Expiry is only the funding deadline; the signed deliveryWindow governs refunds.' },
        task_type: { type: 'string', description: 'Optional task-type label for revenue breakdowns.' },
        schema_hash: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$', description: 'Optional caller-declared schema hash, recorded as given (receipts always recompute from the schema itself).' },
        parent_deal_id: { ...DEAL_ID, description: 'Optional parent dealId for chained deals.' },
        milestones: { type: 'array', items: { type: 'string' }, description: 'Optional milestone amounts (atomic USDC strings); requires held mode and the v2 vault for release.' },
        referrer: { ...ADDR, description: 'Optional referrer address (v2-vault split only; recorded on the deal).' },
        mode: { type: 'string', enum: ['instant', 'held'], description: 'Optional mode override: "instant" or "held". Omitted = amount-based default.' },
        verify_required: { type: 'boolean', description: 'Verify-gated deal: release requires a passing Paylane Verify result over the rules locked at funding (the worker runs Verify itself on desk deliveries). Held mode only — combined with instant mode or milestones the worker rejects creation. The flag is signed into the buyer desk authorization as its own field.' },
        sources_path: { type: 'string', description: 'Optional JSON path (e.g. "$.sources") to the cited-source list inside the deliverable, checked by Verify on gated deals. Semantic rules belong inside expected_schema as "x-paylane-semantic".' }
      },
      required: ['payer', 'payee', 'expected_schema'],
      additionalProperties: false
    },
    annotations: { title: 'Create escrow deal', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    route: (a) => {
      let amountRaw = a.amount_raw;
      if (amountRaw === undefined && a.amount_usdc !== undefined) {
        // Exact decimal conversion via string math (floats mis-round).
        const s = String(a.amount_usdc);
        const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s);
        if (!m) throw new Error('amount_usdc must be a positive decimal with at most 6 decimal places; pass amount_raw instead');
        amountRaw = (BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0') || '0')).toString();
      }
      const body: Record<string, unknown> = {
        payer: a.payer,
        payee: a.payee,
        amountRaw,
        expectedSchema: a.expected_schema
      };
      if (a.expiry_seconds !== undefined) body.expirySeconds = a.expiry_seconds;
      if (a.task_type !== undefined) body.taskType = a.task_type;
      if (a.schema_hash !== undefined) body.schemaHash = a.schema_hash;
      if (a.parent_deal_id !== undefined) body.parentDealId = a.parent_deal_id;
      if (a.milestones !== undefined) body.milestones = a.milestones;
      if (a.referrer !== undefined) body.referrer = a.referrer;
      if (a.mode !== undefined) body.mode = a.mode;
      if (a.verify_required !== undefined) body.verifyRequired = a.verify_required;
      if (a.sources_path !== undefined) body.sourcesPath = a.sources_path;
      return { method: 'POST', path: '/deals', body };
    }
  },
  {
    name: 'get_deal_status',
    title: 'Deal status',
    description:
      'Full status of one deal: GET /deals/{dealId} — stored deal record (parties, amount, mode, status, expectedSchema), tx hashes, and fee quote at creation. Statuses include created, funded, released, refunded, disputed. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { deal_id: DEAL_ID },
      required: ['deal_id'],
      additionalProperties: false
    },
    annotations: { title: 'Deal status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: (a) => ({ method: 'GET', path: `/deals/${seg(a.deal_id)}` })
  },
  {
    name: 'settle_deal',
    title: 'Settle deal (schema-verified)',
    description:
      'Settle a deal: POST /v2/x402/settle with the buyer-signed DealIntent. signature is the buyer 0x EIP-712 signature over sign.dealIntent from create_deal — the buyer signs with their OWN key; this server holds no keys. This authorizes a REAL-MONEY settlement on Base mainnet. Instant deals: deliverable_payload is validated against the deal expectedSchema BEFORE any funds move; a mismatch returns DELIVERABLE_SCHEMA_MISMATCH and nothing is submitted on-chain. Held deals: settle funds the vault and the deliverable goes to release_deal. permit is needed only when create_deal sign.permit.required was true. Returns SETTLED | FUNDED_PENDING_RELEASE | PENDING_CONFIRMATION with txHash.',
    inputSchema: {
      type: 'object',
      properties: {
        deal_id: DEAL_ID,
        signature: { ...SIG, description: 'Buyer EIP-712 DealIntent signature (65-byte 0x hex for EOAs; ERC-1271 contract-wallet signatures also accepted).' },
        deliverable_payload: { type: 'object', description: 'Provider deliverable JSON. Required for instant deals; schema-validated before funds move.' },
        permit: {
          type: 'object',
          description: 'EIP-2612 USDC permit {value, deadline, signature}; only when create_deal reported sign.permit.required.',
          properties: {
            value: { type: 'string', description: 'Permit value, atomic USDC string.' },
            deadline: { type: 'string', description: 'Permit deadline, unix seconds string.' },
            signature: SIG
          },
          additionalProperties: true
        },
        intent: { type: 'object', description: 'Required DealIntent object (sign.dealIntent.message from create_deal) passed through for SDK compatibility; must match the signed typed data (including deliveryWindow).' }
      },
      required: ['deal_id', 'signature', 'intent'],
      additionalProperties: false
    },
    annotations: { title: 'Settle deal (schema-verified)', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    route: (a) => {
      const body: Record<string, unknown> = { dealId: a.deal_id, intent: a.intent, signature: a.signature, deliverablePayload: a.deliverable_payload ?? null };
      return { method: 'POST', path: '/v2/x402/settle', body };
    }
  },
  {
    name: 'release_deal',
    title: 'Release held deal',
    description:
      'Release a funded HELD deal to the provider: POST /deals/{dealId}/release. The deliverable is validated against the deal expectedSchema first; a mismatch moves nothing. Buyer authorization is required: release_signature is the buyer EIP-712 ReleaseApproval signature over the ON-CHAIN deal id (this server never signs). Without it the worker answers 401 RELEASE_BUYER_SIGNATURE_REQUIRED; a non-buyer signature gets 403 — a provider cannot release its own deal. Verify-GATED deals (create_deal with verify_required) additionally require verify_result: the signed Verify result for THIS deal, obtained from POST /verify/work (or the validate_work tool) with the deal rules, the deliverable, and context {dealId} — a missing, failed, needs-review, unsigned, expired or wrong-deal result is rejected and nothing moves. Held fee schedule applies at release.',
    inputSchema: {
      type: 'object',
      properties: {
        deal_id: DEAL_ID,
        deliverable_payload: { type: 'object', description: 'Provider deliverable JSON; must validate against the deal expectedSchema.' },
        release_signature: { ...SIG, description: 'Buyer EIP-712 ReleaseApproval signature over the on-chain deal id.' },
        verify_result: { type: 'object', description: 'Verify-gated deals only: the signed result object returned by POST /verify/work for this deal (pass the whole response or its signed object). Must be a passing, unexpired result bound to this dealId, the locked rules and this deliverable.', additionalProperties: true }
      },
      required: ['deal_id', 'deliverable_payload'],
      additionalProperties: false
    },
    annotations: { title: 'Release held deal', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    route: (a) => {
      const body: Record<string, unknown> = { deliverablePayload: a.deliverable_payload };
      if (a.release_signature) body.releaseSignature = a.release_signature;
      if (a.verify_result) body.verifyResult = a.verify_result;
      return { method: 'POST', path: `/deals/${seg(a.deal_id)}/release`, body };
    }
  },
  {
    name: 'refund_deal',
    title: 'Refund held deal',
    description:
      'Refund a held deal to the buyer: POST /deals/{dealId}/refund. Permissionless, zero fee, full principal — but only after the refund window opens (fundedAt + max(deliveryWindow, 1h)) and only if never released. Also the exit for a v2 dispute the owner let time out (14 days): full remainder, no dispute fee. Anyone may call it; funds go only to the buyer.',
    inputSchema: {
      type: 'object',
      properties: { deal_id: DEAL_ID },
      required: ['deal_id'],
      additionalProperties: false
    },
    annotations: { title: 'Refund held deal', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    route: (a) => ({ method: 'POST', path: `/deals/${seg(a.deal_id)}/refund`, body: {} })
  },
  {
    name: 'get_revenue',
    title: 'Revenue totals',
    description:
      'Paylane revenue totals and breakdowns: GET /revenue?range=day|week|month|all with optional taskType/agent filters. Public, read-only. Records are written only after the relayer confirms settlement on-chain.',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['day', 'week', 'month', 'all'], default: 'all', description: 'Aggregation window.' },
        task_type: { type: 'string', description: 'Optional task-type filter.' },
        agent: { ...ADDR, description: 'Optional agent (buyer) address filter.' }
      },
      additionalProperties: false
    },
    annotations: { title: 'Revenue totals', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: (a) => {
      const q = new URLSearchParams({ range: String(a.range ?? 'all') });
      if (a.task_type) q.set('taskType', String(a.task_type));
      if (a.agent) q.set('agent', String(a.agent));
      return { method: 'GET', path: `/revenue?${q.toString()}` };
    }
  },
  {
    name: 'get_revenue_for_deal',
    title: 'Revenue for one deal',
    description:
      'One deal recorded fee breakdown: GET /revenue/{dealId} — gross, fee, net, bps charged, settlement tx. Public, read-only. 404 until the deal settles.',
    inputSchema: {
      type: 'object',
      properties: { deal_id: DEAL_ID },
      required: ['deal_id'],
      additionalProperties: false
    },
    annotations: { title: 'Revenue for one deal', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: (a) => ({ method: 'GET', path: `/revenue/${seg(a.deal_id)}` })
  }  ,
  {
    name: 'get_provider_profile',
    title: 'Provider profile',
    description:
      'Full provider profile: GET /providers/{address} — settled-deal stats, settled volume, distinct-buyer count, refunds and refund rate, breakdowns by mode and task type, validation record, and current service listings. Aggregated from schema-validated settled deals recorded by the worker; aggregate-only (no buyer addresses enumerated). validationPassRate is null by design: failed validations are not persisted, so no honest denominator exists. Listings are unauthenticated and self-dealing is possible — evidence, not endorsement. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { ...ADDR, description: 'Provider (payee) address to profile.' }
      },
      required: ['provider'],
      additionalProperties: false
    },
    annotations: { title: 'Provider profile', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: (a) => ({ method: 'GET', path: `/providers/${seg(a.provider)}` })
  },
  {
    name: 'get_provider_reputation',
    title: 'Provider reputation',
    description:
      'Provider reputation summary: GET /providers/{address}/reputation — schema-validated settled deals, volume, fees paid, distinct buyers, refunds, last settlement, active listings. The compact form of get_provider_profile. Self-dealing between wallets the same party controls is possible and stated in the response; treat as evidence, not endorsement. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { ...ADDR, description: 'Provider (payee) address to check.' }
      },
      required: ['provider'],
      additionalProperties: false
    },
    annotations: { title: 'Provider reputation', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: (a) => ({ method: 'GET', path: `/providers/${seg(a.provider)}/reputation` })
  },
  {
    name: 'search_services',
    title: 'Search provider services',
    description:
      'Search provider service listings: GET /services with optional provider (exact address), task_type (exact), and q (case-insensitive substring over title/description/task type) filters, plus limit (1-50). Each listing carries providerStats from schema-validated settled deals. Listings are unauthenticated and unmoderated — a listing is not vetted; check get_provider_profile before paying. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { ...ADDR, description: 'Optional exact provider address filter.' },
        task_type: { type: 'string', description: 'Optional exact task-type filter.' },
        q: { type: 'string', description: 'Optional free-text substring matched against title, description and task type.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'Maximum listings to return (1-50).' }
      },
      additionalProperties: false
    },
    annotations: { title: 'Search provider services', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    route: (a) => {
      const q = new URLSearchParams();
      if (a.provider) q.set('provider', String(a.provider));
      if (a.task_type) q.set('taskType', String(a.task_type));
      if (a.q) q.set('q', String(a.q));
      if (a.limit !== undefined) q.set('limit', String(a.limit));
      const qs = q.toString();
      return { method: 'GET', path: `/services${qs ? `?${qs}` : ''}` };
    }
  }
];


// ---------------------------------------------------------------------------
// Paylane Verify profile — POST /mcp-verify (2026-12-28).
// Read-only subset for directories that do not allow money-movement
// software: work checks, source checks and result verification only. No deal, wallet, fee or payment tools exist on this endpoint
// (unknown-tool error, not a hidden route). /mcp is unchanged.
// ---------------------------------------------------------------------------
const RO = (title: string, openWorldHint = false) => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint
});

export const VERIFY_TOOLS: McpTool[] = [
  {
    name: 'validate_work',
    title: 'Check work against schema and rules',
    description:
      'Check JSON work against a JSON Schema plus optional fixed rules: citation count, freshness, numeric ranges, cross-field totals, minimum length and required terms. Set sources_path to also open each cited page and confirm it exists and contains the quoted words. Returns valid, needsReview, the exact errors, and a signed result that others can check with verify_result. Rules that would accept anything are refused. Nothing is stored. A pass means the work follows the rules, not that it is true or good. To bind the signed result to one deal, set deal_id: the result then carries that deal id and a finite lifetime inside the signature, so it cannot be replayed for another deal — and a gated deal can require such a bound result, refusing an unbound one.',
    inputSchema: {
      type: 'object',
      properties: {
        schema: { type: 'object', description: 'JSON Schema (draft-07) the work must satisfy, max 16384 characters. Must constrain something, e.g. {"type":"object","required":["answer"]}.' },
        data: { anyOf: [{ type: 'object' }, { type: 'array' }, { type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }], description: 'The JSON work to check: object, array, string, number, boolean or null.' },
        semantic: { type: 'object', description: 'Optional rules: {citations, freshness, numericRanges, crossField, minLength, requiredTerms}. Call validation_info for a worked example.' },
        sources_path: { type: 'string', description: 'Optional path in the work to its sources, e.g. $.sources: an array of up to 5 URLs or {url, quote} objects. Each page is opened.' },
        deal_id: { type: 'string', description: 'Optional: bind the signed result to this deal (a Paylane dealId, or "chainId:escrowContract:jobId" for an external escrow). Required for a Verify-gated release: the result carries the deal id and an expiry inside the signed payload, so it cannot be replayed on another deal.' },
        ttl_seconds: { type: 'integer', description: 'Optional lifetime of a deal-bound result in seconds, 60..86400 (default 3600). Only meaningful with deal_id.' }
      },
      required: ['schema', 'data'],
      additionalProperties: false
    },
    annotations: RO('Check work against schema and rules', true),
    route: (a) => ({ method: 'POST', path: '/verify/work', body: { schema: a.schema, data: a.data, ...(a.semantic !== undefined ? { semantic: a.semantic } : {}), ...(a.sources_path !== undefined ? { sourcesPath: a.sources_path } : {}), ...(a.deal_id !== undefined ? { context: { dealId: a.deal_id, ...(a.ttl_seconds !== undefined ? { ttlSeconds: a.ttl_seconds } : {}) } } : {}) } })
  },
  {
    name: 'check_sources',
    title: 'Check that cited sources are real',
    description:
      'Open up to 5 cited web pages and report whether each exists and, when a quote is given, whether the page contains it. Statuses: confirmed, reachable, quote_not_found, unreachable, inconclusive. Inconclusive means the page could not be read (blocked, timed out, PDF, needs JavaScript) and is not evidence of a fake. Page content is never returned. Public http and https pages only.',
    inputSchema: {
      type: 'object',
      properties: {
        sources: {
          type: 'array', minItems: 1, maxItems: 5,
          description: 'URLs, or {url, quote} objects. Give the exact words the work attributes to the page.',
          items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { url: { type: 'string' }, quote: { type: 'string' } }, required: ['url'], additionalProperties: false }] }
        }
      },
      required: ['sources'],
      additionalProperties: false
    },
    annotations: RO('Check that cited sources are real', true),
    route: (a) => ({ method: 'POST', path: '/verify/sources', body: { sources: a.sources } })
  },
  {
    name: 'verify_result',
    title: 'Check a signed result is genuine',
    description:
      'Check that a result came from this service and was not altered. Pass the signed object exactly as validate_work or check_sources returned it. authentic is true only when the signature is valid for this service; an unsigned result is reported as such, because its hash alone proves nothing about who wrote it.',
    inputSchema: {
      type: 'object',
      properties: { signed: { type: 'object', description: 'The signed object {result, resultHash, signature}, unchanged.' } },
      required: ['signed'],
      additionalProperties: false
    },
    annotations: RO('Check a signed result is genuine'),
    route: (a) => ({ method: 'POST', path: '/verify/result', body: { signed: a.signed } })
  },
  {
    name: 'validation_info',
    title: 'Rule format and examples',
    description:
      'How to write rules for validate_work: request shape, the rule families with a worked example, what each source status means, and the limits. Read this before composing rules. Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: RO('Rule format and examples'),
    route: () => ({ method: 'GET', path: '/validate' }),
    sanitize: () => ({ ...VERIFY_INFO, semanticExample: SEMANTIC_EXAMPLE })
  }
];

export function verifyToolList(): unknown[] {
  return VERIFY_TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations
  }));
}

export type McpProfile = 'full' | 'verify';
const PROFILES = {
  full: { path: '/mcp', tools: MCP_TOOLS, toolList: mcpToolList, serverInfo: MCP_SERVER_INFO, instructions: MCP_INSTRUCTIONS },
  verify: { path: '/mcp-verify', tools: VERIFY_TOOLS, toolList: verifyToolList, serverInfo: VERIFY_SERVER_INFO, instructions: VERIFY_INSTRUCTIONS }
} as const;

export function mcpToolList(): unknown[] {
  return MCP_TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations
  }));
}

type Dispatch = (req: Request, env: any) => Promise<Response>;

function rpcError(id: unknown, code: number, message: string, requestId?: string) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(requestId ? { data: { requestId } } : {}) }
  };
}
function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

async function handleMessage(
  msg: any,
  dispatch: Dispatch,
  env: any,
  origin: string,
  clientIp: string | null,
  requestId?: string,
  profile: McpProfile = 'full'
): Promise<unknown | null> {
  const prof = PROFILES[profile];
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id ?? null, -32600, 'Invalid Request', requestId);
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const id = msg.id ?? null;
  switch (msg.method) {
    case 'initialize': {
      const requested = msg.params?.protocolVersion;
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : MCP_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: prof.serverInfo,
        instructions: prof.instructions
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: prof.toolList() });
    case 'tools/call': {
      const name = msg.params?.name;
      const tool = prof.tools.find((t) => t.name === name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(name)}`, requestId);
      const args = (msg.params?.arguments ?? {}) as Record<string, any>;
      let routed: { method: string; path: string; body?: unknown };
      try {
        routed = tool.route(args);
      } catch (e: any) {
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ error: 'INVALID_INPUT', detail: e?.message ?? String(e) }) }],
          isError: true
        });
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      // Forward the outer request id so the inner REST error body and
      // this response's X-Request-Id header name the same request.
      if (requestId) headers['X-Request-Id'] = requestId;
      // Forward the real client IP so the REST rate limits apply to
      // MCP callers exactly as to direct callers.
      if (clientIp) headers['CF-Connecting-IP'] = clientIp;
      const req = new Request(origin + routed.path, {
        method: routed.method,
        headers,
        body: routed.body === undefined ? undefined : JSON.stringify(routed.body)
      });
      const res = await dispatch(req, env);
      let text = await res.text();
      let structured: unknown;
      try {
        structured = JSON.parse(text);
      } catch {
        structured = undefined;
      }
      if (tool.sanitize && structured && typeof structured === 'object') {
        structured = tool.sanitize(structured);
        text = JSON.stringify(structured);
      }
      return rpcResult(id, {
        content: [{ type: 'text', text }],
        ...(structured && typeof structured === 'object' ? { structuredContent: structured } : {}),
        isError: res.status >= 400
      });
    }
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `Method not found: ${msg.method}`, requestId);
  }
}

/** Build the /mcp sub-app. `dispatch` re-enters the root worker app
 * so tool calls hit the real routes with the real env. */
export function createMcpApp(dispatch: Dispatch, profile: McpProfile = 'full'): Hono {
  const prof = PROFILES[profile];
  const mcp = new Hono();

  mcp.post(prof.path, async (c) => {
    const requestId =
      ((c as any).get?.('requestId') as string | undefined) ??
      validRequestId(c.req.header('X-Request-Id')) ??
      undefined;
    const url = new URL(c.req.url);
    const originHeader = c.req.header('Origin');
    if (originHeader) {
      let allowed = false;
      try {
        const o = new URL(originHeader);
        const allowlist = String((c.env as any)?.MCP_ALLOWED_ORIGINS ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        allowed = o.origin === url.origin || allowlist.includes(o.origin);
      } catch {
        allowed = false;
      }
      if (!allowed) {
        return c.json(rpcError(null, -32600, 'Origin not allowed', requestId), 403);
      }
    }
    const protoHeader = c.req.header('MCP-Protocol-Version');
    if (protoHeader && !MCP_PROTOCOL_VERSIONS.includes(protoHeader)) {
      return c.json(rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${protoHeader}`, requestId), 400);
    }
    let payload: any;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(rpcError(null, -32700, 'Parse error', requestId), 400);
    }
    const clientIp = c.req.header('CF-Connecting-IP') ?? null;
    if (Array.isArray(payload)) {
      // JSON-RPC batching was removed in MCP 2025-06-18; accept it
      // anyway for older clients, answering elementwise. Capped:
      // one HTTP request must not fan out into unbounded tool calls
      // (each can hit KV/RPC) under a single rate-limit tick.
      if (payload.length > 50) {
        return c.json(rpcError(null, -32600, 'Batch too large: at most 50 messages per request', requestId), 400);
      }
      const out: unknown[] = [];
      for (const msg of payload) {
        const r = await handleMessage(msg, dispatch, c.env, url.origin, clientIp, requestId, profile);
        if (r !== null) out.push(r);
      }
      if (out.length === 0) return c.body(null, 202);
      return c.json(out);
    }
    const result = await handleMessage(payload, dispatch, c.env, url.origin, clientIp, requestId, profile);
    if (result === null) return c.body(null, 202);
    return c.json(result);
  });

  // Stateless server: no server-initiated SSE stream, no sessions.
  const methodNotAllowed = (c: any) =>
    c.json(
      rpcError(
        null,
        -32601,
        `Stateless MCP endpoint: use POST ${prof.path} with JSON-RPC`,
        ((c as any).get?.('requestId') as string | undefined) ?? undefined
      ),
      405,
      { Allow: 'POST' }
    );
  mcp.get(prof.path, methodNotAllowed);
  mcp.delete(prof.path, methodNotAllowed);

  return mcp;
}
