import { Address, parseAbi } from 'viem';
import { envForDeal, publicClientForEnv, storedVaultAddress, type RpcEnv } from './utils/rpc';
import { deriveDealId, dealRecordTtlSeconds } from './utils/dealIntent';
import { recordRevenue } from './utils/revenue';
import { pendingList, pendingRemove } from './utils/pending';

// Same minimal deals() fragment as src/cron.ts. NOTE: this ABI is
// v1-shaped. The status sits at index 4 in both vaults' Deal structs,
// but the v2 getter returns additional trailing fields, so this
// fragment must be extended before VAULT_ADDRESS is pointed at a v2
// vault (a decode failure here fails closed — see below).
const VAULT_DEALS_ABI = parseAbi([
  'function deals(bytes32 dealId) external view returns (address payer, address payee, uint256 amount, uint64 expiry, uint8 status)'
]);

interface Env extends RpcEnv {
  DEALS_KV: KVNamespace;
  DEAL_EXPIRY: DurableObjectNamespace;
  IDEMPOTENCY_DO?: DurableObjectNamespace;
  VAULT_ADDRESS?: Address;
}

/** After reconcile PROVES a pending settle reverted or was dropped,
 *  clear its settle lock and volume reservation so the deal can be
 *  settled again. Without this the lock stayed COMPLETED for 24h
 *  behind a KV status reset to 'created' — every retry 409'd
 *  (security review 2026-12-27). Best-effort: failures self-clear
 *  via the DO TTLs. */
async function clearSettleLockAndVolume(env: Env, dealId: string): Promise<void> {
  if (!env.IDEMPOTENCY_DO) return;
  try {
    const lockStub = env.IDEMPOTENCY_DO.get(env.IDEMPOTENCY_DO.idFromName(`settle:${dealId}`));
    await lockStub.fetch('https://idempotency.internal/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: dealId })
    });
    const deskStub = env.IDEMPOTENCY_DO.get(env.IDEMPOTENCY_DO.idFromName(`desk-deliver:${dealId}`));
    await deskStub.fetch('https://idempotency.internal/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: dealId })
    });
    const volStub = env.IDEMPOTENCY_DO.get(env.IDEMPOTENCY_DO.idFromName('daily-volume:v1'));
    await volStub.fetch('https://idempotency.internal/volume-release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: dealId })
    });
  } catch {
    /* TTLs are the backstop */
  }
}

/** Reopen provider delivery after a release that never landed. */
async function clearDeskDeliverLock(env: Env, dealId: string): Promise<void> {
  if (!env.IDEMPOTENCY_DO) return;
  try {
    const stub = env.IDEMPOTENCY_DO.get(env.IDEMPOTENCY_DO.idFromName(`desk-deliver:${dealId}`));
    await stub.fetch('https://idempotency.internal/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: dealId })
    });
  } catch {
    /* TTL is the backstop */
  }
}

const PENDING_DROP_THRESHOLD_SECONDS = 600;
const RETRY_EXPIRY_EXTENSION_SECONDS = 600;

async function rescheduleExpiry(env: Env, dealId: string, newExpiresAt: number): Promise<void> {
  const expiryDoId = env.DEAL_EXPIRY.idFromName(dealId);
  const expiryDo = env.DEAL_EXPIRY.get(expiryDoId);
  await expiryDo.fetch('https://expiry.internal/schedule', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dealId, expiresAt: newExpiresAt })
  });
}

// KV can serve a pre-pending copy for about a minute after the write, so
// an entry is dropped from the index only once it is older than this.
const INDEX_GRACE_MS = 300_000;

/** Resolve deals whose transaction outcome is unknown. Reads the pending
 *  index; `fullScan` (hourly) lists every deal instead, which also picks
 *  up anything the index missed. */
export async function reconcilePendingConfirmations(env: Env, opts: { fullScan?: boolean } = {}): Promise<void> {
  const indexed = opts.fullScan ? null : await pendingList(env);
  if (indexed && indexed.length === 0) return;
  // Read client built per-run from env: Sepolia by default, mainnet only
  // via a non-Sepolia VAULT_ADDRESS or an explicit BASE_RPC_URL
  // (see utils/rpc.ts). The old code hardcoded Base mainnet here.
  const defaultClient = publicClientForEnv(env);
  let cursor: string | undefined;

  do {
    const listResult: { keys: Array<{ name: string; at?: number }>; list_complete: boolean; cursor?: string } = indexed
      ? { keys: indexed.map((p) => ({ name: `deal:${p.dealId}`, at: p.at })), list_complete: true }
      : ((await env.DEALS_KV.list({ prefix: 'deal:0x', cursor, limit: 1000 })) as any);
    cursor = listResult.list_complete ? undefined : listResult.cursor;

    for (const key of listResult.keys) {
      const raw = await env.DEALS_KV.get(key.name);
      const settledDown = key.at !== undefined && Date.now() - key.at > INDEX_GRACE_MS;
      if (!raw) {
        if (settledDown) await pendingRemove(env, key.name.slice('deal:'.length));
        continue;
      }

      let deal: any;
      try {
        deal = JSON.parse(raw);
      } catch {
        continue; // one corrupt record must not kill every reconcile run
      }
      // Ask the vault THIS deal is on. Asking the configured default after
      // it changed read "never seen" and reset a deal that was still held.
      const dealVault = storedVaultAddress(deal, env) as Address | undefined;
      const dealEnv = envForDeal(env, deal);
      const publicClient = dealEnv === env ? defaultClient : publicClientForEnv(dealEnv);
      if (deal.paymentAttempt && ['funded', 'desk_authorized'].includes(deal.status)) {
        // Desk payment attempt with no recorded outcome: only the vault decides.
        if (Math.floor(Date.now() / 1000) - deal.paymentAttempt.at <= PENDING_DROP_THRESHOLD_SECONDS || !dealVault) continue;
        let st: number;
        try {
          const d = (await publicClient.readContract({ address: dealVault, abi: VAULT_DEALS_ABI, functionName: 'deals', args: [deal.onChainDealId] })) as readonly unknown[];
          st = Number(d[4]);
        } catch { continue; }
        if (st !== 2 && st !== 3) continue; // not settled: the seller may redeliver the same work
        try { // one failed write must not stop the run; the next run tries again
        deal.status = st === 2 ? 'released' : 'refunded';
        deal.healedFromChainAt = Math.floor(Date.now() / 1000);
        delete deal.paymentAttempt;
        if (st === 2) await recordRevenue(env, { dealId: deal.dealId, amountRaw: String(deal.amountRaw), mode: deal.mode === 'held' ? 'held' : 'instant', taskType: deal.taskType, payer: deal.payer, payee: deal.payee, referrer: deal.referrer ?? null, txHash: deal.releaseTxHash } as any);
        await env.DEALS_KV.put(key.name, JSON.stringify(deal), { expirationTtl: dealRecordTtlSeconds(deal) });
        } catch (e: any) { console.error('desk attempt heal failed:', deal.dealId, e?.message ?? String(e)); }
        continue;
      }
      if (deal.status !== 'submitted_pending_confirmation') {
        if (settledDown) await pendingRemove(env, key.name.slice('deal:'.length));
        continue;
      }

      const txHash = deal.settlementTxHash ?? deal.fundTxHash;
      // No hash but a derived id: the worker died between recording the
      // attempt and recording its result (E4). The vault decides.
      if (!txHash && !deal.onChainDealId) continue;

      const now = Math.floor(Date.now() / 1000);
      const originalExpiresAt = deal.createdAt + deal.expirySeconds;

      try {
        if (!txHash) throw new Error('transaction hash was never recorded: could not be found');
        const receipt = await publicClient.getTransactionReceipt({ hash: txHash as `0x${string}` });

        if (receipt.status === 'success') {
          const resolvedToFunded = !!deal.fundTxHash && !deal.settlementTxHash;
          deal.status = resolvedToFunded ? 'funded' : 'released';
          deal.reconciledAt = now;

          // A pending INSTANT settle that confirms here is a settlement the
          // endpoint returned 202 for — record revenue now (after the
          // on-chain confirmation, never before). recordRevenue is
          // idempotent on its KV key, so a double-run cannot double-count.
          // A pending held FUND resolving to 'funded' takes no fee.
          if (!resolvedToFunded) {
            await recordRevenue(env, {
              dealId: deal.dealId,
              amountRaw: String(deal.amountRaw),
              mode: deal.mode === 'held' ? 'held' : 'instant',
              taskType: deal.taskType,
              payer: deal.payer,
              payee: deal.payee,
              referrer: deal.referrer ?? null,
              txHash
            });
          }

          let needsRescheduling = false;
          if (resolvedToFunded && now > originalExpiresAt) {
            const newExpiresAt = now + RETRY_EXPIRY_EXTENSION_SECONDS;
            deal.expirySeconds = newExpiresAt - deal.createdAt;
            needsRescheduling = true;
          }

          await env.DEALS_KV.put(key.name, JSON.stringify(deal), { expirationTtl: dealRecordTtlSeconds(deal) });

          if (needsRescheduling) {
            try {
              await rescheduleExpiry(env, deal.dealId, deal.createdAt + deal.expirySeconds);
            } catch (rescheduleErr: any) {
              await env.DEALS_KV.put(
                `deadletter:${deal.dealId}`,
                JSON.stringify({
                  dealId: deal.dealId,
                  error: `ALARM_RESCHEDULE_FAILED: ${rescheduleErr.message}`,
                  occurredAt: now
                }),
                { expirationTtl: 30 * 86400 }
              );
            }
          }
        } else {
          // Desk held-release timeout that reverted: funds are still
          // held on-chain, so the deal returns to 'funded' for a
          // provider re-delivery — not 'created' (D2, 2026-12-28).
          const deskReleaseRevert = deal.mode === 'held' && deal.desk && deal.fundTxHash && deal.settlementTxHash;
          deal.status = deskReleaseRevert ? 'funded' : 'created';
          if (deskReleaseRevert) { delete deal.settlementTxHash; delete deal.releaseTxHash; }
          deal.lastRevertTxHash = txHash;
          delete deal.paymentAttempt; delete deal.pinnedWorkHash; // proven reverted: corrected work is fine
          await clearSettleLockAndVolume(env, deal.dealId);
          deal.reconciledAt = now;

          let needsRescheduling = false;
          if (deal.mode === 'held' && now > originalExpiresAt) {
            const newExpiresAt = now + RETRY_EXPIRY_EXTENSION_SECONDS;
            deal.expirySeconds = newExpiresAt - deal.createdAt;
            needsRescheduling = true;
          }

          await env.DEALS_KV.put(key.name, JSON.stringify(deal), { expirationTtl: dealRecordTtlSeconds(deal) });

          if (needsRescheduling) {
            try {
              await rescheduleExpiry(env, deal.dealId, deal.createdAt + deal.expirySeconds);
            } catch (rescheduleErr: any) {
              await env.DEALS_KV.put(
                `deadletter:${deal.dealId}`,
                JSON.stringify({
                  dealId: deal.dealId,
                  error: `ALARM_RESCHEDULE_FAILED: ${rescheduleErr.message}`,
                  occurredAt: now
                }),
                { expirationTtl: 30 * 86400 }
              );
            }
          }
        }
      } catch (err: any) {
        const isUnminedTx =
          err.name === 'TransactionReceiptNotFoundError' ||
          err.message?.includes('could not be found') ||
          err.message?.includes('TransactionReceiptNotFoundError');

        if (!isUnminedTx) {
          continue;
        }

        const submittedAt = deal.pendingSince ?? deal.createdAt;
        if (now - submittedAt > PENDING_DROP_THRESHOLD_SECONDS) {
          // Before assuming the tx was dropped, ask the vault
          // (2026-12-23): a missing receipt does not prove the tx
          // never landed (RPC lag, reorg, mempool divergence). If the
          // vault already holds/settled/refunded this deal, resetting
          // KV to 'created' would let a re-signed intent fund the same
          // KV deal a second time — resolve to the on-chain state
          // instead. Only a deal the vault has never seen (status 0)
          // takes the original dropped-tx path.
          //
          // AUDIT FIX (2026-12-25): the lookup must use the DERIVED
          // on-chain deal id — the previous code passed deal.dealId
          // (the random KV id), which the vault has never seen, so the
          // guard always read status 0 and always reset, re-opening
          // exactly the double-fund window it was written to close.
          // And when the check cannot be performed at all (no derived
          // id, no vault configured, RPC/decode failure) it now fails
          // CLOSED: the deal stays pending and is deadlettered for
          // visibility instead of being reset on an unverified guess.
          const onChainDealId: string | undefined =
            deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
          let onChainStatus: number | null = null;
          if (dealVault && onChainDealId) {
            try {
              const onChain = (await publicClient.readContract({
                address: dealVault,
                abi: VAULT_DEALS_ABI,
                functionName: 'deals',
                args: [onChainDealId as `0x${string}`]
              })) as readonly unknown[];
              onChainStatus = Number(onChain[4]);
            } catch {
              onChainStatus = null;
            }
          }

          if (onChainStatus === null) {
            await env.DEALS_KV.put(
              `deadletter:${deal.dealId}`,
              JSON.stringify({
                dealId: deal.dealId,
                error: 'RECONCILE_CHAIN_CHECK_UNAVAILABLE_NOT_RESET',
                occurredAt: now
              }),
            { expirationTtl: 30 * 86400 }
            );
            continue;
          }

          if (onChainStatus !== 0) {
            const resolvedToFunded = !!deal.fundTxHash && !deal.settlementTxHash;
            deal.status =
              onChainStatus === 3 ? 'refunded' : onChainStatus === 1 || resolvedToFunded ? 'funded' : 'released';
            if (onChainStatus === 1 && deal.settlementTxHash) {
              // E5: HELD means the release never landed. Calling this
              // "released" handed the buyer the work without payment.
              deal.lastDroppedTxHash = deal.settlementTxHash;
              delete deal.settlementTxHash;
              delete deal.releaseTxHash;
              await clearDeskDeliverLock(env, deal.dealId);
            }
            deal.reconciledAt = now;
            deal.reconciledFromChain = true;
            if (!resolvedToFunded && onChainStatus === 2) {
              await recordRevenue(env, {
                dealId: deal.dealId,
                amountRaw: String(deal.amountRaw),
                mode: deal.mode === 'held' ? 'held' : 'instant',
                taskType: deal.taskType,
                payer: deal.payer,
                payee: deal.payee,
                referrer: deal.referrer ?? null,
                txHash
              });
            }
            await env.DEALS_KV.put(key.name, JSON.stringify(deal), { expirationTtl: dealRecordTtlSeconds(deal) });
            continue;
          }

          const deskReleaseDropped = deal.mode === 'held' && deal.desk && deal.fundTxHash && deal.settlementTxHash;
          deal.status = deskReleaseDropped ? 'funded' : 'created';
          if (deskReleaseDropped) { delete deal.settlementTxHash; delete deal.releaseTxHash; }
          deal.lastDroppedTxHash = txHash;
          await clearSettleLockAndVolume(env, deal.dealId);
          deal.reconciledAt = now;

          let needsRescheduling = false;
          if (deal.mode === 'held' && now > originalExpiresAt) {
            const newExpiresAt = now + RETRY_EXPIRY_EXTENSION_SECONDS;
            deal.expirySeconds = newExpiresAt - deal.createdAt;
            needsRescheduling = true;
          }

          await env.DEALS_KV.put(key.name, JSON.stringify(deal), { expirationTtl: dealRecordTtlSeconds(deal) });

          if (needsRescheduling) {
            try {
              await rescheduleExpiry(env, deal.dealId, deal.createdAt + deal.expirySeconds);
            } catch (rescheduleErr: any) {
              await env.DEALS_KV.put(
                `deadletter:${deal.dealId}`,
                JSON.stringify({
                  dealId: deal.dealId,
                  error: `ALARM_RESCHEDULE_FAILED: ${rescheduleErr.message}`,
                  occurredAt: now
                }),
                { expirationTtl: 30 * 86400 }
              );
            }
          }
        }
      }
    }
  } while (cursor);
}
