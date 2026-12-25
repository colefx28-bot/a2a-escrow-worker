import { parseAbi, Address } from 'viem';
import { RelayerRequest } from './types';
import { deriveDealId } from './utils/dealIntent';
import { publicClientForEnv, type RpcEnv } from './utils/rpc';
import { recordZeroFeeRefund } from './utils/revenue';

interface Env extends RpcEnv {
  DEALS_KV: KVNamespace;
  RELAYER_QUEUE: DurableObjectNamespace;
  VAULT_ADDRESS: Address;
}

const VAULT_ABI = parseAbi([
  'function deals(bytes32 dealId) external view returns (address payer, address payee, uint256 amount, uint64 expiry, uint8 status)'
]);

export async function handleCronSweep(env: Env): Promise<void> {
  // Read client built per-run from env: Sepolia by default, mainnet only
  // via a non-Sepolia VAULT_ADDRESS or an explicit BASE_RPC_URL
  // (see utils/rpc.ts). The old code hardcoded Base mainnet here.
  const publicClient = publicClientForEnv(env);
  let cursor: string | undefined = undefined;
  const now = Math.floor(Date.now() / 1000);
  const relayerId = env.RELAYER_QUEUE.idFromName('primary');
  const relayer = env.RELAYER_QUEUE.get(relayerId);

  do {
    const listResult: Awaited<ReturnType<KVNamespace['list']>> = await env.DEALS_KV.list({ prefix: 'deal:0x', cursor, limit: 1000 });
    cursor = listResult.list_complete ? undefined : listResult.cursor;

    for (const key of listResult.keys) {
      const rawData = await env.DEALS_KV.get(key.name);
      if (!rawData) continue;

      const deal = JSON.parse(rawData);

      if (deal.mode === 'held' && deal.status === 'funded') {
        const expiresAt = deal.createdAt + deal.expirySeconds;

        if (now > expiresAt) {
          // refund() takes the DERIVED on-chain dealId, not the random KV
          // id. Deals funded before the worker recorded their signed
          // DealIntent have no derivable id — deadletter, don't send a
          // call that is guaranteed to revert NOT_HELD.
          const onChainDealId: string | undefined =
            deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
          if (!onChainDealId) {
            await env.DEALS_KV.put(
              `deadletter:${deal.dealId}`,
              JSON.stringify({ dealId: deal.dealId, error: 'ONCHAIN_DEAL_ID_UNKNOWN_REFUND_SKIPPED', loggedBy: 'CRON_RECONCILIATION' })
            );
            continue;
          }
          try {
            const onChainDeal = (await publicClient.readContract({
              address: env.VAULT_ADDRESS,
              abi: VAULT_ABI,
              functionName: 'deals',
              args: [onChainDealId as `0x${string}`]
            } as any)) as readonly [Address, Address, bigint, bigint, number];

            // deals() status enum (both vaults): 0 NONE, 1 HELD, 2 SETTLED,
            // 3 REFUNDED (v2 adds 4 DISPUTED). A refund is only possible
            // while the vault actually holds the deal (HELD). This check
            // previously tested === 0 (NONE), so the sweep submitted
            // refunds only for deals the vault had never seen (guaranteed
            // NOT_HELD reverts) and never for genuinely held ones — the
            // cron refund backstop never fired. Fixed 2026-12-23.
            if (onChainDeal[4] === 1) {
              const payload: RelayerRequest = {
                fn: 'refund',
                params: { dealId: onChainDealId as `0x${string}` }
              };

              const res = await relayer.fetch('https://relayer.internal/submit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
              });

              const result = (await res.json()) as { ok: boolean; txHash?: string; error?: string };
              if (result.ok) {
                deal.status = 'refunded';
                deal.refundTxHash = result.txHash;
                await env.DEALS_KV.put(key.name, JSON.stringify(deal));
                // Normal refund: full principal back, zero fee — recorded
                // (mode 'refund', feeRaw '0') so it is auditable. Record
                // the UNRELEASED remainder (partial milestone releases
                // refund only what is still held), matching the manual
                // refund endpoint — 2026-12-23.
                let releasedSoFar = 0n;
                if (Array.isArray(deal.milestones) && Array.isArray(deal.releasedMilestones)) {
                  for (const i of deal.releasedMilestones) releasedSoFar += BigInt(deal.milestones[i] ?? '0');
                }
                await recordZeroFeeRefund(env, {
                  dealId: deal.dealId,
                  amountRaw: (BigInt(deal.amountRaw) - releasedSoFar).toString(),
                  taskType: deal.taskType,
                  payer: deal.payer,
                  payee: deal.payee,
                  referrer: deal.referrer ?? null,
                  txHash: result.txHash
                });
              } else if (
                result.error?.includes('NOT_EXPIRED') ||
                result.error?.includes('TX_REVERTED_ON_CHAIN')
              ) {
                // Delivery window (2026-12-24, it44 fix 2): on the
                // updated vault the refund opens at refundOpensAt =
                // max(intent.expiry, fundedAt + MIN_DELIVERY_WINDOW),
                // which can be up to an hour AFTER the deal expiry this
                // sweep keys on. The relayer collapses revert reasons
                // (see DealExpiryDO), so a too-early refund surfaces as
                // TX_REVERTED_ON_CHAIN — and for a deal the chain still
                // reports HELD (checked above), that is the only
                // expected revert. It is temporary: leave the deal
                // 'funded' so the next sweep retries instead of
                // deadlettering a refund that will succeed. Once the
                // deal settles or refunds, it leaves this branch.
              } else if (!result.error?.includes('INVALID_DEAL_STATUS')) {
                await env.DEALS_KV.put(
                  `deadletter:${deal.dealId}`,
                  JSON.stringify({ dealId: deal.dealId, error: result.error, loggedBy: 'CRON_RECONCILIATION' })
                );
              }
            }
          } catch (err: any) {
            await env.DEALS_KV.put(
              `deadletter:${deal.dealId}`,
              JSON.stringify({ dealId: deal.dealId, error: err.message, loggedBy: 'CRON_RECONCILIATION' })
            );
          }
        }
      }
    }
  } while (cursor);
}
