// Paylane TypeScript SDK — PaylaneClient (worker 7.1.0-monetized).
//
// Example (10 lines):
//   import { PaylaneClient } from './sdk';
//   import { privateKeyToAccount } from 'viem/accounts';
//   const client = new PaylaneClient('https://a2a-escrow-worker.colefarrar70.workers.dev');
//   const buyer = privateKeyToAccount('0x...'); // buyer key — never commit it
//   const deal = await client.createDeal({ payer: buyer.address, payee: '0x...', amountUsdc: 2.5,
//     expectedSchema: { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] } });
//   const intent = client.buildDealIntent(deal); // nonce = dealId, which the worker requires
//   const sig = await client.signDealIntent(buyer, intent);
//   await client.settle(deal.dealId, intent, sig, { done: true }); // -> { x402Status: 'SETTLED', txHash }
//
// Notes: amounts are USDC atomic units (6 decimals) on the wire. The v1
// vault settles a signed EIP-712 DealIntent (domain A2AEscrowMonopolyEngine
// v6, verifyingContract = vault). Milestone/split release need the v2 vault
// and 501 on the v1 vault. Defaults target Base MAINNET (chainId 8453,
// live v1 vault, real USDC — caps 100 USDC/deal, 500 USDC/day, NOT
// audited). For Base Sepolia testnet pass
// { chainId: 84532, vaultAddress: VAULT_SEPOLIA } explicitly.
import { PrivateKeyAccount, parseSignature, verifyTypedData } from 'viem';
import type { DealIntent } from '../types';
import {
  DEAL_INTENT_TYPES,
  DISPUTE_RAISE_TYPES,
  MILESTONE_RELEASE_APPROVAL_TYPES,
  RELEASE_APPROVAL_TYPES,
  SPLIT_RELEASE_APPROVAL_TYPES,
  deriveDealId,
  disputeRaiseMessage,
  escrowDomain,
  milestoneReleaseApprovalMessage,
  releaseApprovalMessage,
  splitReleaseApprovalMessage
} from '../utils/dealIntent';
import { quoteFee } from '../utils/fees';

export const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const USDC_MAINNET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const VAULT_SEPOLIA = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f';
export const VAULT_MAINNET = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
export const VAULT_V2_SEPOLIA = '0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb';
export const VAULT_V2_MAINNET = '0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA';
// EscrowVaultGuarded (Base Sepolia, testnet only, 2027-01-01): deal
// submission is operator-only and release requires the buyer's
// ReleaseApproval signature ON-CHAIN. Signatures are vault-bound — a
// signature made for any other vault address does not verify here;
// sign fresh for this address.
export const VAULT_GUARDED_SEPOLIA = '0xe8bF615ebfD714c3D3CA7eef2c2dFD730F26E641';
export const DEFAULT_WORKER_URL = 'https://a2a-escrow-worker.colefarrar70.workers.dev';
export const CHAIN_MAINNET = 8453;
export const CHAIN_SEPOLIA = 84532;
export const FEE_SINK = '0x44b28353654bf6E94687aD3af17583263c2d6834';
export const HELD_TIER_THRESHOLD_USDC = 25;

export interface CreateDealParams {
  payer: `0x${string}`;
  payee: `0x${string}`;
  amountUsdc?: number;
  amountRaw?: string;
  expectedSchema: Record<string, unknown>;
  expirySeconds?: number;
  /** Deal mode override. Omitted = amount default (< 25 USDC instant,
   *  >= 25 USDC held). 'held' is honored at ANY amount; 'instant' at or
   *  above 25 USDC is rejected by the worker
   *  (INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD), and
   *  'instant' combined with milestones is rejected
   *  (MILESTONES_REQUIRE_HELD_MODE). */
  mode?: 'instant' | 'held';
  taskType?: string;
  schemaHash?: `0x${string}`;
  parentDealId?: `0x${string}`;
  milestones?: string[];
  referrer?: `0x${string}`;
  /** Signed delivery window in seconds, counted from funding
   *  (2026-12-25). Carried into the DealIntent the buyer signs.
   *  Omitted = "0" = the vault's 1h MIN_DELIVERY_WINDOW floor. */
  deliveryWindowSeconds?: number;
}

export interface Deal {
  dealId: `0x${string}`;
  payer: string;
  payee: string;
  amountRaw: string;
  mode: 'instant' | 'held';
  status: string;
  taskType?: string;
  schemaHash?: string;
  parentDealId?: string;
  milestones?: string[];
  referrer?: string;
  feeQuote?: { feeRaw: string; netRaw: string; bpsCharged: number; [k: string]: unknown };
  onChainDealId?: `0x${string}`;
  [k: string]: unknown;
}

export function computeFee(
  amountRaw: string,
  opts?: { held?: boolean; buyerVolume?: string; isPremium?: boolean; hasReferrer?: boolean; vaultVersion?: 'v1' | 'v2' }
): { fee: string; net: string; bpsCharged: number; referrerShare: string; feeSinkShare: string } {
  // Thin wrapper over the shared fee module — the single source of truth.
  // Defaults to the CONFIGURED v1 vault's schedule: no volume discount,
  // premium, or referrer split (all v2-only). Pass vaultVersion:'v2'
  // only when quoting against the v2 vault. See src/utils/fees.ts.
  const q = quoteFee(amountRaw, opts?.held ?? false, opts?.buyerVolume ?? 0n, opts?.isPremium ?? false, opts?.hasReferrer ?? false, undefined, opts?.vaultVersion ?? 'v1');
  return { fee: q.fee, net: q.net, bpsCharged: q.bpsCharged, referrerShare: q.referrerShare, feeSinkShare: q.feeSinkShare };
}

export class PaylaneClient {
  readonly baseUrl: string;
  readonly chainId: number;
  readonly vaultAddress: `0x${string}`;
  agentJson: any | null = null;

  constructor(baseUrl: string = DEFAULT_WORKER_URL, opts?: { chainId?: number; vaultAddress?: `0x${string}` }) {
    // baseUrl decides where buyer signatures are sent and whose deal
    // terms the buyer is asked to sign — https only (http loopback dev).
    const parsed = new URL(baseUrl);
    const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      throw new Error('PaylaneClient baseUrl must be https:// (http:// only for loopback)');
    }
    if (parsed.username || parsed.password) throw new Error('PaylaneClient baseUrl must not carry credentials');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    // Defaults: Base mainnet + live v1 vault. A lone explicit chainId or
    // vaultAddress pulls its pair along (84532 <=> Sepolia vaults) so the
    // EIP-712 domain can never silently mix chains. An explicit MISMATCHED
    // pair (mainnet chainId + Sepolia vault, or any other chainId) is
    // rejected instead of producing signatures no vault will accept.
    const vault = opts?.vaultAddress?.toLowerCase();
    const vaultIsSepolia =
      vault === VAULT_SEPOLIA.toLowerCase() || vault === VAULT_V2_SEPOLIA.toLowerCase();
    const vaultIsMainnet =
      vault === VAULT_MAINNET.toLowerCase() || vault === VAULT_V2_MAINNET.toLowerCase();
    this.chainId = opts?.chainId ?? (vaultIsSepolia ? CHAIN_SEPOLIA : CHAIN_MAINNET);
    if (this.chainId !== CHAIN_MAINNET && this.chainId !== CHAIN_SEPOLIA) {
      throw new Error(`PaylaneClient chainId must be ${CHAIN_MAINNET} (Base) or ${CHAIN_SEPOLIA} (Base Sepolia)`);
    }
    if ((this.chainId === CHAIN_MAINNET && vaultIsSepolia) || (this.chainId === CHAIN_SEPOLIA && vaultIsMainnet)) {
      throw new Error('PaylaneClient chainId/vaultAddress mismatch: Sepolia vaults pair with 84532, mainnet vaults with 8453');
    }
    this.vaultAddress =
      opts?.vaultAddress ??
      ((this.chainId === CHAIN_SEPOLIA ? VAULT_SEPOLIA : VAULT_MAINNET) as `0x${string}`);
  }

  /** x402 exact-scheme network name for this client's chain. */
  get network(): string {
    return this.chainId === CHAIN_SEPOLIA ? 'base-sepolia' : 'base';
  }

  private async req(path: string, init?: RequestInit): Promise<any> {
    // GETs are idempotent: one retry on a network error or 502/503/504.
    // POSTs (create/settle/release/refund) are never auto-retried — a
    // replayed signature-bearing request must be a deliberate caller act.
    const isGet = !init?.method || init.method.toUpperCase() === 'GET';
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}${path}`, {
          ...init,
          headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
          signal: init?.signal ?? AbortSignal.timeout(30_000)
        });
      } catch (e) {
        if (isGet && attempt === 0) { await new Promise((r) => setTimeout(r, 250)); continue; }
        throw e;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (isGet && attempt === 0 && [502, 503, 504].includes(res.status)) {
          await new Promise((r) => setTimeout(r, 250)); continue;
        }
        const err: any = new Error(`Paylane ${res.status}: ${JSON.stringify(body)}`);
        err.status = res.status;
        err.body = body;
        throw err;
      }
      return body;
    }
  }

  /** GET /.well-known/agent.json — discover vaults, endpoints, fees. */
  async discover(): Promise<any> {
    this.agentJson = await this.req('/.well-known/agent.json');
    return this.agentJson;
  }

  async registry(): Promise<any> {
    return this.req('/registry');
  }

  async health(): Promise<any> {
    return this.req('/health');
  }

  async createDeal(params: CreateDealParams): Promise<Deal> {
    let amountRaw = params.amountRaw;
    if (amountRaw === undefined && params.amountUsdc !== undefined) {
      // Exact decimal conversion — float Math.round mis-rounds (2.675)
      // and would pass NaN/Infinity/negatives through as garbage strings.
      if (!Number.isFinite(params.amountUsdc) || params.amountUsdc <= 0) {
        throw new Error('createDeal amountUsdc must be a positive finite number');
      }
      const atomic = params.amountUsdc * 1_000_000;
      if (Math.abs(atomic - Math.round(atomic)) > 1e-6) {
        throw new Error('createDeal amountUsdc has more than 6 decimal places; pass amountRaw');
      }
      amountRaw = String(Math.round(atomic));
    }
    if (!amountRaw || !/^\d+$/.test(amountRaw) || BigInt(amountRaw) === 0n) {
      throw new Error('createDeal needs a positive amountUsdc or amountRaw (atomic integer string)');
    }
    return this.req('/deals', {
      method: 'POST',
      body: JSON.stringify({ ...params, amountRaw, amountUsdc: undefined })
    });
  }

  async getDeal(dealId: string): Promise<Deal> {
    const res = await this.req(`/deals/${encodeURIComponent(dealId)}`);
    return res.deal as Deal;
  }

  /** Random bytes32 nonce for a DealIntent. */
  randomNonce(): `0x${string}` {
    const b = new Uint8Array(32);
    crypto.getRandomValues(b);
    return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
  }

  /** Build the DealIntent a deal settles with. Expiry defaults to the deal's expiry.
   *  The signed mode is taken from the deal's mode (0 = instant,
   *  1 = held) — since 2026-12-24 the mode is part of the v1 signed
   *  struct, and the vault rejects a signature used on the wrong path.
   *  The deal's referrer (if any) is carried in the intent object — it is
   *  part of the Universal (v2) intent shape (see dealIntent.ts) but NOT
   *  part of the v1 signed struct. */
  buildDealIntent(
    deal: Deal,
    opts?: { nonce?: `0x${string}`; expiry?: number; deliveryWindow?: number | string }
  ): DealIntent {
    const now = Math.floor(Date.now() / 1000);
    // Default the intent expiry to the deal's own expiry (the worker's
    // POST /deals response carries expiresAt). An intent that outlives its
    // deal can never settle; now+3600 is only the fallback when the deal
    // object has no expiresAt (e.g. hand-built).
    return {
      buyer: deal.payer as `0x${string}`,
      provider: deal.payee as `0x${string}`,
      amount: deal.amountRaw,
      // The worker only accepts a nonce equal to the dealId: it ties the
      // signature to this deal and its rules.
      nonce: opts?.nonce ?? (deal.dealId as `0x${string}`),
      expiry: String(opts?.expiry ?? (deal as any).expiresAt ?? now + 3600),
      mode: deal.mode === 'held' ? 1 : 0,
      // Signed delivery window (2026-12-25): seconds from funding.
      // Falls back to the deal's own deliveryWindowSeconds, then "0"
      // (the vault's MIN_DELIVERY_WINDOW floor).
      deliveryWindow: String(opts?.deliveryWindow ?? (deal as any).deliveryWindowSeconds ?? (deal.mode === 'held' ? 86400 : 3600)),
      ...(deal.referrer ? { referrer: deal.referrer as `0x${string}` } : {})
    };
  }

  /** Sign a DealIntent with the buyer's key (EIP-712, vault domain). */
  async signDealIntent(account: PrivateKeyAccount, intent: DealIntent): Promise<`0x${string}`> {
    return account.signTypedData({
      domain: escrowDomain(this.chainId, this.vaultAddress),
      types: DEAL_INTENT_TYPES,
      primaryType: 'DealIntent',
      message: {
        buyer: intent.buyer,
        provider: intent.provider,
        amount: BigInt(intent.amount),
        nonce: intent.nonce,
        expiry: BigInt(intent.expiry),
        mode: intent.mode,
        deliveryWindow: BigInt(intent.deliveryWindow ?? '0')
      }
    });
  }

  /** Verify a DealIntent signature recovers to the buyer (local, no chain). */
  async verifyDealIntent(intent: DealIntent, signature: `0x${string}`): Promise<boolean> {
    try {
      return await verifyTypedData({
        address: intent.buyer,
        domain: escrowDomain(this.chainId, this.vaultAddress),
        types: DEAL_INTENT_TYPES,
        primaryType: 'DealIntent',
        message: {
          buyer: intent.buyer,
          provider: intent.provider,
          amount: BigInt(intent.amount),
          nonce: intent.nonce,
          expiry: BigInt(intent.expiry),
          mode: intent.mode,
          deliveryWindow: BigInt(intent.deliveryWindow ?? '0')
        },
        signature
      });
    } catch {
      return false;
    }
  }

  /** On-chain deal id the vault keys this intent by. */
  deriveDealId(intent: DealIntent): `0x${string}` {
    return deriveDealId(intent);
  }

  /** POST /v2/x402/settle — schema-validates (instant) then settles/funds. */
  async settle(dealId: string, intent: DealIntent, signature: `0x${string}`, deliverablePayload?: unknown): Promise<any> {
    return this.req('/v2/x402/settle', {
      method: 'POST',
      body: JSON.stringify({ dealId, intent, signature, deliverablePayload })
    });
  }

  /** Sign a ReleaseApproval: the BUYER's EIP-712 approval of a release,
   *  over the ON-CHAIN deal id, under the vault escrow domain. Required by
   *  POST /deals/:id/release and /release-split since the H1 fix
   *  (2026-12-24) — a schema-valid deliverable alone no longer releases,
   *  so the provider cannot release its own deal. */
  async signReleaseApproval(account: PrivateKeyAccount, onChainDealId: `0x${string}`): Promise<`0x${string}`> {
    return account.signTypedData({
      domain: escrowDomain(this.chainId, this.vaultAddress),
      types: RELEASE_APPROVAL_TYPES,
      primaryType: 'ReleaseApproval',
      message: releaseApprovalMessage(onChainDealId)
    });
  }

  /** Sign a MilestoneReleaseApproval: the buyer's approval of ONE
   *  milestone release (the signature covers the milestone index). */
  async signMilestoneReleaseApproval(
    account: PrivateKeyAccount,
    onChainDealId: `0x${string}`,
    milestoneIndex: number
  ): Promise<`0x${string}`> {
    return account.signTypedData({
      domain: escrowDomain(this.chainId, this.vaultAddress),
      types: MILESTONE_RELEASE_APPROVAL_TYPES,
      primaryType: 'MilestoneReleaseApproval',
      message: milestoneReleaseApprovalMessage(onChainDealId, milestoneIndex)
    });
  }

  /** Sign a SplitReleaseApproval: the buyer's approval of ONE specific
   *  split payout (recipients + amounts are hash-bound into the
   *  signature; required by release-split since the 2026-12-25 audit —
   *  a plain ReleaseApproval is not accepted there). */
  async signSplitReleaseApproval(
    account: PrivateKeyAccount,
    onChainDealId: `0x${string}`,
    recipients: `0x${string}`[],
    amounts: string[]
  ): Promise<`0x${string}`> {
    return account.signTypedData({
      domain: escrowDomain(this.chainId, this.vaultAddress),
      types: SPLIT_RELEASE_APPROVAL_TYPES,
      primaryType: 'SplitReleaseApproval',
      message: splitReleaseApprovalMessage(onChainDealId, recipients, amounts)
    });
  }

  /** Sign a DisputeRaise: a deal party's EIP-712 authorization to open a
   *  dispute, over the ON-CHAIN deal id with the signer as raiser. The
   *  v2 vault verifies this exact signature on-chain
   *  (raiseDisputeWithSig). */
  async signDisputeRaise(account: PrivateKeyAccount, onChainDealId: `0x${string}`): Promise<`0x${string}`> {
    return account.signTypedData({
      domain: escrowDomain(this.chainId, this.vaultAddress),
      types: DISPUTE_RAISE_TYPES,
      primaryType: 'DisputeRaise',
      message: disputeRaiseMessage(onChainDealId, account.address)
    });
  }

  /** Resolve the on-chain deal id for signature flows: explicit opts win,
   *  otherwise the deal record's onChainDealId (set at funding). */
  private async resolveOnChainDealId(dealId: string, explicit?: `0x${string}`): Promise<`0x${string}`> {
    if (explicit) return explicit;
    const deal = await this.getDeal(dealId);
    if (!deal.onChainDealId) {
      throw new Error('deal has no onChainDealId yet (not funded?) — pass opts.onChainDealId explicitly');
    }
    return deal.onChainDealId;
  }

  /** POST /deals/:id/release — release a funded held deal. Requires the
   *  buyer's release authorization: pass opts.releaseSignature (from
   *  signReleaseApproval) or opts.signer (the buyer account) and the SDK
   *  signs for you. Without one the worker answers
   *  401 RELEASE_BUYER_SIGNATURE_REQUIRED. */
  async release(
    dealId: string,
    deliverablePayload: unknown,
    opts?: { releaseSignature?: `0x${string}`; signer?: PrivateKeyAccount; onChainDealId?: `0x${string}` }
  ): Promise<any> {
    let releaseSignature = opts?.releaseSignature;
    if (!releaseSignature && opts?.signer) {
      releaseSignature = await this.signReleaseApproval(
        opts.signer,
        await this.resolveOnChainDealId(dealId, opts.onChainDealId)
      );
    }
    return this.req(`/deals/${encodeURIComponent(dealId)}/release`, {
      method: 'POST',
      body: JSON.stringify({ deliverablePayload, ...(releaseSignature ? { releaseSignature } : {}) })
    });
  }

  /** POST /deals/:id/release-milestone — v2 vault only (501 on v1).
   *  Buyer authorization as in release(), but the signature covers the
   *  milestone index (signMilestoneReleaseApproval). */
  async releaseMilestone(
    dealId: string,
    milestoneIndex: number,
    deliverablePayload: unknown,
    opts?: { releaseSignature?: `0x${string}`; signer?: PrivateKeyAccount; onChainDealId?: `0x${string}` }
  ): Promise<any> {
    let releaseSignature = opts?.releaseSignature;
    if (!releaseSignature && opts?.signer) {
      releaseSignature = await this.signMilestoneReleaseApproval(
        opts.signer,
        await this.resolveOnChainDealId(dealId, opts.onChainDealId),
        milestoneIndex
      );
    }
    return this.req(`/deals/${encodeURIComponent(dealId)}/release-milestone`, {
      method: 'POST',
      body: JSON.stringify({ milestoneIndex, deliverablePayload, ...(releaseSignature ? { releaseSignature } : {}) })
    });
  }

  /** POST /deals/:id/release-split — v2 vault only (501 on v1). Buyer
   *  authorization as in release() (plain ReleaseApproval). */
  async releaseSplit(
    dealId: string,
    recipients: `0x${string}`[],
    amounts: string[],
    deliverablePayload: unknown,
    opts?: { releaseSignature?: `0x${string}`; signer?: PrivateKeyAccount; onChainDealId?: `0x${string}` }
  ): Promise<any> {
    let releaseSignature = opts?.releaseSignature;
    if (!releaseSignature && opts?.signer) {
      releaseSignature = await this.signReleaseApproval(
        opts.signer,
        await this.resolveOnChainDealId(dealId, opts.onChainDealId)
      );
    }
    return this.req(`/deals/${encodeURIComponent(dealId)}/release-split`, {
      method: 'POST',
      body: JSON.stringify({ recipients, amounts, deliverablePayload, ...(releaseSignature ? { releaseSignature } : {}) })
    });
  }

  /** POST /deals/:id/refund — permissionless refund after expiry, zero fee.
   *  Also the exit for a timed-out dispute (14 days unresolved): the
   *  buyer then recovers the full remainder with no dispute fee. */
  async refund(dealId: string): Promise<any> {
    return this.req(`/deals/${encodeURIComponent(dealId)}/refund`, { method: 'POST', body: JSON.stringify({}) });
  }

  /** POST /deals/:id/dispute — open a dispute on a funded held deal
   *  (v2 vault only; 501 VAULT_V1_NO_DISPUTES on a v1 worker). The caller
   *  must be the deal's buyer or provider and prove it: pass
   *  opts.signature (from signDisputeRaise) or opts.signer (a party
   *  account) and the SDK signs for you. Without a valid party signature
   *  the worker answers 401/403 and nothing is flagged or submitted. On
   *  success the dispute is live ON-CHAIN (raiseDisputeWithSig) and the
   *  14-day resolution deadline starts. */
  async openDispute(
    dealId: string,
    opts?: { reason?: string; signature?: `0x${string}`; signer?: PrivateKeyAccount; onChainDealId?: `0x${string}` }
  ): Promise<any> {
    let signature = opts?.signature;
    if (!signature && opts?.signer) {
      signature = await this.signDisputeRaise(
        opts.signer,
        await this.resolveOnChainDealId(dealId, opts.onChainDealId)
      );
    }
    return this.req(`/deals/${encodeURIComponent(dealId)}/dispute`, {
      method: 'POST',
      body: JSON.stringify({
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(signature ? { signature } : {})
      })
    });
  }

  /** POST /deals/:id/dispute/resolve — owner-only (needs ADMIN_SECRET on the
   *  worker; pass it as the X-Admin-Secret header via opts). Resolution
   *  'release' pays the provider, 'refund' returns the buyer; a 100 bps
   *  dispute fee applies on resolution only. */
  async resolveDispute(
    dealId: string,
    resolution: 'release' | 'refund',
    opts?: { adminSecret?: string; deliverablePayload?: unknown }
  ): Promise<any> {
    return this.req(`/deals/${encodeURIComponent(dealId)}/dispute/resolve`, {
      method: 'POST',
      headers: opts?.adminSecret ? { 'X-Admin-Secret': opts.adminSecret } : {},
      body: JSON.stringify({ resolution, ...(opts?.deliverablePayload !== undefined ? { deliverablePayload: opts.deliverablePayload } : {}) })
    });
  }

  // --- Monetization (7.1.0) -----------------------------------------------
  /** GET /fees/quote — exact fee quote before signing. */
  async quoteFees(params: {
    amount: string;
    held?: boolean;
    buyer?: `0x${string}`;
    referrer?: `0x${string}`;
    taskType?: string;
  }): Promise<any> {
    const q = new URLSearchParams({
      amount: params.amount,
      held: String(params.held ?? false),
      ...(params.buyer ? { buyer: params.buyer } : {}),
      ...(params.referrer ? { referrer: params.referrer } : {}),
      ...(params.taskType ? { taskType: params.taskType } : {})
    });
    return this.req(`/fees/quote?${q}`);
  }

  /** GET /revenue — dashboard totals + breakdowns (KV only). */
  async getRevenue(params?: { range?: 'day' | 'week' | 'month' | 'all'; taskType?: string; agent?: string }): Promise<any> {
    const q = new URLSearchParams({
      ...(params?.range ? { range: params.range } : {}),
      ...(params?.taskType ? { taskType: params.taskType } : {}),
      ...(params?.agent ? { agent: params.agent } : {})
    });
    const qs = q.toString();
    return this.req(`/revenue${qs ? `?${qs}` : ''}`);
  }

  /** GET /revenue/:dealId — one deal's fee breakdown. */
  async getRevenueByDeal(dealId: string): Promise<any> {
    return this.req(`/revenue/${encodeURIComponent(dealId)}`);
  }

  /** POST /admin/premium — owner-only flag flip (needs ADMIN_SECRET).
   *  This only flips the flag; the monthly premium fee is collected
   *  off-chain (Stripe/billing), not here. */
  async setPremium(buyer: `0x${string}`, premium: boolean, adminSecret: string): Promise<any> {
    return this.req('/admin/premium', {
      method: 'POST',
      headers: { 'X-Admin-Secret': adminSecret },
      body: JSON.stringify({ buyer, premium })
    });
  }

  /** POST /services — list a service for sale (no auth in this version). */
  async createService(params: {
    provider: `0x${string}`;
    taskType: string;
    title: string;
    description?: string;
    priceUsdc: number | string;
    expectedSchema: Record<string, unknown>;
  }): Promise<any> {
    return this.req('/services', { method: 'POST', body: JSON.stringify(params) });
  }

  /** GET /services — public listing (max 50 per page). */
  async listServices(params?: { limit?: number; cursor?: string }): Promise<any> {
    const q = new URLSearchParams({
      ...(params?.limit !== undefined ? { limit: String(params.limit) } : {}),
      ...(params?.cursor ? { cursor: params.cursor } : {})
    });
    const qs = q.toString();
    return this.req(`/services${qs ? `?${qs}` : ''}`);
  }

  /** GET /services/:id — one listing. */
  async getService(serviceId: string): Promise<any> {
    return this.req(`/services/${encodeURIComponent(serviceId)}`);
  }

  /** POST /verify-escrow — verify an EIP-3009 authorization (no funds move). */
  async verifyEscrow(params: {    from: `0x${string}`;
    to: `0x${string}`;
    value: string;
    validAfter: string;
    validBefore: string;
    nonce: `0x${string}`;
    signature: `0x${string}`;
    chainId?: number;
  }): Promise<any> {
    return this.req('/verify-escrow', {
      method: 'POST',
      body: JSON.stringify({ ...params, chainId: params.chainId ?? this.chainId })
    });
  }

  // --- Standard x402 flow -------------------------------------------------
  /** GET /x402/pay — returns the 402 payment requirements (HTTP 402). */
  async x402Pay(params: {
    amount: string;
    payTo: `0x${string}`;
    resource?: string;
    description?: string;
    taskType?: string;
  }): Promise<any> {
    const q = new URLSearchParams({
      amount: params.amount,
      payTo: params.payTo,
      ...(params.resource ? { resource: params.resource } : {}),
      ...(params.description ? { description: params.description } : {}),
      ...(params.taskType ? { taskType: params.taskType } : {})
    });
    const res = await fetch(`${this.baseUrl}/x402/pay?${q}`, {
      signal: AbortSignal.timeout(30_000)
    });
    // 402 IS the expected answer here (payment requirements), so the body
    // is returned for any status; a non-JSON body still must not throw raw.
    return res.json().catch(() => ({ error: 'NON_JSON_RESPONSE', httpStatus: res.status }));
  }

  /** Build an X-PAYMENT header value from a signed EIP-3009 authorization.
   * Pass intentSignature too when settling against the v1 vault (see
   * signDealIntent); without it the worker 422s INTENT_SIGNATURE_REQUIRED. */
  static buildXPaymentHeader(
    authorization: { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string },
    signature: `0x${string}`,
    intentSignature?: `0x${string}`,
    network: string = 'base'
  ): string {
    const envelope: any = {
      x402Version: 1,
      scheme: 'exact',
      network,
      payload: { signature, authorization, ...(intentSignature ? { intentSignature } : {}) }
    };
    return btoa(JSON.stringify(envelope));
  }

  /** POST /x402/settle with a pre-built X-PAYMENT header value. */
  async x402Settle(xPaymentHeader: string): Promise<any> {
    const res = await fetch(`${this.baseUrl}/x402/settle`, {
      method: 'POST',
      headers: { 'X-PAYMENT': xPaymentHeader },
      signal: AbortSignal.timeout(30_000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err: any = new Error(`x402 settle ${res.status}: ${JSON.stringify(body)}`);
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return body;
  }
}

// ---------------------------------------------------------------------------
// Backwards-compat exports (pre-7.0 SDK surface). createEscrowAuthorization
// builds an EIP-3009 TransferWithAuthorization for /verify-escrow and for
// the standard x402 payload — it is NOT a DealIntent signature.
// ---------------------------------------------------------------------------
export interface CreateAuthorizationParams {
  buyerAccount: PrivateKeyAccount;
  sellerAddress: `0x${string}`;
  amountUsdc: number;
  validDurationSeconds?: number;
  isMainnet?: boolean;
}

export async function createEscrowAuthorization({
  buyerAccount,
  sellerAddress,
  amountUsdc,
  validDurationSeconds = 3600,
  isMainnet = true
}: CreateAuthorizationParams) {
  const usdcAddress = isMainnet
    ? '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
    : '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

  const chainId = isMainnet ? 8453 : 84532;
  if (!Number.isFinite(amountUsdc) || amountUsdc <= 0 ||
      Math.abs(amountUsdc * 1_000_000 - Math.round(amountUsdc * 1_000_000)) > 1e-6) {
    throw new Error('createEscrowAuthorization amountUsdc must be a positive number with at most 6 decimal places');
  }
  const value = BigInt(Math.round(amountUsdc * 1_000_000));
  const validAfter = 0;
  const validBefore = Math.floor(Date.now() / 1000) + validDurationSeconds;

  const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
  const nonce = `0x${Array.from(nonceBytes).map(b => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;

  const domain = {
    // Sepolia USDC EIP-712 name is "USDC"; mainnet is "USD Coin".
    name: isMainnet ? 'USD Coin' : 'USDC',
    version: '2',
    chainId,
    verifyingContract: usdcAddress as `0x${string}`
  } as const;

  const types = {
    TransferWithAuthorization: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' }
    ]
  } as const;

  const signatureHex = await buyerAccount.signTypedData({
    domain,
    types,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: buyerAccount.address,
      to: sellerAddress,
      value,
      validAfter: BigInt(validAfter),
      validBefore: BigInt(validBefore),
      nonce
    }
  });

  const parsedSig = parseSignature(signatureHex);

  return {
    from: buyerAccount.address,
    to: sellerAddress,
    value: value.toString(),
    validAfter,
    validBefore,
    nonce,
    v: Number(parsedSig.v ?? (parsedSig.yParity === 0 ? 27 : 28)),
    r: parsedSig.r,
    s: parsedSig.s
  };
}

export async function generateSignedHeaders(
  bodyString: string,
  apiKey: string,
  apiSecretKey: string
) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const idempotencyKey = crypto.randomUUID();
  const message = `${timestamp}.${idempotencyKey}.${bodyString}`;

  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(apiSecretKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const sigBuffer = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message));
  const signatureHex = Array.from(new Uint8Array(sigBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  return {
    'Content-Type': 'application/json',
    'X-Agent-API-Key': apiKey,
    'X-Timestamp': timestamp,
    'X-Signature': signatureHex,
    'X-Idempotency-Key': idempotencyKey
  };
}
