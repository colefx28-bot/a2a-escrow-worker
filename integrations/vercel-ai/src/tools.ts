// Vercel AI SDK tools for Paylane escrow deals.
//
//   import { paylaneTools, privateKeySignerFromEnv } from 'paylane-vercel-ai';
//   const tools = paylaneTools({ signer: privateKeySignerFromEnv() });
//   // pass `tools` to generateText / streamText / an Agent as usual
//
// Without a signer the tools are read/create-only: settle and release then
// need a pre-signed signature supplied by the host application.
//
// Every tool returns a JSON-serializable object. Worker rejections come
// back as { ok: false, status, error: "<CODE>", ... } instead of throwing,
// so the agent can react (DELIVERABLE_SCHEMA_MISMATCH -> fix payload;
// DEAL_NOT_EXPIRED -> wait). Success payloads are the worker's response
// plus ok: true.

import { tool } from 'ai';
import { z } from 'zod';
import {
  ADDRESS_RE,
  BYTES32_RE,
  PaylaneClient,
  PaylaneError,
  usdcToAtomic,
  type DealIntent,
  type Hex,
} from './client.js';
import type { PaylaneSigner } from './signer.js';

const address = z
  .string()
  .regex(ADDRESS_RE, 'must be a 0x-prefixed 20-byte EVM address');
const amountUsdc = z
  .string()
  .refine(
    (v) => {
      try {
        usdcToAtomic(v);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'must be a positive USDC decimal string with at most 6 decimal places, e.g. "2.50"' },
  )
  .describe('Amount in USDC as a decimal string, e.g. "2.50". Cap: 100 USDC/deal, 500/day.');

const intentSchema = z.object({
  buyer: address,
  provider: address,
  amount: z.string().regex(/^\d+$/),
  nonce: z.string().regex(BYTES32_RE),
  expiry: z.string().regex(/^\d+$/),
  mode: z.union([z.literal(0), z.literal(1)]),
  deliveryWindow: z.string().regex(/^\d+$/),
  referrer: address.optional(),
});

function ok(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    return { ok: true, ...(payload as Record<string, unknown>) };
  }
  return { ok: true, result: payload };
}

function err(e: unknown): Record<string, unknown> {
  if (e instanceof PaylaneError) {
    const body: Record<string, unknown> =
      e.body && typeof e.body === 'object'
        ? { ...(e.body as Record<string, unknown>) }
        : { detail: e.body };
    delete body.error;
    return { ok: false, status: e.status, error: e.code ?? 'PAYLANE_ERROR', ...body };
  }
  return {
    ok: false,
    error: e instanceof Error ? e.name : 'Error',
    detail: e instanceof Error ? e.message : String(e),
  };
}

export interface PaylaneToolsOptions {
  client?: PaylaneClient;
  signer?: PaylaneSigner;
}

export function paylaneTools(opts: PaylaneToolsOptions = {}) {
  const client = opts.client ?? new PaylaneClient();
  const signer = opts.signer;

  return {
    paylane_health: tool({
      description:
        'Check Paylane worker health: chain, vault, readiness, caps.',
      inputSchema: z.object({}),
      execute: async () => {
        try {
          return ok(await client.health());
        } catch (e) {
          return err(e);
        }
      },
    }),

    paylane_discover: tool({
      description:
        'Fetch Paylane discovery docs (agent.json, A2A agent card, ERC-8004 ' +
        'registration): fees, caps, contract addresses, signing spec.',
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const [agent, agentCard, registration] = await Promise.all([
            client.discover(),
            client.agentCard(),
            client.agentRegistration(),
          ]);
          return ok({ agent, agentCard, registration });
        } catch (e) {
          return err(e);
        }
      },
    }),

    paylane_quote_fees: tool({
      description:
        'Quote the exact Paylane fee for an amount. Instant 1.5% flat; held ' +
        '2% under 100 USDC, 1.5% at/above. Fees charged only at ' +
        'settlement/release; refunds are free.',
      inputSchema: z.object({
        amountUsdc,
        held: z
          .boolean()
          .default(false)
          .describe('Quote the held schedule instead of instant'),
      }),
      execute: async ({ amountUsdc: amount, held }) => {
        try {
          return ok(
            await client.quoteFees({
              amountRaw: usdcToAtomic(amount),
              held,
              buyer: signer?.address,
            }),
          );
        } catch (e) {
          return err(e);
        }
      },
    }),

    paylane_create_deal: tool({
      description:
        'Create a USDC escrow deal on Base: payer (buyer), payee (provider), ' +
        'amount, and the JSON Schema the deliverable must match. Returns ' +
        'dealId, mode, fee quote, expiry. Caps: 100 USDC/deal, 500 USDC/day. ' +
        'Does not move funds.',
      inputSchema: z.object({
        payee: address.describe('Provider/seller EVM address paid on settlement'),
        amountUsdc,
        expectedSchema: z
          .record(z.string(), z.unknown())
          .describe(
            'JSON Schema the deliverable must validate against before funds ' +
              'move, e.g. {"type":"object","properties":{"done":{"type":"boolean"}},"required":["done"]}',
          ),
        payer: address
          .optional()
          .describe("Buyer EVM address. Omit to use the configured signer's address."),
        mode: z
          .enum(['instant', 'held'])
          .optional()
          .describe(
            '"instant" (atomic settle, under 25 USDC only) or "held" (escrowed ' +
              'on-chain until release/refund; any amount). Omit for amount default.',
          ),
        expirySeconds: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Seconds until the deal expires unfunded (funding deadline)'),
        taskType: z.string().optional().describe('Free-form task label'),
        referrer: address
          .optional()
          .describe('Optional referrer address (earns 20% of the fee)'),
      }),
      execute: async (args) => {
        try {
          const payer = args.payer ?? signer?.address;
          if (!payer) {
            return {
              ok: false,
              error: 'PAYER_REQUIRED',
              detail: 'pass payer, or configure a signer so its address is the buyer',
            };
          }
          return ok(
            await client.createDeal({
              payer,
              payee: args.payee,
              amountUsdc: args.amountUsdc,
              expectedSchema: args.expectedSchema,
              mode: args.mode,
              expirySeconds: args.expirySeconds,
              taskType: args.taskType,
              referrer: args.referrer,
            }),
          );
        } catch (e) {
          return err(e);
        }
      },
    }),

    paylane_get_deal: tool({
      description:
        "Get a deal's status (created/funded/released/refunded/...), amount, " +
        'mode, parties, and on-chain ids.',
      inputSchema: z.object({
        dealId: z.string().describe('Deal id from paylane_create_deal (0x bytes32)'),
      }),
      execute: async ({ dealId }) => {
        try {
          return ok({ deal: await client.getDeal(dealId) });
        } catch (e) {
          return err(e);
        }
      },
    }),

    paylane_settle_deal: tool({
      description:
        'Settle a deal with the buyer-signed DealIntent. Instant deals validate ' +
        'the deliverable against the schema, then pay the provider minus fee. ' +
        'Held deals fund the escrow vault (FUNDED_PENDING_RELEASE). Signing ' +
        'happens locally via the configured signer; the buyer needs no ETH.',
      inputSchema: z.object({
        dealId: z.string().describe('Deal id to settle/fund'),
        deliverablePayload: z
          .unknown()
          .optional()
          .describe(
            "The provider's deliverable. Instant: validated against the schema " +
              'before funds move. Held: funding only, checked at release.',
          ),
        deliveryWindowSeconds: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Held deals: signed delivery window from funding (0 = 1h floor, max 30 days)'),
        signature: z
          .string()
          .optional()
          .describe(
            'Pre-signed DealIntent signature from the host app. Omit when a ' +
              'signer is configured (the normal path).',
          ),
        intent: intentSchema
          .optional()
          .describe('The exact intent that was pre-signed. Required with signature.'),
      }),
      execute: async (args) => {
        try {
          let { signature, intent } = args;
          if (!signature) {
            if (!signer) {
              return {
                ok: false,
                error: 'SIGNER_REQUIRED',
                detail:
                  'configure a signer (privateKeySignerFromEnv / callbackSigner) ' +
                  'or pass a pre-signed signature+intent',
              };
            }
            const deal = await client.getDeal(args.dealId);
            const built = client.buildDealIntent(deal, {
              deliveryWindowSeconds: args.deliveryWindowSeconds,
            });
            if (built.buyer.toLowerCase() !== signer.address.toLowerCase()) {
              return {
                ok: false,
                error: 'SIGNER_NOT_BUYER',
                detail: `signer ${signer.address} is not the deal buyer ${built.buyer}`,
              };
            }
            intent = built;
            signature = await signer.signDealIntent(
              built,
              client.chainId,
              client.vaultAddress,
            );
          } else if (!intent) {
            return {
              ok: false,
              error: 'INTENT_REQUIRED',
              detail: 'a pre-signed signature must come with the exact intent signed',
            };
          }
          return ok(
            await client.settle(
              args.dealId,
              intent as DealIntent,
              signature,
              args.deliverablePayload,
            ),
          );
        } catch (e) {
          return err(e);
        }
      },
    }),

    paylane_release_deal: tool({
      description:
        'Release a funded held deal to the provider after the deliverable ' +
        "validates against the schema. Requires the buyer's signed " +
        'ReleaseApproval (configured signer).',
      inputSchema: z.object({
        dealId: z.string().describe('Funded held deal id to release'),
        deliverablePayload: z
          .unknown()
          .describe("Deliverable to validate against the deal's expectedSchema"),
        releaseSignature: z
          .string()
          .optional()
          .describe(
            'Pre-signed buyer ReleaseApproval from the host app. Omit when a ' +
              'signer is configured (the normal path).',
          ),
      }),
      execute: async (args) => {
        try {
          let { releaseSignature } = args;
          if (!releaseSignature) {
            if (!signer) {
              return {
                ok: false,
                error: 'SIGNER_REQUIRED',
                detail: 'configure a signer or pass a pre-signed releaseSignature',
              };
            }
            const deal = await client.getDeal(args.dealId);
            if (!deal.onChainDealId || !BYTES32_RE.test(deal.onChainDealId)) {
              return {
                ok: false,
                error: 'ONCHAIN_DEAL_ID_UNKNOWN',
                detail: 'deal is not funded yet (no onChainDealId); settle it first',
              };
            }
            if (String(deal.payer).toLowerCase() !== signer.address.toLowerCase()) {
              return {
                ok: false,
                error: 'SIGNER_NOT_BUYER',
                detail: 'only the buyer can authorize a release',
              };
            }
            releaseSignature = await signer.signReleaseApproval(
              deal.onChainDealId as Hex,
              client.chainId,
              client.vaultAddress,
            );
          }
          return ok(
            await client.release(args.dealId, args.deliverablePayload, releaseSignature),
          );
        } catch (e) {
          return err(e);
        }
      },
    }),

    paylane_refund_deal: tool({
      description:
        'Refund a held deal after expiry. Permissionless, zero fee, full ' +
        'principal back to the buyer.',
      inputSchema: z.object({
        dealId: z.string().describe('Held deal id to refund'),
      }),
      execute: async ({ dealId }) => {
        try {
          return ok(await client.refund(dealId));
        } catch (e) {
          return err(e);
        }
      },
    }),
  };
}

export type PaylaneTools = ReturnType<typeof paylaneTools>;
