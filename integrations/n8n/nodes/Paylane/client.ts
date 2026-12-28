/**
 * Paylane HTTP client for the n8n node.
 *
 * Auth: none. The Paylane worker API is keyless — creating a deal returns
 * the exact EIP-712 typed data for the buyer to sign off-platform. This
 * client never sees or holds a private key, so it can create deals and
 * read state/receipts, but it cannot settle or release (those need the
 * buyer's signature, produced wherever the buyer keeps their key).
 *
 * Production worker settles Base mainnet only (chain 8453, caps
 * 100 USDC/deal, 500 USDC/day, not externally audited). For the Sepolia
 * sandbox, point baseUrl at a worker you run yourself — there is no
 * hosted Paylane testnet endpoint. See https://pay-lane.com/#sandbox
 */

export const DEFAULT_BASE_URL =
  'https://a2a-escrow-worker.colefarrar70.workers.dev';

export type FetchFn = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

export interface CreateDealInput {
  payer: string;
  payee: string;
  /** Atomic USDC string, 6 decimals (1 USDC = "1000000"). */
  amountRaw: string;
  expectedSchema: unknown;
  mode?: 'instant' | 'held';
  expirySeconds?: number;
  taskType?: string;
}

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

/** Convert a USDC decimal amount (e.g. 1.5) to atomic units ("1500000"). */
export function usdcToRaw(amountUsdc: number | string): string {
  const text = String(amountUsdc).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(text)) {
    throw new Error(
      `Invalid USDC amount "${text}": expected a positive number with at most 6 decimal places`,
    );
  }
  const [whole, frac = ''] = text.split('.');
  const raw = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0') || '0');
  if (raw === 0n) throw new Error('Invalid USDC amount: must be greater than 0');
  return raw.toString();
}

export class PaylaneClient {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchFn;

  constructor(baseUrl: string = DEFAULT_BASE_URL, fetchFn?: FetchFn) {
    // baseUrl decides where deal terms come from — https only
    // (http loopback for a self-hosted Sepolia sandbox worker).
    const parsed = new URL(baseUrl);
    const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      throw new Error('baseUrl must be https:// (http:// only for loopback)');
    }
    if (parsed.username || parsed.password) {
      throw new Error('baseUrl must not carry credentials');
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchFn =
      fetchFn ?? ((url, init) => fetch(url, init) as ReturnType<FetchFn>);
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    // 30s timeout per attempt. GETs are idempotent: one retry on a
    // network error or 502/503/504. POST /deals is never auto-retried.
    for (let attempt = 0; ; attempt++) {
      let res: Awaited<ReturnType<FetchFn>>;
      try {
        res = await this.fetchFn(`${this.baseUrl}${path}`, {
          method,
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        if (method === 'GET' && attempt === 0) {
          await new Promise((r) => setTimeout(r, 250)); continue;
        }
        throw e;
      }
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status < 200 || res.status >= 300) {
        if (method === 'GET' && attempt === 0 && [502, 503, 504].includes(res.status)) {
          await new Promise((r) => setTimeout(r, 250)); continue;
        }
        const code = typeof data.error === 'string' ? data.error : 'UNKNOWN_ERROR';
        const detail = typeof data.detail === 'string' ? `: ${data.detail}` : '';
        throw new Error(`Paylane ${method} ${path} failed (${res.status} ${code})${detail}`);
      }
      return data;
    }
  }

  /** POST /deals — returns dealId + typed data for the buyer to sign. */
  async createDeal(input: CreateDealInput): Promise<Record<string, unknown>> {
    if (!ADDRESS_RE.test(input.payer)) throw new Error(`Invalid payer address: ${input.payer}`);
    if (!ADDRESS_RE.test(input.payee)) throw new Error(`Invalid payee address: ${input.payee}`);
    if (!/^\d+$/.test(input.amountRaw) || BigInt(input.amountRaw) === 0n) {
      throw new Error('amountRaw must be a positive atomic-USDC integer string');
    }
    if (input.payer.toLowerCase() === input.payee.toLowerCase()) {
      throw new Error('payer and payee must differ');
    }
    if (typeof input.expectedSchema !== 'object' || input.expectedSchema === null ||
        Array.isArray(input.expectedSchema) || Object.keys(input.expectedSchema).length === 0) {
      throw new Error('expectedSchema must be a non-empty JSON Schema object');
    }
    if (input.mode !== undefined && input.mode !== 'instant' && input.mode !== 'held') {
      throw new Error('mode must be "instant" or "held"');
    }
    if (input.expirySeconds !== undefined &&
        (!Number.isInteger(input.expirySeconds) || input.expirySeconds <= 0)) {
      throw new Error('expirySeconds must be a positive integer');
    }
    const body: Record<string, unknown> = {
      payer: input.payer,
      payee: input.payee,
      amountRaw: input.amountRaw,
      expectedSchema: input.expectedSchema,
    };
    if (input.mode) body.mode = input.mode;
    if (input.expirySeconds !== undefined) body.expirySeconds = input.expirySeconds;
    if (input.taskType) body.taskType = input.taskType;
    return this.request('POST', '/deals', body);
  }

  /** GET /deals/:id/receipt — 409 until the deal settles/releases. */
  async getReceipt(dealId: string): Promise<Record<string, unknown>> {
    if (!dealId) throw new Error('dealId is required');
    return this.request('GET', `/deals/${encodeURIComponent(dealId)}/receipt`);
  }

  /** GET /deals/:id */
  async getDeal(dealId: string): Promise<Record<string, unknown>> {
    if (!dealId) throw new Error('dealId is required');
    return this.request('GET', `/deals/${encodeURIComponent(dealId)}`);
  }

  /** GET /fees/quote?amount=<atomic>&held=<bool> */
  async quoteFees(amountRaw: string, held: boolean): Promise<Record<string, unknown>> {
    if (!/^\d+$/.test(amountRaw) || BigInt(amountRaw) === 0n) {
      throw new Error('amountRaw must be a positive atomic-USDC integer string');
    }
    return this.request(
      'GET',
      `/fees/quote?amount=${encodeURIComponent(amountRaw)}&held=${held ? 'true' : 'false'}`,
    );
  }

  /** GET /health — assert ready === true, not just HTTP 200. */
  async health(): Promise<Record<string, unknown>> {
    return this.request('GET', '/health');
  }
}
