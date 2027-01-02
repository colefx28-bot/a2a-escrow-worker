import { Address, parseAbi } from 'viem';
import { RelayerRequest } from './types';
import { deriveDealId, dealRecordTtlSeconds } from './utils/dealIntent';
import { envForDeal, publicClientForEnv, storedVaultAddress, type RpcEnv } from './utils/rpc';
import { recordZeroFeeRefund } from './utils/revenue';

interface Env extends RpcEnv {
  DEALS_KV: KVNamespace;
  RELAYER_QUEUE: DurableObjectNamespace;
  VAULT_ADDRESS: Address;
}

const VAULT_READ_ABI = parseAbi([
  'function deals(bytes32 dealId) external view returns (address payer, address payee, uint256 amount, uint64 expiry, uint8 status)',
  'function refundOpensAt(bytes32 dealId) external view returns (uint64)'
]);

export class DealExpiryDO implements DurableObject {
  constructor(private state: DurableObjectState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    const { dealId, expiresAt } = (await request.json()) as { dealId: `0x${string}`; expiresAt: number };
    await this.state.storage.put('dealId', dealId);
    // A (re)schedule starts a fresh retry budget — inheriting a
    // previous schedule's count could dead-letter a healthy deal
    // early (audit fix 2026-12-25).
    await this.state.storage.delete('refundRetries');
    await this.state.storage.setAlarm(expiresAt * 1000);
    return new Response(JSON.stringify({ status: 'SCHEDULED', dealId, expiresAt }), { status: 200 });
  }

  /**
   * Bounded retry for refunds that cannot execute yet (2026-12-23).
   * The original alarm gave up silently in two common cases: the deal
   * was not yet in KV status 'funded' when the alarm fired (a settle
   * still pending confirmation), and the on-chain refund reverted
   * because the buyer's INTENT expiry — the one the vault enforces —
   * runs past the worker-side expiry this alarm was scheduled from.
   * The relayer collapses every revert to 'TX_REVERTED_ON_CHAIN', so
   * the old error-string checks ('DEAL_NOT_EXPIRED' /
   * 'INVALID_DEAL_STATUS') could never match anything and every
   * failure dead-lettered on first sight. Now: reschedule a bounded
   * number of times, then dead-letter. The hourly cron sweep (which
   * reads the on-chain deal status) remains the final backstop.
   * (2026-12-25 audit: the alarm now reads the on-chain status and
   * refundOpensAt BEFORE submitting — refundOpensAt = fundedAt +
   * max(intent.deliveryWindow, MIN_DELIVERY_WINDOW = 1 hour), the
   * signed window counted from funding. If the window has not opened
   * the alarm re-arms for refundOpensAt itself instead of burning the
   * retry budget, so arbitrarily long signed windows are covered;
   * if the chain says the deal is no longer HELD the alarm stops
   * instead of submitting refunds against a settled deal.)
   */
  private async rescheduleOrDeadletter(dealId: string, reason: string): Promise<void> {
    const retries = ((await this.state.storage.get<number>('refundRetries')) ?? 0) + 1;
    if (retries > 6) {
      await this.env.DEALS_KV.put(
        `deadletter:${dealId}`,
        JSON.stringify({ dealId, error: `REFUND_RETRIES_EXHAUSTED: ${reason}`, failedAt: new Date().toISOString() }),
        { expirationTtl: 30 * 86400 }
      );
      return;
    }
    await this.state.storage.put('refundRetries', retries);
    await this.state.storage.setAlarm(Date.now() + 15 * 60_000);
  }

  async alarm(): Promise<void> {
    const dealId = await this.state.storage.get<`0x${string}`>('dealId');
    if (!dealId) return;

    const kvKey = `deal:${dealId}`;
    const rawData = await this.env.DEALS_KV.get(kvKey);
    if (!rawData) return;

    let deal: any;
    try {
      deal = JSON.parse(rawData);
    } catch {
      return; // corrupt record: cron sweep deadletters it; alarm stops
    }
    if (deal.status !== 'funded') {
      // Terminal states need no refund attempt. A deal still settling
      // ('created' / 'submitted_pending_confirmation') may become
      // funded shortly — retry a bounded number of times instead of
      // silently dropping the refund the buyer was promised.
      if (deal.status === 'created' || deal.status === 'submitted_pending_confirmation') {
        await this.rescheduleOrDeadletter(dealId, `DEAL_NOT_YET_FUNDED: ${deal.status}`);
      }
      return;
    }

    // refund() takes the DERIVED on-chain dealId, not the random KV id.
    const onChainDealId: string | undefined =
      deal.onChainDealId ?? (deal.intent ? deriveDealId(deal.intent) : undefined);
    if (!onChainDealId) {
      await this.env.DEALS_KV.put(
        `deadletter:${dealId}`,
        JSON.stringify({ dealId, error: 'ONCHAIN_DEAL_ID_UNKNOWN_REFUND_SKIPPED', failedAt: new Date().toISOString() }),
        { expirationTtl: 30 * 86400 }
      );
      return;
    }

    // Read the chain before submitting (audit fix 2026-12-25): the
    // old flow submitted refund() on KV state alone, so a release
    // that had landed on-chain (with its KV write lagging) drew a
    // reverting refund submission and six pointless retries. Now:
    // not HELD on-chain -> stop (healing KV if the chain already
    // refunded); HELD but window closed -> re-arm for refundOpensAt
    // without burning the retry budget.
    const dealVault = storedVaultAddress(deal, this.env) as Address; // the deal's own vault, not today's default
    try {
      const publicClient = publicClientForEnv(envForDeal(this.env, deal));
      const onChainDeal = (await publicClient.readContract({
        address: dealVault,
        abi: VAULT_READ_ABI,
        functionName: 'deals',
        args: [onChainDealId as `0x${string}`]
      } as any)) as readonly [Address, Address, bigint, bigint, number];
      const onChainStatus = onChainDeal[4];

      if (onChainStatus === 3) {
        // Already refunded on-chain (e.g. buyer called refund()
        // directly — it is permissionless). Heal the KV record.
        deal.status = 'refunded';
        await this.env.DEALS_KV.put(kvKey, JSON.stringify(deal), { expirationTtl: dealRecordTtlSeconds(deal) });
        return;
      }
      if (onChainStatus !== 1) {
        // SETTLED (release flow owns it), DISPUTED (dispute flow owns
        // it) or NONE (never funded on-chain despite the KV record):
        // no refund submission from this alarm.
        if (onChainStatus === 0) {
          await this.rescheduleOrDeadletter(dealId, 'ONCHAIN_DEAL_NOT_FOUND');
        }
        return;
      }

      const opensAt = (await publicClient.readContract({
        address: dealVault,
        abi: VAULT_READ_ABI,
        functionName: 'refundOpensAt',
        args: [onChainDealId as `0x${string}`]
      } as any)) as bigint;
      const nowSec = BigInt(Math.floor(Date.now() / 1000));
      if (nowSec <= opensAt) {
        await this.state.storage.setAlarm(Number(opensAt + 5n) * 1000);
        return;
      }
    } catch (err: any) {
      await this.rescheduleOrDeadletter(dealId, `ONCHAIN_READ_FAILED: ${err.message}`);
      return;
    }

    const relayerId = this.env.RELAYER_QUEUE.idFromName('primary');
    const relayer = this.env.RELAYER_QUEUE.get(relayerId);

    try {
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
        await this.env.DEALS_KV.put(kvKey, JSON.stringify(deal), { expirationTtl: dealRecordTtlSeconds(deal) });
        // Normal refund: full principal back, zero fee — recorded
        // (mode 'refund', feeRaw '0') so it is auditable. The recorded
        // amount is the UNRELEASED remainder, not the deal total: after
        // partial milestone releases the vault refunds only what is
        // still held (the manual refund endpoint already records the
        // remainder; this path previously overstated it — 2026-12-23).
        let released = 0n;
        if (Array.isArray(deal.milestones) && Array.isArray(deal.releasedMilestones)) {
          for (const i of deal.releasedMilestones) released += BigInt(deal.milestones[i] ?? '0');
        }
        const remainder = BigInt(deal.amountRaw) - released;
        await recordZeroFeeRefund(this.env, {
          dealId,
          amountRaw: remainder.toString(),
          taskType: deal.taskType,
          payer: deal.payer,
          payee: deal.payee,
          referrer: deal.referrer ?? null,
          txHash: result.txHash
        });
      } else {
        // The relayer reports every on-chain revert as
        // 'TX_REVERTED_ON_CHAIN', so the failure reason cannot be
        // classified from the error string (the previous checks for
        // 'DEAL_NOT_EXPIRED' / 'INVALID_DEAL_STATUS' never matched).
        // The common transient cause is the vault-side intent expiry
        // not having passed yet — retry with a bound, then dead-letter.
        await this.rescheduleOrDeadletter(dealId, result.error ?? 'RELAYER_ERROR');
      }
    } catch (err: any) {
      await this.rescheduleOrDeadletter(dealId, err.message);
    }
  }
}
