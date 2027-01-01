// Paylane HTTP client — the transport layer under the Vercel AI tools.
//
// Mirrors the live worker API (Base mainnet, chainId 8453). This module
// holds NO keys and never signs; signing lives in signer.ts and only ever
// happens on the caller's machine.
//
// Endpoints (worker src/x402.ts + src/index.ts):
//   POST /deals                    create (payer/payee/amountRaw/expectedSchema)
//   GET  /deals/{dealId}           -> {status:"OK", deal:{...}}
//   POST /v2/x402/settle           {dealId, intent, signature, deliverablePayload}
//                                  -> {x402Status:"SETTLED"|"FUNDED_PENDING_RELEASE", txHash}
//   POST /deals/{dealId}/release   {deliverablePayload, releaseSignature}
//   POST /deals/{dealId}/refund    {} (permissionless, after expiry)
//   GET  /fees/quote, /health, /.well-known/agent.json,
//        /.well-known/agent-card.json, /.well-known/agent-registration.json

export const DEFAULT_WORKER_URL =
  'https://a2a-escrow-worker.colefarrar70.workers.dev';
export const CHAIN_MAINNET = 8453;
export const CHAIN_SEPOLIA = 84532;
export const VAULT_MAINNET = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d' as const;
export const VAULT_V2_MAINNET = '0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA' as const;
export const VAULT_SEPOLIA = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f' as const;
export const VAULT_V2_SEPOLIA = '0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb' as const;
export const USDC_MAINNET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
export const ERC8004_AGENT_ID = 1242894;

// Safety caps enforced by the worker (always on), mirrored client-side to
// fail fast with a clear error. The worker is the authority.
export const MAX_DEAL_USDC = 100;
export const DAILY_VOLUME_CAP_USDC = 500;
export const INSTANT_THRESHOLD_USDC = 25; // instant rejected at/above this

export const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
export const BYTES32_RE = /^0x[a-fA-F0-9]{64}$/;
export const SIGNATURE_RE = /^0x[a-fA-F0-9]{130}$/;

export type Hex = `0x${string}`;

export interface DealIntent {
  buyer: Hex;
  provider: Hex;
  /** Atomic USDC (6 decimals), decimal string. */
  amount: string;
  nonce: Hex;
  /** Unix seconds, decimal string. Funding deadline. */
  expiry: string;
  /** Signed settlement mode: 0 = instant, 1 = held. */
  mode: 0 | 1;
  /** Signed delivery window, seconds from funding; must match the deal's window. */
  deliveryWindow: string;
  referrer?: Hex;
}

export interface Deal {
  dealId: Hex;
  payer: string;
  payee: string;
  amountRaw: string;
  mode: 'instant' | 'held';
  status: string;
  expiresAt?: number;
  deliveryWindowSeconds?: number;
  onChainDealId?: Hex;
  referrer?: string;
  [k: string]: unknown;
}

export class PaylaneError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    super(`Paylane ${status}: ${JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
  get code(): string | undefined {
    if (this.body && typeof this.body === 'object') {
      const b = this.body as Record<string, unknown>;
      return (b.error as string) ?? (b.reason as string);
    }
    return undefined;
  }
}

/**
 * Exact decimal USDC -> atomic units (6 decimals) as a string.
 * Strings are preferred ("2.50"). More than 6 decimal places is an error,
 * never a silent rounding — money amounts must be exact.
 */
export function usdcToAtomic(amountUsdc: string | number): string {
  const s = String(amountUsdc).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`amountUsdc is not a valid positive decimal: ${amountUsdc}`);
  const frac = m[2] ?? '';
  if (frac.length > 6) {
    throw new Error('amountUsdc has more than 6 decimal places');
  }
  const atomic = BigInt(m[1]) * 1_000_000n + BigInt(frac.padEnd(6, '0') || '0');
  if (atomic === 0n) throw new Error('amountUsdc must be positive');
  return atomic.toString();
}

export type FetchFn = typeof fetch;

export interface PaylaneClientOptions {
  baseUrl?: string;
  chainId?: number;
  vaultAddress?: Hex;
  /** Injectable for tests / custom agents. Defaults to global fetch. */
  fetchFn?: FetchFn;
}

export class PaylaneClient {
  readonly baseUrl: string;
  readonly chainId: number;
  readonly vaultAddress: Hex;
  private readonly fetchFn: FetchFn;

  constructor(opts: PaylaneClientOptions = {}) {
    const baseUrl = opts.baseUrl ?? DEFAULT_WORKER_URL;
    // baseUrl decides where buyer signatures are sent — https only
    // (http loopback for local dev).
    const parsed = new URL(baseUrl);
    const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      throw new Error('baseUrl must be https:// (http:// only for loopback)');
    }
    if (parsed.username || parsed.password) {
      throw new Error('baseUrl must not carry credentials');
    }
    this.baseUrl = baseUrl.replace(/\/$/, '');
    const vault = opts.vaultAddress?.toLowerCase();
    const vaultIsSepolia =
      vault === VAULT_SEPOLIA.toLowerCase() || vault === VAULT_V2_SEPOLIA.toLowerCase();
    const vaultIsMainnet =
      vault === VAULT_MAINNET.toLowerCase() || vault === VAULT_V2_MAINNET.toLowerCase();
    this.chainId = opts.chainId ?? (vaultIsSepolia ? CHAIN_SEPOLIA : CHAIN_MAINNET);
    if (this.chainId !== CHAIN_MAINNET && this.chainId !== CHAIN_SEPOLIA) {
      throw new Error('chainId must be 8453 (Base) or 84532 (Base Sepolia)');
    }
    if (
      (this.chainId === CHAIN_MAINNET && vaultIsSepolia) ||
      (this.chainId === CHAIN_SEPOLIA && vaultIsMainnet)
    ) {
      throw new Error(
        'chainId/vaultAddress mismatch: Sepolia vaults pair with 84532, mainnet with 8453',
      );
    }
    this.vaultAddress =
      opts.vaultAddress ??
      ((this.chainId === CHAIN_SEPOLIA ? VAULT_SEPOLIA : VAULT_MAINNET) as Hex);
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async req(path: string, init?: RequestInit): Promise<any> {
    // 30s timeout on every call (caller signal wins). GETs are
    // idempotent: one retry on a network error or 502/503/504. POSTs
    // (create/settle/release/refund) are never auto-retried — replaying
    // a signature-bearing request must be a deliberate caller act.
    const isGet = !init?.method || init.method.toUpperCase() === 'GET';
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(`${this.baseUrl}${path}`, {
          ...init,
          headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
          signal: init?.signal ?? AbortSignal.timeout(30_000),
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
        throw new PaylaneError(res.status, body);
      }
      return body;
    }
  }

  health(): Promise<any> {
    return this.req('/health');
  }

  /** GET /.well-known/agent.json — full spec: vaults, fees, caps, signing. */
  discover(): Promise<any> {
    return this.req('/.well-known/agent.json');
  }

  agentCard(): Promise<any> {
    return this.req('/.well-known/agent-card.json');
  }

  /** ERC-8004 registration doc (agentId 1242894 on Base mainnet). */
  agentRegistration(): Promise<any> {
    return this.req('/.well-known/agent-registration.json');
  }

  registry(): Promise<any> {
    return this.req('/registry');
  }

  async createDeal(params: {
    payer: string;
    payee: string;
    expectedSchema: Record<string, unknown>;
    amountUsdc?: string | number;
    amountRaw?: string;
    mode?: 'instant' | 'held';
    expirySeconds?: number;
    taskType?: string;
    referrer?: string;
    milestones?: string[];
  }): Promise<any> {
    if (!ADDRESS_RE.test(params.payer)) {
      throw new Error('payer must be a 0x-prefixed 20-byte address');
    }
    if (!ADDRESS_RE.test(params.payee)) {
      throw new Error('payee must be a 0x-prefixed 20-byte address');
    }
    if (params.payer.toLowerCase() === params.payee.toLowerCase()) {
      throw new Error('payer and payee must differ');
    }
    if (
      !params.expectedSchema ||
      typeof params.expectedSchema !== 'object' ||
      Object.keys(params.expectedSchema).length === 0
    ) {
      throw new Error('expectedSchema must be a non-empty JSON Schema object');
    }
    const amountRaw =
      params.amountRaw ??
      (params.amountUsdc !== undefined
        ? usdcToAtomic(params.amountUsdc)
        : undefined);
    if (!amountRaw || !/^\d+$/.test(amountRaw) || BigInt(amountRaw) === 0n) {
      throw new Error('createDeal needs a positive amountUsdc or amountRaw');
    }
    const amount = Number(BigInt(amountRaw)) / 1_000_000;
    if (amount > MAX_DEAL_USDC) {
      throw new Error(
        `amount ${amount} USDC exceeds the ${MAX_DEAL_USDC} USDC per-deal cap ` +
          `(daily cap ${DAILY_VOLUME_CAP_USDC} USDC; caps stay until external audit)`,
      );
    }
    if (params.mode === 'instant' && amount >= INSTANT_THRESHOLD_USDC) {
      throw new Error(
        'instant mode is not available at or above 25 USDC ' +
          '(worker: INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD); use held',
      );
    }
    if (params.milestones?.length && params.mode === 'instant') {
      throw new Error('milestones require held mode (worker: MILESTONES_REQUIRE_HELD_MODE)');
    }
    const body: Record<string, unknown> = {
      payer: params.payer,
      payee: params.payee,
      amountRaw,
      expectedSchema: params.expectedSchema,
    };
    if (params.mode) body.mode = params.mode;
    if (params.expirySeconds !== undefined) body.expirySeconds = params.expirySeconds;
    if (params.taskType) body.taskType = params.taskType;
    if (params.referrer) body.referrer = params.referrer;
    if (params.milestones) body.milestones = params.milestones;
    return this.req('/deals', { method: 'POST', body: JSON.stringify(body) });
  }

  async getDeal(dealId: string): Promise<Deal> {
    const res = await this.req(`/deals/${encodeURIComponent(dealId)}`);
    return (res.deal ?? res) as Deal;
  }

  randomNonce(): Hex {
    const b = new Uint8Array(32);
    crypto.getRandomValues(b);
    return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}` as Hex;
  }

  /**
   * The exact DealIntent the buyer signs (EIP-712, vault domain).
   * Mode is signed: 0 = instant, 1 = held. Expiry defaults to the deal's
   * expiresAt; deliveryWindow must match the deal's window (D5).
   */
  buildDealIntent(
    deal: Deal,
    opts: { nonce?: Hex; expiry?: number; deliveryWindowSeconds?: number } = {},
  ): DealIntent {
    const now = Math.floor(Date.now() / 1000);
    return {
      buyer: deal.payer.toLowerCase() as Hex,
      provider: deal.payee.toLowerCase() as Hex,
      amount: String(deal.amountRaw),
      // The worker requires nonce === dealId (ties the signature to this deal).
      nonce: opts.nonce ?? (deal.dealId as Hex),
      expiry: String(opts.expiry ?? deal.expiresAt ?? now + 3600),
      mode: deal.mode === 'held' ? 1 : 0,
      deliveryWindow: String(
        opts.deliveryWindowSeconds ?? deal.deliveryWindowSeconds ?? (deal.mode === 'held' ? 86400 : 3600),
      ),
      ...(deal.referrer ? { referrer: deal.referrer as Hex } : {}),
    };
  }

  /** POST /v2/x402/settle. Instant: validates, then pays. Held: funds vault. */
  settle(
    dealId: string,
    intent: DealIntent,
    signature: string,
    deliverablePayload?: unknown,
  ): Promise<any> {
    if (!SIGNATURE_RE.test(signature)) {
      throw new Error('signature must be a 65-byte 0x hex EIP-712 signature');
    }
    return this.req('/v2/x402/settle', {
      method: 'POST',
      body: JSON.stringify({ dealId, intent, signature, deliverablePayload }),
    });
  }

  /**
   * POST /deals/{id}/release — held deals only. Requires the buyer's
   * EIP-712 ReleaseApproval; without it the worker 401s
   * (RELEASE_BUYER_SIGNATURE_REQUIRED) so a provider can't self-release.
   */
  release(
    dealId: string,
    deliverablePayload: unknown,
    releaseSignature?: string,
  ): Promise<any> {
    if (releaseSignature && !SIGNATURE_RE.test(releaseSignature)) {
      throw new Error('releaseSignature must be a 65-byte 0x hex signature');
    }
    return this.req(`/deals/${encodeURIComponent(dealId)}/release`, {
      method: 'POST',
      body: JSON.stringify({
        deliverablePayload,
        ...(releaseSignature ? { releaseSignature } : {}),
      }),
    });
  }

  /** POST /deals/{id}/refund — permissionless after expiry, zero fee. */
  refund(dealId: string): Promise<any> {
    return this.req(`/deals/${encodeURIComponent(dealId)}/refund`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  quoteFees(params: {
    amountRaw: string;
    held?: boolean;
    buyer?: string;
    referrer?: string;
  }): Promise<any> {
    if (!/^\d+$/.test(params.amountRaw) || BigInt(params.amountRaw) === 0n) {
      throw new Error('amountRaw must be a positive atomic integer string');
    }
    const q = new URLSearchParams({
      amount: params.amountRaw,
      held: String(params.held ?? false),
      ...(params.buyer ? { buyer: params.buyer } : {}),
      ...(params.referrer ? { referrer: params.referrer } : {}),
    });
    return this.req(`/fees/quote?${q}`);
  }

  listServices(params: { limit?: number; cursor?: string } = {}): Promise<any> {
    const q = new URLSearchParams({
      ...(params.limit !== undefined ? { limit: String(params.limit) } : {}),
      ...(params.cursor ? { cursor: params.cursor } : {}),
    });
    const qs = q.toString();
    return this.req(`/services${qs ? `?${qs}` : ''}`);
  }
}
