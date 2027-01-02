import { parseAbi, Address } from 'viem';
import { RelayerRequest } from './types';
import { deriveDealId, dealRecordTtlSeconds } from './utils/dealIntent';
import { envForDeal, publicClientForEnv, storedVaultAddress, type RpcEnv } from './utils/rpc';
import { recordRevenue, recordZeroFeeRefund } from './utils/revenue';

interface Env extends RpcEnv {
  DEALS_KV: KVNamespace;
  RELAYER_QUEUE: DurableObjectNamespace;
  VAULT_ADDRESS: Address;
}

const VAULT_ABI = parseAbi([
  'function deals(bytes32 dealId) external view returns (address payer, address payee, uint256 amount, uint64 expiry, uint8 status)',
  'function refundOpensAt(bytes32 dealId) external view returns (uint64)'
]);

export async function handleCronSweep(env: Env): Promise<void> {
  // Read client built per-run from env: Sepolia by default, mainnet only
  // via a non-Sepolia VAULT_ADDRESS or an explicit BASE_RPC_URL
  // (see utils/rpc.ts). The old code hardcoded Base mainnet here.
  const defaultClient = publicClientForEnv(env);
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

      // Parse inside a guard: one corrupt KV value must not abort the
      // whole sweep (and every future sweep) — deadletter it and move
      // on (audit fix 2026-12-25).
      let deal: any;
      try {
        deal = JSON.parse(rawData);
      } catch {
        await env.DEALS_KV.put(
          `deadletter:${key.name}`,
          JSON.stringify({ dealId: key.name, error: 'KV_VALUE_UNPARSEABLE_SWEEP_SKIPPED', loggedBy: 'CRON_RECONCILIATION' }),
          { expirationTtl: 30 * 86400 }
        );
        continue;
      }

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
              JSON.stringify({ dealId: deal.dealId, error: 'ONCHAIN_DEAL_ID_UNKNOWN_REFUND_SKIPPED', loggedBy: 'CRON_RECONCILIATION' }),
              { expirationTtl: 30 * 86400 }
            );
            continue;
          }
          try {
            // Read and refund on the vault THIS deal funded on. Using the
            // configured default stranded every open deal when it changed.
            const dealVault = storedVaultAddress(deal, env) as Address;
            const dealEnv = envForDeal(env, deal);
            const publicClient = dealEnv === env ? defaultClient : publicClientForEnv(dealEnv);
            const onChainDeal = (await publicClient.readContract({
              address: dealVault,
              abi: VAULT_ABI,
              functionName: 'deals',
              args: [onChainDealId as `0x${string}`]
            } as any)) as readonly [Address, Address, bigint, bigint, number];

            // deals() status enum: 0 NONE, 1 HELD, 2 SETTLED,
            // 3 REFUNDED (v2 adds 4 DISPUTED). A refund is only possible
            // while the vault actually holds the deal (HELD). This check
            // previously tested === 0 (NONE), so the sweep submitted
            // refunds only for deals the vault had never seen (guaranteed
            // NOT_HELD reverts) and never for genuinely held ones — the
            // cron refund backstop never fired. Fixed 2026-12-23.
            // NOTE: VAULT_ABI above is v1-shaped (5 return fields); the
            // v2 getter returns additional trailing fields, so extend it
            // before pointing VAULT_ADDRESS at a v2 vault.
            if (onChainDeal[4] === 2 || onChainDeal[4] === 3) {
              // Chain already settled/refunded (direct vault call, or a
              // release whose KV write was lost): heal the record so it
              // stops counting as funded in-flight volume and stops
              // being swept forever (security review 2026-12-27).
              deal.status = onChainDeal[4] === 2 ? 'released' : 'refunded';
              deal.healedFromChainAt = now;
              // A release submitted here that nobody retried: it did pay,
              // so book its fee (idempotent per deal) before the attempt
              // is dropped.
              if (deal.releaseAttempt) {
                if (onChainDeal[4] === 2) {
                  deal.deliverableHash = deal.releaseAttempt.deliverableHash;
                  await recordRevenue(env, {
                    dealId: deal.dealId,
                    amountRaw: String(deal.amountRaw),
                    mode: 'held',
                    taskType: deal.taskType,
                    payer: deal.payer,
                    payee: deal.payee,
                    referrer: deal.referrer ?? null,
                    txHash: deal.releaseAttempt.txHash
                  });
                }
                delete deal.releaseAttempt;
              }
              await env.DEALS_KV.put(key.name, JSON.stringify(deal), {
                expirationTtl: dealRecordTtlSeconds(deal)
              });
            } else if (onChainDeal[4] === 1) {
              // Gate on the ON-CHAIN refundOpensAt, not just the
              // worker-side expiry (audit fix 2026-12-25): since the
              // signed deliveryWindow landed, refundOpensAt =
              // fundedAt + max(deliveryWindow, MIN_DELIVERY_WINDOW)
              // (1h floor) and can be far later than
              // createdAt + expirySeconds for a long-window deal.
              // Without this read the sweep resubmitted a reverting
              // refund every run (every ~2 minutes) for the whole
              // window. Skip quietly until the window opens.
              const opensAt = (await publicClient.readContract({
                address: dealVault,
                abi: VAULT_ABI,
                functionName: 'refundOpensAt',
                args: [onChainDealId as `0x${string}`]
              } as any)) as bigint;
              if (BigInt(now) <= opensAt) {
                continue;
              }

              const payload: RelayerRequest = {
                fn: 'refund',
                params: { dealId: onChainDealId as `0x${string}`, vault: dealVault }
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
                await env.DEALS_KV.put(key.name, JSON.stringify(deal), { expirationTtl: dealRecordTtlSeconds(deal) });
                // Normal refund: full principal back, zero fee — recorded
                // (mode 'refund', feeRaw '0') so it is auditable. Record
                // the UNRELEASED remainder (partial milestone releases
                // refund only what is still held), matching the manual
                // refund endpoint — 2026-12-23.
                let releasedSoFar = 0n;
                if (Array.isArray(deal.milestones) && Array.isArray(deal.releasedMilestones)) {
                  for (const i of deal.releasedMilestones) releasedSoFar += BigInt(deal.milestones[i] ?? '0');
                }
                // Revenue recording gets its own guard (audit fix
                // 2026-12-25): the refund already succeeded and KV is
                // already marked 'refunded' above — a malformed
                // amountRaw throwing here must not deadletter a
                // completed refund.
                try {
                  await recordZeroFeeRefund(env, {
                    dealId: deal.dealId,
                    amountRaw: (BigInt(deal.amountRaw) - releasedSoFar).toString(),
                    taskType: deal.taskType,
                    payer: deal.payer,
                    payee: deal.payee,
                    referrer: deal.referrer ?? null,
                    txHash: result.txHash
                  });
                } catch (revErr: any) {
                  console.error(`cron: refund ${deal.dealId} succeeded but revenue record failed: ${revErr?.message}`);
                }
              } else if (
                result.error?.includes('NOT_EXPIRED') ||
                result.error?.includes('TX_REVERTED_ON_CHAIN')
              ) {
                // Delivery window (2026-12-24, it44 fix 2; formula
                // corrected 2026-12-25): on the current vaults the
                // refund opens at refundOpensAt = fundedAt +
                // max(intent.deliveryWindow, MIN_DELIVERY_WINDOW) —
                // the signed window counted from FUNDING; intent expiry
                // no longer extends it. The sweep now reads
                // refundOpensAt before submitting (above), so reaching
                // this branch means a race (window opened between the
                // read and the broadcast) or a revert the relayer
                // collapsed into TX_REVERTED_ON_CHAIN. For a deal the
                // chain still reports HELD (checked above) that is
                // temporary: leave the deal 'funded' so the next sweep
                // retries instead of deadlettering a refund that will
                // succeed. Once the deal settles or refunds, it leaves
                // this branch.
              } else if (!result.error?.includes('INVALID_DEAL_STATUS')) {
                await env.DEALS_KV.put(
                  `deadletter:${deal.dealId}`,
                  JSON.stringify({ dealId: deal.dealId, error: result.error, loggedBy: 'CRON_RECONCILIATION' }),
                  { expirationTtl: 30 * 86400 }
                );
              }
            }
          } catch (err: any) {
            // Deadletters in KV are invisible unless someone lists them;
            // mirror to Workers Logs so log-based alerts can fire.
            console.error(`cron: sweep deadletter ${deal.dealId}: ${err.message}`);
            await env.DEALS_KV.put(
              `deadletter:${deal.dealId}`,
              JSON.stringify({ dealId: deal.dealId, error: err.message, loggedBy: 'CRON_RECONCILIATION' }),
              { expirationTtl: 30 * 86400 }
            );
          }
        }
      }
    }
  } while (cursor);
}
