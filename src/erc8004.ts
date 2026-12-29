// ERC-8004 read hooks (read-everything build, 2026-12-27).
//
// Paylane is registered on Base mainnet as agentId 1242894 in the
// ERC-8004 Identity Registry. These routes are READ-ONLY plus
// unsigned calldata building:
//   GET /erc8004/reputation          — getClients + getSummary via RPC
//   GET /erc8004/agent               — on-chain registration vs the
//                                      served well-known file (drift)
//   GET /erc8004/feedback/:dealId    — canonical feedback file per deal
//   GET /erc8004/feedback/:dealId/calldata — unsigned giveFeedback
//                                      calldata for the BUYER to send
// Nothing here sends a transaction or holds a key. Paylane never
// submits feedback about itself (the registry reverts on
// owner/operator self-feedback, and seeding reputation would be
// exactly the silence-settle theater this product exists to replace).
import { Hono } from 'hono';
import { createPublicClient, parseAbi } from 'viem';
import { base } from 'viem/chains';
import { configuredRpcUrl, failoverTransport, rpcUrlsForChain } from './utils/rpc';
import { canonicalJson } from './utils/canonical';
import {
  ERC8004_AGENT_ID,
  ERC8004_AGENT_REGISTRY_CAIP,
  ERC8004_IDENTITY_REGISTRY,
  ERC8004_REPUTATION_REGISTRY,
  REPUTATION_ABI,
  buildFeedbackFile,
  buildGiveFeedbackCalldata,
  dealHasReceipt,
  parseFeedbackParams
} from './utils/receipt';

const IDENTITY_ABI = parseAbi([
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)'
]);

type LoadDeal = (env: any, dealId: string) => Promise<any | null>;

// In-isolate cache: reputation/agent reads are RPC-backed and public;
// 60 s freshness is plenty and bounds RPC amplification (same pattern
// as /health).
const cache = new Map<string, { at: number; body: unknown }>();
function cached(key: string): unknown | null {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < 60_000 ? hit.body : null;
}
function store(key: string, body: unknown): void {
  if (cache.size > 100) cache.clear();
  cache.set(key, { at: Date.now(), body });
}

function mainnetClient(env: any) {
  // ERC-8004 registration lives on Base mainnet regardless of which
  // chain this worker settles; always read mainnet.
  const configured = configuredRpcUrl(env ?? {});
  const urls = rpcUrlsForChain(true, configured?.includes('sepolia') ? undefined : configured);
  return createPublicClient({ chain: base, transport: failoverTransport(urls) });
}

function decodeRegistration(tokenUri: string): Record<string, any> | null {
  try {
    if (tokenUri.startsWith('data:application/json;base64,')) {
      const b64 = tokenUri.slice('data:application/json;base64,'.length);
      return JSON.parse(atob(b64));
    }
    if (tokenUri.startsWith('data:application/json,')) {
      return JSON.parse(decodeURIComponent(tokenUri.slice('data:application/json,'.length)));
    }
    if (tokenUri.trim().startsWith('{')) return JSON.parse(tokenUri);
  } catch {
    return null;
  }
  return null; // https:// URI — caller reports it unresolved
}

export function createErc8004App(loadDeal: LoadDeal, vaultForEnv: (env: any) => { chainId: number; vault: string }): Hono {
  const app = new Hono();

  app.get('/erc8004/reputation', async (c) => {
    const hit = cached('reputation');
    if (hit) return c.json(hit as any);
    try {
      const client = mainnetClient(c.env as any);
      const clients = (await client.readContract({
        address: ERC8004_REPUTATION_REGISTRY,
        abi: REPUTATION_ABI,
        functionName: 'getClients',
        args: [BigInt(ERC8004_AGENT_ID)]
      })) as string[];
      let summary: Record<string, unknown> | null = null;
      if (clients.length > 0) {
        // getSummary reverts on an empty client list (anti-Sybil
        // design in the registry) — only call it with real clients.
        const [count, value, decimals] = (await client.readContract({
          address: ERC8004_REPUTATION_REGISTRY,
          abi: REPUTATION_ABI,
          functionName: 'getSummary',
          args: [BigInt(ERC8004_AGENT_ID), clients as `0x${string}`[], '', '']
        })) as [bigint, bigint, number];
        summary = {
          feedbackCount: Number(count),
          summaryValue: value.toString(),
          summaryValueDecimals: decimals
        };
      }
      const body = {
        agentId: ERC8004_AGENT_ID,
        agentRegistry: ERC8004_AGENT_REGISTRY_CAIP,
        reputationRegistry: ERC8004_REPUTATION_REGISTRY,
        chainId: 8453,
        clients,
        feedbackCount: summary ? (summary.feedbackCount as number) : 0,
        summary,
        note:
          clients.length === 0
            ? 'No feedback yet. Buyers of settled deals can submit ERC-8004 feedback anchored to the validation receipt: GET /erc8004/feedback/{dealId}/calldata returns unsigned giveFeedback calldata for the buyer wallet. Paylane never seeds its own reputation.'
            : 'Summary across all clients with empty tag filters, read live from the reputation registry.'
      };
      store('reputation', body);
      return c.json(body);
    } catch (e: any) {
      console.error('erc8004 reputation read failed:', e?.message ?? String(e));
      return c.json({ error: 'ERC8004_RPC_UNAVAILABLE' }, 502);
    }
  });

  app.get('/erc8004/agent', async (c) => {
    const origin = new URL(c.req.url).origin;
    const hit = cached('agent:' + origin);
    if (hit) return c.json(hit as any);
    try {
      const client = mainnetClient(c.env as any);
      const [owner, tokenUri] = await Promise.all([
        client.readContract({
          address: ERC8004_IDENTITY_REGISTRY,
          abi: IDENTITY_ABI,
          functionName: 'ownerOf',
          args: [BigInt(ERC8004_AGENT_ID)]
        }) as Promise<string>,
        client.readContract({
          address: ERC8004_IDENTITY_REGISTRY,
          abi: IDENTITY_ABI,
          functionName: 'tokenURI',
          args: [BigInt(ERC8004_AGENT_ID)]
        }) as Promise<string>
      ]);
      const onChain = decodeRegistration(tokenUri);
      const wellKnownUrl = `${origin}/.well-known/agent-registration.json`;
      const drift: string[] = [];
      if (!onChain) {
        drift.push(`tokenURI is not an inline data URI (${tokenUri.slice(0, 80)}…); compare manually against ${wellKnownUrl}`);
      } else {
        const reg = onChain.registrations?.[0];
        if (reg?.agentId !== ERC8004_AGENT_ID) {
          drift.push(
            `registrations[0].agentId on-chain is ${JSON.stringify(reg?.agentId ?? null)}, expected ${ERC8004_AGENT_ID} (known bug; fix batched into the next owner-signed setAgentURI)`
          );
        }
        if (reg?.agentRegistry !== ERC8004_AGENT_REGISTRY_CAIP) {
          drift.push(`registrations[0].agentRegistry on-chain is ${JSON.stringify(reg?.agentRegistry ?? null)}`);
        }
        const services = Object.fromEntries((onChain.services ?? []).map((s: any) => [s.name, s.endpoint]));
        if (services.MCP && !String(services.MCP).endsWith('/mcp')) {
          drift.push(
            `MCP service endpoint on-chain is ${services.MCP} (a repo URL, not a callable server); the callable remote MCP endpoint is ${origin}/mcp — fix batched into the next setAgentURI`
          );
        }
        if (onChain.active === undefined) {
          drift.push('active field absent on-chain (spec expects active:true)');
        }
      }
      const body = {
        agentId: ERC8004_AGENT_ID,
        agentRegistry: ERC8004_AGENT_REGISTRY_CAIP,
        identityRegistry: ERC8004_IDENTITY_REGISTRY,
        reputationRegistry: ERC8004_REPUTATION_REGISTRY,
        chainId: 8453,
        owner,
        tokenUriKind: tokenUri.startsWith('data:') ? 'data-uri' : 'uri',
        onChainRegistration: onChain,
        wellKnown: wellKnownUrl,
        drift,
        inSync: drift.length === 0,
        note: 'Drift fixes require one owner-signed setAgentURI transaction (batched with the pay-lane.com move). This endpoint only reads.'
      };
      store('agent:' + origin, body);
      return c.json(body);
    } catch (e: any) {
      console.error('erc8004 agent read failed:', e?.message ?? String(e));
      return c.json({ error: 'ERC8004_RPC_UNAVAILABLE' }, 502);
    }
  });

  app.get('/erc8004/feedback/:dealId', async (c) => {
    const deal = await loadDeal(c.env, c.req.param('dealId'));
    if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
    if (!dealHasReceipt(deal)) {
      return c.json(
        { error: 'FEEDBACK_NOT_AVAILABLE', detail: `Deal status is ${deal.status}; feedback files anchor to schema-validated settlements only.` },
        409
      );
    }
    const params = parseFeedbackParams(new URL(c.req.url).searchParams);
    if ('error' in params) return c.json({ error: 'INVALID_FEEDBACK_PARAMS', detail: params.error }, 400);
    const origin = new URL(c.req.url).origin;
    const cfg = vaultForEnv(c.env as any);
    const file = buildFeedbackFile(deal, { chainId: cfg.chainId, vault: cfg.vault, origin }, params);
    // Serve canonical bytes: feedbackHash in giveFeedback anchors
    // exactly this response body.
    return c.body(canonicalJson(file), 200, { 'Content-Type': 'application/json' });
  });

  app.get('/erc8004/feedback/:dealId/calldata', async (c) => {
    const deal = await loadDeal(c.env, c.req.param('dealId'));
    if (!deal) return c.json({ error: 'UNKNOWN_DEAL' }, 404);
    if (!dealHasReceipt(deal)) {
      return c.json(
        { error: 'FEEDBACK_NOT_AVAILABLE', detail: `Deal status is ${deal.status}; feedback anchors to schema-validated settlements only.` },
        409
      );
    }
    const params = parseFeedbackParams(new URL(c.req.url).searchParams);
    if ('error' in params) return c.json({ error: 'INVALID_FEEDBACK_PARAMS', detail: params.error }, 400);
    const origin = new URL(c.req.url).origin;
    const cfg = vaultForEnv(c.env as any);
    return c.json(buildGiveFeedbackCalldata(deal, { chainId: cfg.chainId, vault: cfg.vault, origin }, params));
  });

  return app;
}
