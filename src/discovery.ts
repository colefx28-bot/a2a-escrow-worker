// Discovery truth-ledger (read-everything build, 2026-12-27):
//   GET /llms-full.txt       — full LLM-ingestible document
//   GET /sdk-manifest.json   — machine-readable truth ledger
//   GET /.well-known/x402    — x402 discovery document (v1, honest)
//   GET /openapi.json        — OpenAPI 3.1 for the REST surface
//
// Comparison copy rule (synthesis 2026-12-27): "Silence settles
// there. Schema settles here." is sourced to AGIRAILS' own docs
// (undisputed delivery settles after the dispute window "without
// on-chain proof verification"; covenant accepts/returns are
// free-text, not machine-checked). Sub-$5 fee math only: above $5
// AGIRAILS' 1% beats Paylane's 1.5% and we say so. Never claim:
// cheaper above $5, milestone exclusivity, reputation/discovery
// superiority, decentralized disputes, audited.
import { Hono } from 'hono';
import { ERC8004_AGENT_ID, ERC8004_AGENT_REGISTRY_CAIP, ERC8004_REPUTATION_REGISTRY } from './utils/receipt';

export interface DiscoveryContext {
  version: string;
  chainId: number;
  vault: string;
  network: string;
  usdc: string;
  minDealUsdc: string;
  maxDealUsdc: string;
  dailyVolumeCapUsdc: string;
  v1Configured: boolean;
}

type CtxForEnv = (env: any) => DiscoveryContext;

const COMPARISON = `## How Paylane differs from silence-settle escrow

Silence settles there. Schema settles here.

The closest comparable escrow for agents (AGIRAILS/ACTP) declares what a
provider accepts and returns as free-text covenant fields, and its own
docs state that undisputed delivery settles after the dispute window
"without on-chain proof verification" — the buyer must notice bad work
within the window (about 48 hours) and post a dispute bond to fight it.
Paylane inverts the default: the buyer commits to a JSON Schema at deal
creation, the deliverable is machine-validated against it, and no valid
output means no release. No vigilance tax, no bond to contest work that
never matched the spec. Providers are paid on validation, not after a
dispute window.

Fee honesty: Paylane charges 1.5% instant (held: 2% under 100 USDC,
1.5% at or above) with NO minimum fee beyond 0.001/0.01 USDC floors
capped at the deal size. AGIRAILS charges 1% with a $0.05 minimum. On a
$1 deal that is $0.015 here vs their $0.05 floor; on a $0.10 deal,
$0.0015 vs $0.05. Above $5 their 1% is cheaper than our 1.5% — we do
not claim otherwise. Caps here are $100/deal and $500/day while the
service scales; they rise only after further review.`;

const LIMITATIONS = [
  'Safety caps are always on: $100/deal, $500/day settled volume. Caps rise only after further review.',
  'Release of held deals is executed by the operator (owner/relayer) key, gated by schema validation AND the buyer ReleaseApproval signature. The arbiter for v2 disputes is the contract owner — a single key, not decentralized arbitration.',
  'The configured vault is v1: no on-chain disputes, no milestone/split release, no volume/premium/referrer fee features (those exist on the deployed-but-unconfigured v2 vault). A stalled v1 held deal refunds in full to the buyer after expiry; the provider has no on-chain recourse.',
  'Escrow deals use x402 v1 (exact scheme + DealIntent signature). One separate call, POST /paid/check-work, uses standard x402 v2 through the Coinbase facilitator when it is configured; it never touches escrow deals.',
  'Validation receipts are unsigned unless a dedicated RECEIPT_SIGNING_KEY is bound (the relayer/owner key is never used for receipt signing); every receipt field is recomputable or on-chain verifiable either way.',
  'ERC-8004 reputation starts empty: no feedback has been submitted yet, and Paylane never seeds its own. The on-chain registration file has known drift (agentId null, MCP endpoint pointing at the repo) — see GET /erc8004/agent.',
  'Service listings (POST /services) are unmoderated and unvetted.',
  'One deployment settles one chain. This worker settles the chain in /.well-known/agent.json configuredChainId only.',
  'A2A interface scope: SendMessage/GetTask only (HTTP+JSON POST /message:send, GET /tasks/{id}; JSON-RPC at POST /a2a). A task IS an escrow deal (id = dealId) — there is no chat task store, no streaming, no push notifications, no task list/cancel (those answer UnsupportedOperation -32004; unknown ids answer TaskNotFound -32001). Creating a deal via A2A moves no funds: the buyer must still sign the DealIntent and settle via POST /v2/x402/settle.'
];

export function createDiscoveryApp(ctxForEnv: CtxForEnv): Hono {
  const app = new Hono();

  app.get('/llms-full.txt', (c) => {
    const origin = new URL(c.req.url).origin;
    const ctx = ctxForEnv(c.env as any);
    const body = `# Paylane — full document

> Paylane checks an agent's work against rules set up front and returns a repeatable, signed result. Buyers can require a passing check before USDC escrow releases. USDC escrow for AI-agent-to-agent payments on Base. A buyer agent commits to a JSON Schema for the deliverable; the provider is paid only after the deliverable validates against it. Status: live on Base mainnet (chainId 8453) with real USDC, caps 100 USDC/deal and 500 USDC/day. This deployment settles chainId ${ctx.chainId} only. Safety caps are always on: 100 USDC/deal, 500 USDC/day.

Paylane is the trust layer for agent commerce: agents can pay each other with plain transfers or x402, but nothing checks the work before the money moves. Paylane does. Small deals settle atomically after schema verification; held deals are escrowed on-chain in the Paylane vault and are either released after the deliverable validates (plus the buyer's ReleaseApproval signature) or refunded in full after expiry. A held deal can opt in to verifyRequired at creation: the rules are locked at funding, and release then also requires a passing Paylane Verify result bound to the deal — no pass, no pay. The buyer never sends a transaction and never needs ETH — it signs an EIP-712 DealIntent (and, when required, an EIP-2612 USDC permit) off-chain, and the Paylane relayer submits and pays gas. A standing USDC allowance granted to the vault works instead of a permit.

${COMPARISON}

## Fees

Charged only when a deal settles or is released. Refunds are free and return 100% of principal.

- Instant settle: 1.5% flat, minimum fee 0.001 USDC
- Held escrow: 2% under 100 USDC; 1.5% at or above 100 USDC; minimum fee 0.01 USDC
- Minimum fees are capped at the settled amount; there is no other minimum
- Dispute resolution (v2 vault): 1%, charged only on resolution
- Volume discounts, premium zero-fee deals and a 20% referrer share exist ONLY on the v2 vault, which is deployed but not the configured vault

## Safety properties

- Held escrow at ANY amount (mode:"held"); under 25 USDC defaults to instant, 25+ to held; explicit instant is rejected at or above 25 USDC
- Permissionless refund after the refund window: anyone can call refund(dealId) on the vault; buyer receives full principal, no fee, no operator approval
- Caps always on: min ${ctx.minDealUsdc} USDC, max ${ctx.maxDealUsdc} USDC per deal, ${ctx.dailyVolumeCapUsdc} USDC settled per trailing 24h
- Deliverable schema validation before any funds move; mismatch settles nothing (422 DELIVERABLE_SCHEMA_MISMATCH)
- Release requires BOTH a schema-valid deliverable AND the buyer's EIP-712 ReleaseApproval signature — a provider cannot release its own deal
- Verify-gated release (opt-in, held deals): verifyRequired:true locks the check rules at funding; release requires a passing, deal-bound Paylane Verify result — a failed or unsigned result releases nothing, and the permissionless expiry refund is unchanged
- Buyer signatures verified with OpenZeppelin SignatureChecker (EOA + ERC-1271 contract wallets)

## Validation receipts and ERC-8004

Every schema-validated settlement has a portable receipt:
GET /deals/{dealId}/receipt — {schemaHash, deliverableHash, result,
amount, txHash, dealId, receiptHash}. Hashes are keccak256 of canonical
JSON, recomputable by anyone; the tx is verifiable on-chain. Receipts
are unsigned unless a dedicated receipt-signing key is bound — the
relayer/owner key never signs receipts (see Limitations).

Paylane is ERC-8004 agentId ${ERC8004_AGENT_ID} (${ERC8004_AGENT_REGISTRY_CAIP}).
- GET /erc8004/reputation — live reputation summary from the registry
- GET /erc8004/agent — on-chain registration vs well-known file, with drift
- GET /erc8004/feedback/{dealId} — canonical feedback file anchored to the deal's validation receipt
- GET /erc8004/feedback/{dealId}/calldata — unsigned giveFeedback calldata the BUYER sends from their own wallet (Paylane never seeds its own reputation)

## MCP (Model Context Protocol)

Remote, keyless, stateless streamable-HTTP: POST ${origin}/mcp
JSON-RPC initialize / tools/list / tools/call / ping. Thirteen tools:
health, discover, get_fees_quote, create_deal, get_deal_status,
settle_deal, release_deal, refund_deal, get_revenue,
get_revenue_for_deal, get_provider_profile, get_provider_reputation,
search_services. The server holds no keys and never signs;
settle/release take buyer signatures produced externally. A stdio
package (paylane-mcp) with the same tools ships in the repo under mcp/.

A second, read-only MCP profile serves Paylane Verify at POST /mcp-verify — validate_work, check_sources, verify_result, validation_info. It returns signed check results that any escrow can use and has no deal, wallet, fee, or payment tools. It is also the checker behind verifyRequired deals.

## How a deal works

1. POST /deals {payer, payee, amountRaw, expectedSchema, mode?} -> dealId + sign.dealIntent typed data (+ sign.permit when required)
2. Buyer signs the DealIntent (+ USDC permit, when sign.permit.required) off-chain and sends both with the settle call in step 3 — the worker submits the permit before funding (gasless; buyer needs no ETH). A standing USDC allowance granted to the vault also works and skips the permit. The escrow desk is disabled; there is no desk step. Verify every field first.
3. POST /v2/x402/settle {dealId, intent, signature, deliverablePayload} — validated, then settled/funded by the relayer. The signed nonce must equal the dealId (422 INTENT_NONCE_MUST_BE_DEAL_ID otherwise)
4. Held: POST /deals/{dealId}/release {deliverablePayload, releaseSignature} or POST /deals/{dealId}/refund after the refund window
5. GET /deals/{dealId}/receipt for the validation receipt

## Endpoints

- GET /health — readiness (assert ready === true)
- GET /.well-known/agent.json — full discovery + signing spec
- GET /.well-known/agent-card.json — A2A agent card
- GET /.well-known/agent-registration.json — ERC-8004 registration file
- GET /.well-known/x402 — x402 discovery document
- GET /openapi.json — OpenAPI 3.1
- GET /sdk-manifest.json — truth ledger (versions, surfaces, limitations)
- GET /llms.txt, GET /llms-full.txt — LLM summaries
- POST /mcp — remote MCP (streamable HTTP, keyless)
- POST /message:send — A2A HTTP+JSON SendMessage (data part {payer,payee,amountRaw,expectedSchema} opens a deal, returns {task:{id=dealId, state TASK_STATE_INPUT_REQUIRED}}; {action:"validate",schema,data} and plain text return {message:{...}} — A2A v1 oneof wrapper)
- GET /tasks/{dealId} — A2A GetTask (task = deal; unknown id -> 404 TaskNotFound -32001)
- POST /a2a — A2A JSON-RPC 2.0 SendMessage/GetTask (aliases message/send, tasks/get; also POST /)
- POST /deals, GET /deals/{dealId}, GET /deals/{dealId}/receipt
- POST /v2/x402/settle, POST /x402/settle, GET /x402/pay
- POST /deals/{dealId}/release, /refund, /dispute, /dispute/resolve
- GET /fees/quote?amountUsdc=<dollars>&mode=instant|held (or amount=<atomic>&held=true|false); /fees is an alias
- GET /registry, GET /revenue, GET /revenue/{dealId}
- POST /services, GET /services (with providerStats; provider/taskType/q search filters), GET /services/{id}
- GET /providers/{address} — full provider profile (stats, settled volume, services, validation record; aggregate-only, validationPassRate null because failed validations are not recorded)
- GET /providers/{address}/reputation — validation-backed settled-deal track record (self-dealing possible, stated in response)
- GET /erc8004/reputation, GET /erc8004/agent, GET /erc8004/feedback/{dealId}[/calldata]
- GET /dashboard — human read-only status page; GET /dashboard/data — public aggregates

## Contracts

- Configured vault: ${ctx.vault} (chainId ${ctx.chainId}, ${ctx.v1Configured ? 'v1' : 'v2'})
- Base mainnet v1 vault: 0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d
- Base mainnet v2 vault (deployed, not configured): 0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA
- Base Sepolia v1 vault (testing): 0xdbe6429d7f436Bded3F1e620c7878afe18fD221f
- Base Sepolia signed vault (testing): 0xe8bF615ebfD714c3D3CA7eef2c2dFD730F26E641 — EscrowVaultGuarded: only the operator can submit deals, and release requires the buyer's ReleaseApproval signature on-chain (signatures are bound to this vault address; sign fresh for it)
- USDC (configured chain): ${ctx.usdc}
- ERC-8004 identity registry: 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432
- ERC-8004 reputation registry: ${ERC8004_REPUTATION_REGISTRY}
- Fee sink: 0x44b28353654bf6E94687aD3af17583263c2d6834

## Limitations (the honest list)

${LIMITATIONS.map((l) => `- ${l}`).join('\n')}

## Source

- Worker + MCP + integrations: https://github.com/colefx28-bot/a2a-escrow-worker
- Contracts: https://github.com/colefx28-bot/paylane
- Website: https://pay-lane.com
- Dashboard: ${origin}/dashboard
- Operator: Low Level Logic Labs LLC
`;
    return c.text(body, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  });

  app.get('/sdk-manifest.json', (c) => {
    const origin = new URL(c.req.url).origin;
    const ctx = ctxForEnv(c.env as any);
    return c.json({
      name: 'paylane',
      organization: 'Low Level Logic Labs LLC',
      manifestSchema: 'paylane.sdk-manifest/v1',
      version: ctx.version,
      status: 'live',
      audited: false,
      auditNote: 'Caps stay $100/deal, $500/day while the service scales; they rise only after further review.',
      chain: { chainId: ctx.chainId, network: ctx.network, vault: ctx.vault, vaultVersion: ctx.v1Configured ? 'v1' : 'v2', usdc: ctx.usdc },
      fees: {
        instantBps: 150,
        heldUnder100UsdcBps: 200,
        heldAtOrAbove100UsdcBps: 150,
        instantMinimumFeeUsdc: '0.001',
        heldMinimumFeeUsdc: '0.01',
        refundBps: 0,
        settlementOnly: true
      },
      caps: { minDealUsdc: ctx.minDealUsdc, maxDealUsdc: ctx.maxDealUsdc, dailyVolumeCapUsdc: ctx.dailyVolumeCapUsdc },
      surfaces: {
        rest: { baseUrl: origin, discovery: `${origin}/.well-known/agent.json`, openapi: `${origin}/openapi.json` },
        dashboard: { url: `${origin}/dashboard`, data: `${origin}/dashboard/data`, auth: 'none', readOnly: true },
        website: { url: 'https://pay-lane.com', domain: 'pay-lane.com' },
        mcpRemote: { url: `${origin}/mcp`, transport: 'streamable-http', auth: 'none', tools: 13 },
        a2a: {
          httpJson: { messageSend: `${origin}/message:send`, getTask: `${origin}/tasks/{dealId}` },
          jsonRpc: { url: `${origin}/a2a`, methods: ['SendMessage', 'GetTask', 'message/send', 'tasks/get'] },
          agentCard: `${origin}/.well-known/agent-card.json`,
          taskModel: 'task = escrow deal (id = dealId); created deals are TASK_STATE_INPUT_REQUIRED until buyer signs + settles; no streaming/push/list/cancel (-32004), unknown task -32001'
        },
        mcpStdio: { package: 'paylane-mcp', registry: 'pypi', repoPath: 'mcp/', tools: 13 },
        sdkTypescript: { repoPath: 'sdk/', note: 'In-repo SDK (worker/sdk), not yet on npm.' },
        sdkPython: { repoPath: 'sdk/paylane.py', note: 'In-repo SDK, not yet on PyPI.' },
        integrations: { repoPath: 'integrations/', frameworks: ['langchain', 'vercel-ai'], note: 'In-repo, not yet published.' },
        x402: { version: 1, scheme: 'exact', discovery: `${origin}/.well-known/x402`, bazaarListed: false },
        erc8004: {
          agentId: ERC8004_AGENT_ID,
          agentRegistry: ERC8004_AGENT_REGISTRY_CAIP,
          reputationRegistry: ERC8004_REPUTATION_REGISTRY,
          reputation: `${origin}/erc8004/reputation`,
          agent: `${origin}/erc8004/agent`
        }
      },
      discovery: {
        llmsTxt: `${origin}/llms.txt`,
        llmsFullTxt: `${origin}/llms-full.txt`,
        agentJson: `${origin}/.well-known/agent.json`,
        agentCard: `${origin}/.well-known/agent-card.json`,
        agentRegistration: `${origin}/.well-known/agent-registration.json`
      },
      limitations: LIMITATIONS,
      comparison: {
        line: 'Silence settles there. Schema settles here.',
        sourcing:
          'AGIRAILS docs state undisputed delivery settles after the dispute window "without on-chain proof verification" and covenant accepts/returns are free-text. Fee comparison is sub-$5 math only; above $5 their 1% beats our 1.5%.'
      }
    });
  });

  app.get('/.well-known/x402', (c) => {
    const origin = new URL(c.req.url).origin;
    const ctx = ctxForEnv(c.env as any);
    return c.json({
      x402Version: 1,
      name: 'Paylane',
      description:
        'USDC escrow for AI agents on Base: schema-verified settlement and held escrow. x402 exact-scheme payments additionally require a DealIntent-domain signature (payload.intentSignature) so funds route through escrow logic, not a bare transfer.',
      resources: [
        {
          resource: `${origin}/x402/pay`,
          type: 'http',
          x402Version: 1,
          accepts: [
            {
              scheme: 'exact',
              network: ctx.network,
              asset: ctx.usdc,
              payTo: null,
              maxAmountRequired: null,
              description:
                'Dynamic: GET /x402/pay?amount=<atomic>&payTo=<0x...> returns the exact payment requirements for a deal-sized payment; POST /x402/settle with X-PAYMENT header plus intentSignature settles through the escrow vault. Amount and payTo are per-deal, caps 100 USDC/deal and 500 USDC/day.'
            }
          ]
        }
      ],
      note: 'Escrow deals are x402 v1. POST /paid/check-work is standard x402 v2: call it without payment to get the current price in a 402 answer, or a 503 while it is not live.'
    });
  });

  app.get('/openapi.json', (c) => {
    const origin = new URL(c.req.url).origin;
    const ctx = ctxForEnv(c.env as any);
    const json = (description: string) => ({
      description,
      content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } }
    });
    const dealIdParam = {
      name: 'dealId',
      in: 'path',
      required: true,
      schema: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' },
      description: 'Paylane dealId from POST /deals.'
    };
    return c.json({
      openapi: '3.1.0',
      info: {
        title: 'Paylane — USDC escrow for AI agents',
        version: ctx.version,
        description:
          'Paylane checks an agent\'s work against rules set up front and returns a repeatable, signed result. Buyers can require a passing check before USDC escrow releases. USDC escrow on Base: buyer commits to a JSON Schema, provider is paid only after the deliverable validates. Instant 1.5%; held 2% under 100 USDC / 1.5% at or above; refunds free. Caps 100 USDC/deal, 500 USDC/day. Full signing spec: /.well-known/agent.json. Remote MCP: POST /mcp.',
        contact: { url: 'https://github.com/colefx28-bot/a2a-escrow-worker' }
      },
      servers: [{ url: origin }],
      paths: {
        '/dashboard/data': { get: { operationId: 'dashboardData', summary: 'Public aggregates: totals, cap usage, recent settlements (no payer/payee)', responses: { '200': json('Dashboard aggregates') } } },
        '/health': { get: { operationId: 'health', summary: 'Worker readiness (assert ready === true)', responses: { '200': json('Health body; ready:false means degraded') } } },
        '/.well-known/agent.json': { get: { operationId: 'discover', summary: 'Full discovery + signing spec', responses: { '200': json('Discovery document') } } },
        '/fees/quote': {
          get: {
            operationId: 'feeQuote',
            summary: 'Exact fee quote',
            parameters: [
              { name: 'amount', in: 'query', required: true, schema: { type: 'string', pattern: '^[0-9]+$' }, description: 'Atomic USDC (1 USDC = 1000000).' },
              { name: 'mode', in: 'query', schema: { type: 'string', enum: ['instant', 'held'] }, description: 'Omitted = the deal default: instant under 25 USDC, held at 25 USDC and up. instant at 25 USDC or more is rejected (400).' },
              { name: 'held', in: 'query', schema: { type: 'boolean' }, description: 'true quotes held escrow. false is the same as omitting it.' },
              { name: 'buyer', in: 'query', schema: { type: 'string' } },
              { name: 'referrer', in: 'query', schema: { type: 'string' } },
              { name: 'taskType', in: 'query', schema: { type: 'string' } }
            ],
            responses: { '200': json('Fee quote'), '400': json('Invalid amount/address') }
          }
        },
        '/deals': {
          post: {
            operationId: 'createDeal',
            summary: 'Create (pre-register) an escrow deal; returns signing typed data. Moves no funds.',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['payer', 'payee', 'amountRaw', 'expectedSchema'],
                    properties: {
                      payer: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: 'Buyer address (signer).' },
                      payee: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: 'Provider address.' },
                      amountRaw: { type: 'string', pattern: '^[0-9]+$', description: 'Atomic USDC.' },
                      expectedSchema: { type: 'object', description: 'JSON Schema the deliverable must satisfy.' },
                      mode: { type: 'string', enum: ['instant', 'held'] },
                      verifyRequired: { type: 'boolean', description: 'Held deals only: lock the Verify check rules (expectedSchema + semantic rules + sourcesPath) at funding; release then requires a passing signed Paylane Verify result, presented as verifyResult on the release call. Rejected at creation on instant deals and on milestone deals.' },
                      sourcesPath: { type: 'string', description: 'Optional path to the cited sources inside the deliverable, e.g. $.sources. On verifyRequired deals Verify opens each cited page. Put semantic rules inside expectedSchema as x-paylane-semantic.' },
                      expirySeconds: { type: 'integer', minimum: 60, maximum: 7776000 },
                      taskType: { type: 'string' },
                      schemaHash: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' },
                      parentDealId: { type: 'string' },
                      milestones: { type: 'array', items: { type: 'string' } },
                      referrer: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }
                    }
                  }
                }
              }
            },
            responses: { '200': json('DEAL_PRE_REGISTERED with sign.dealIntent / sign.permit'), '400': json('Validation error'), '422': json('Cap exceeded'), '429': json('Rate limited') }
          }
        },
        '/deals/{dealId}': { get: { operationId: 'getDeal', summary: 'Deal status', parameters: [dealIdParam], responses: { '200': json('Deal record'), '404': json('UNKNOWN_DEAL') } } },
        '/deals/{dealId}/desk/fund': { post: { operationId:'deskFund', summary:'DISABLED (desk off; answers DESK_DISABLED) — Held desk: buyer DealIntent + deskAuthorization + USDC permit ONLY to Paylane; relayer permit+fund (gasless)', parameters:[dealIdParam], responses:{'200':json('DESK_FUNDED'),'401':json('bad sig'),'422':json('permit/terms')} } },
        '/deals/{dealId}/desk/authorize': { post: { operationId:'deskAuthorize', summary:'DISABLED (desk off; answers DESK_DISABLED) — Instant desk: DealIntent + deskAuthorization; store buyer authorization at Paylane only; verify-then-settle on deliver', parameters:[dealIdParam], responses:{'200':json('DESK_AUTHORIZED')} } },
        '/deals/{dealId}/desk/deliver': { post: { operationId:'deskDeliver', summary:'DISABLED (desk off; answers DESK_DISABLED) — Provider delivers ONLY to Paylane (providerSignature personal_sign); verify schema+semantic, pay, then work released. No buyer approval.', parameters:[dealIdParam], responses:{'200':json('DESK_RELEASED + verdict'),'422':json('DESK_VERIFY_FAILED, work withheld')} } },
        '/deals/{dealId}/desk/work': { post: { operationId:'deskWork', summary:'DISABLED (desk off; answers DESK_DISABLED) — Buyer retrieves deliverable after payment (buyerSignature personal_sign)', parameters:[dealIdParam], responses:{'200':json('deliverablePayload'),'409':json('WORK_NOT_RELEASED')} } },
        '/deals/{dealId}/verdict': { get: { operationId:'getVerdict', summary:'Signed/unsigned validation verdict (hash-anchored)', parameters:[dealIdParam], responses:{'200':json('paylane.verdict/v1'),'409':json('VERDICT_NOT_AVAILABLE')} } },
        '/deals/{dealId}/receipt': {
          get: {
            operationId: 'getDealReceipt',
            summary: 'Validation receipt for a schema-validated settlement (hash-anchored; signed only if a dedicated receipt key is bound)',
            parameters: [dealIdParam],
            responses: { '200': json('paylane.validation-receipt/v1'), '404': json('UNKNOWN_DEAL'), '409': json('RECEIPT_NOT_AVAILABLE') }
          }
        },
        '/v2/x402/settle': {
          post: {
            operationId: 'settleDeal',
            summary: 'Settle/fund a deal with the buyer-signed DealIntent; instant deliverable schema-validated before funds move',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['dealId', 'paymentPayload'],
                    properties: {
                      dealId: { type: 'string' },
                      paymentPayload: {
                        type: 'object',
                        required: ['signature'],
                        properties: {
                          signature: { type: 'string', description: 'Buyer EIP-712 DealIntent signature.' },
                          permit: { type: 'object', description: 'EIP-2612 permit when required.' }
                        }
                      },
                      deliverablePayload: { type: 'object', description: 'Required for instant deals.' },
                      intent: { type: 'object' }
                    }
                  }
                }
              }
            },
            responses: { '200': json('SETTLED or FUNDED_PENDING_RELEASE'), '202': json('PENDING_CONFIRMATION'), '422': json('DELIVERABLE_SCHEMA_MISMATCH / terms mismatch') }
          }
        },
        '/deals/{dealId}/release': {
          post: {
            operationId: 'releaseDeal',
            summary: 'Release held deal: schema-valid deliverable + buyer ReleaseApproval signature; verifyRequired deals also require the signed Verify result (verifyResult)',
            parameters: [dealIdParam],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['deliverablePayload'],
                    properties: {
                      deliverablePayload: { type: 'object' },
                      releaseSignature: { type: 'string', description: 'Buyer EIP-712 ReleaseApproval over on-chain deal id.' },
                      verifyResult: { type: 'object', description: 'Required only when the deal was created with verifyRequired:true: the signed Paylane Verify result object returned by POST /verify/work for this deal (or that whole response). The worker verifies the signature and that the result is bound to this deal and its locked rules; a failed, unsigned, or mismatched result releases nothing.' }
                    }
                  }
                }
              }
            },
            responses: { '200': json('RELEASED'), '401': json('RELEASE_BUYER_SIGNATURE_REQUIRED'), '403': json('Non-buyer signature'), '422': json('DELIVERABLE_SCHEMA_MISMATCH / VERIFY_RESULT_REQUIRED / VERIFY_* gate failure on verifyRequired deals') }
          }
        },
        '/deals/{dealId}/refund': {
          post: {
            operationId: 'refundDeal',
            summary: 'Permissionless full-principal refund after the refund window',
            parameters: [dealIdParam],
            responses: { '200': json('REFUNDED'), '409': json('Refund window not open / already released') }
          }
        },
        '/x402/pay': { get: { operationId: 'x402Pay', summary: 'x402 v1 payment requirements for a deal-sized payment', responses: { '200': json('Payment requirements'), '402': json('PAYMENT-REQUIRED style challenge (v1)') } } },
        '/x402/settle': { post: { operationId: 'x402Settle', summary: 'x402 v1 settle with X-PAYMENT header + intentSignature', responses: { '200': json('Settled'), '402': json('Invalid/missing payment') } } },
        '/registry': { get: { operationId: 'registry', summary: 'Vaults, fees, caps', responses: { '200': json('Registry document') } } },
        '/revenue': { get: { operationId: 'revenue', summary: 'Revenue totals/breakdowns', responses: { '200': json('Revenue summary') } } },
        '/revenue/{dealId}': { get: { operationId: 'revenueForDeal', summary: 'One deal fee breakdown', parameters: [dealIdParam], responses: { '200': json('Revenue record'), '404': json('No record') } } },
        '/services': {
          get: { operationId: 'listServices', summary: 'List provider services (unmoderated)', responses: { '200': json('Services') } },
          post: { operationId: 'createService', summary: 'List a provider service (unmoderated)', responses: { '201': json('SERVICE_LISTED') } }
        },
        '/providers/{address}': { get: { operationId: 'providerProfile', summary: 'Full provider profile: stats, settled volume, services, validation record (aggregate-only)', responses: { '200': json('Provider profile'), '400': json('INVALID_PROVIDER_ADDRESS') } } },
        '/providers/{address}/reputation': { get: { operationId: 'providerReputation', summary: 'Provider reputation summary from schema-validated settled deals', responses: { '200': json('Provider reputation'), '400': json('INVALID_PROVIDER_ADDRESS') } } },
        '/erc8004/reputation': { get: { operationId: 'erc8004Reputation', summary: 'ERC-8004 reputation summary for agentId 1242894 (live RPC read)', responses: { '200': json('Reputation summary'), '502': json('RPC unavailable') } } },
        '/erc8004/agent': { get: { operationId: 'erc8004Agent', summary: 'On-chain registration vs well-known file drift check', responses: { '200': json('Drift report'), '502': json('RPC unavailable') } } },
        '/erc8004/feedback/{dealId}': { get: { operationId: 'erc8004FeedbackFile', summary: 'Canonical ERC-8004 feedback file for a settled deal', parameters: [dealIdParam], responses: { '200': json('Feedback file (canonical bytes)'), '404': json('UNKNOWN_DEAL'), '409': json('Not settled') } } },
        '/erc8004/feedback/{dealId}/calldata': { get: { operationId: 'erc8004FeedbackCalldata', summary: 'Unsigned giveFeedback calldata for the buyer wallet', parameters: [dealIdParam], responses: { '200': json('{to, data, value, feedbackURI, feedbackHash}'), '404': json('UNKNOWN_DEAL'), '409': json('Not settled') } } },
        '/message:send': {
          post: {
            operationId: 'a2aSendMessage',
            summary: 'A2A HTTP+JSON SendMessage: data part {payer,payee,amountRaw,expectedSchema} pre-registers a deal and returns {task:{...}} (id=dealId, state TASK_STATE_INPUT_REQUIRED, no funds moved until buyer signs + POST /v2/x402/settle); {action:"validate",schema,data} and plain text/missing fields return {message:{...}} (A2A v1 oneof wrapper)',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['message'],
                    properties: {
                      message: {
                        type: 'object',
                        required: ['messageId', 'role', 'parts'],
                        properties: {
                          messageId: { type: 'string' },
                          role: { type: 'string', enum: ['ROLE_USER', 'ROLE_AGENT', 'user', 'agent'] },
                          contextId: { type: 'string' },
                          taskId: { type: 'string', description: 'Existing dealId to report state for.' },
                          parts: {
                            type: 'array',
                            items: {
                              type: 'object',
                              description: 'A2A v1 ProtoJSON part: {text} or {data:{payer,payee,amountRaw,expectedSchema,mode?} | {action:"validate",schema,data}} (legacy {kind,text/data} accepted on input)'
                            }
                          }
                        }
                      },
                      configuration: { type: 'object', additionalProperties: true }
                    }
                  }
                }
              }
            },
            responses: { '200': json('A2A Task (deal created / state) or Message (validate verdict / required fields)'), '400': json('A2A error envelope {error:{code,message,status}}; -32602 invalid params, -32700 parse error'), '429': json('Rate limited') }
          }
        },
        '/tasks/{taskId}': {
          get: {
            operationId: 'a2aGetTask',
            summary: 'A2A GetTask: task = escrow deal by dealId; state mapped from deal status (created=TASK_STATE_INPUT_REQUIRED, funded/submitted/disputed=TASK_STATE_WORKING, released/settled=TASK_STATE_COMPLETED, refunded=TASK_STATE_CANCELED)',
            parameters: [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' }, description: 'Paylane dealId (0x + 64 hex).' }],
            responses: { '200': json('A2A Task with paylane-deal artifact'), '404': json('TaskNotFound: {error:{code:-32001,…}}') }
          }
        },
        '/a2a': {
          post: {
            operationId: 'a2aJsonRpc',
            summary: 'A2A JSON-RPC 2.0: SendMessage, GetTask (aliases message/send, tasks/get). CancelTask/ListTasks/streaming/push -> -32004/-32003; unknown task -> -32001; unknown method -> -32601. Also served at POST /.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            responses: { '200': json('JSON-RPC result or error envelope'), '400': json('Parse error -32700 / batch too large') }
          }
        },
        '/validate': {
          get: { operationId: 'validatePricing', summary: 'Standalone validation pricing/shape (free tier 60/min/IP; paid $0.01/call planned, not charged)', responses: { '200': json('Pricing, body shape, semantic gates') } },
          post: { operationId: 'validate', summary: 'Validate data against JSON Schema + optional semantic gates; returns {valid,errors,semanticErrors,schemaHash,dataHash}', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['schema','data'], properties: { schema: { type: 'object' }, data: {}, semantic: { type: 'object' } } } } } }, responses: { '200': json('Validation verdict'), '400': json('MISSING_FIELDS/INVALID_SCHEMA/INVALID_SEMANTIC_RULES/SCHEMA_TOO_LARGE'), '429': json('Rate limited') } }
        },
        '/receipts/verify': { post: { operationId: 'verifyReceipt', summary: 'Verify a paylane validation receipt (hash/signature when bound)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['receipt'], properties: { receipt: { type: 'object' }, expectedSigner: { type: 'string' } } } } } }, responses: { '200': json('Verification result'), '400': json('MISSING_FIELDS') } } },
        '/.well-known/agent-card.json': { get: { operationId: 'agentCard', summary: 'A2A v1.0 Agent Card (caps, fees, unaudited status, HTTP+JSON + JSONRPC interfaces)', responses: { '200': json('Agent Card') } } },
        '/message:stream': { post: { operationId: 'a2aStreamUnsupported', summary: 'A2A streaming not supported (capabilities.streaming=false)', responses: { '400': json('UnsupportedOperation {error:{code:-32004}}') } } },
        '/mcp-verify': {
          post: {
            operationId: 'mcpVerify',
            summary: 'Paylane Verify read-only MCP endpoint (stateless streamable HTTP, keyless): validate_work, check_sources (opens cited pages), verify_result, validation_info. No deal, wallet, fee or payment tools.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            responses: { '200': json('JSON-RPC response'), '202': { description: 'Notification accepted' }, '403': json('Origin not allowed') }
          }
        },
        '/mcp': {
          post: {
            operationId: 'mcp',
            summary: 'Remote MCP endpoint (stateless streamable HTTP, keyless): JSON-RPC initialize/tools/list/tools/call/ping',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
            responses: { '200': json('JSON-RPC response'), '202': { description: 'Notification accepted' }, '403': json('Origin not allowed') }
          }
        }
      }
    });
  });

  return app;
}
