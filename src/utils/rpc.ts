// Shared read-client construction for the worker's background paths
// (cron sweep, reconcile). v1-only: the live vault is on Base Sepolia.
//
// RULE (2026-11-10): the DEFAULT read chain is Sepolia. Mainnet is only
// used when the deployment says so — either the configured VAULT_ADDRESS
// is not the Sepolia v1 vault, or BASE_RPC_URL explicitly points at a
// mainnet endpoint. Never hardcode a mainnet RPC in a background path
// again: the old cron.ts / reconcile.ts did exactly that, so a Sepolia
// refund sweep would have read mainnet state (wrong chain, wrong deals
// — silent no-op at best, wrong refunds at worst).
//
// RPC FAILOVER (2026-12-27): a single public endpoint is a single point
// of flakiness. Live /health on mainnet intermittently reported
// RPC_UNAVAILABLE (~10 s responses, sometimes after rpcChainId had
// already succeeded) because every health/relayer/deal call went to
// base-rpc.publicnode.com alone, which is slow/unreliable from
// Cloudflare Workers egress even though it answers fine from elsewhere.
// Every call now goes through failoverTransport below: an ordered list,
// ONE short attempt per endpoint, and a cooldown so an endpoint that just
// refused (HTTP 429) or hung is tried last for a while. If every endpoint
// fails the call throws: fail closed, never silently proceed.
//
// Do not retry the same endpoint in place (2026-12-28): 3 tries x 4 s on a
// rate-limited primary outlasted the 10 s health budget, so the healthy
// second endpoint was never reached.
//
// Public endpoints limit by caller IP, and Workers share egress IPs with
// everyone else, so a dedicated endpoint is the real fix. Order used:
//   BASE_RPC_SECRET_URL  dedicated endpoint, may contain an API key; set it
//                        with `wrangler secret put`, never in a config file
//   BASE_RPC_URL         plain var, public endpoints only
//   built-in list        for the same chain family
// The configured URL's family ('sepolia' in it, or not) picks the chain.
import { createPublicClient, createTransport, http, shouldThrow, type Address, type Chain, type PublicClient, type Transport } from 'viem';
import { base, baseSepolia } from 'viem/chains';

export const SEPOLIA_RPC_URLS = ['https://sepolia.base.org'];
export const MAINNET_RPC_URLS = [
  'https://base-rpc.publicnode.com',
  'https://base.drpc.org',
  'https://base-mainnet.public.blastapi.io',
  'https://mainnet.base.org', // was unreachable from Workers egress 2026-12-27
  'https://1rpc.io/base' // often over quota; answers 410 to eth_estimateGas
];
export const SEPOLIA_RPC_URL = SEPOLIA_RPC_URLS[0];
export const MAINNET_RPC_URL = MAINNET_RPC_URLS[0];

/** Per-attempt timeout for read calls. A dead endpoint must cost
 *  seconds, not the old 8 s timeout x viem's 3 default retries. */
export const RPC_READ_ATTEMPT_TIMEOUT_MS = 2000;
/** Per-attempt timeout for write (relayer/eip3009 submission) calls.
 *  Longer than reads: if eth_sendRawTransaction was accepted but the
 *  response hangs, failover resubmits the same signed tx to the next
 *  endpoint, which errors "already known" — a longer window makes
 *  that ambiguity rarer. (Same-tx resubmission already happened under
 *  the old single-endpoint transport via viem's default retries, and
 *  the relayer resyncs its nonce on any submission error.) */
export const RPC_WRITE_ATTEMPT_TIMEOUT_MS = 10000;

// Live vaults. Same constants as RelayerQueue.ts — the chain is
// picked from the vault address in both places so the writer and the
// reader can never disagree about which chain they are on.
export const V1_SEPOLIA_VAULT = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f';
export const V2_SEPOLIA_VAULT = '0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb';
export const V1_MAINNET_VAULT = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
export const V2_MAINNET_VAULT = '0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA';
// EscrowVaultGuarded, Base Sepolia only (2027-01-01): operator-only
// submission, buyer-signed release. Keep in sync with RelayerQueue.ts.
export const GUARDED_SEPOLIA_VAULT = '0xe8bF615ebfD714c3D3CA7eef2c2dFD730F26E641';

export interface RpcEnv {
  /** Vault of deals recorded before vaultAddress was stamped on them. */
  LEGACY_VAULT_ADDRESS?: Address | string;
  VAULT_ADDRESS?: Address | string;
  BASE_RPC_URL?: string;
  BASE_RPC_SECRET_URL?: string;
}

/** The operator's endpoint: the dedicated secret one when it is a usable
 *  URL, else the plain var. */
export function configuredRpcUrl(env: RpcEnv): string | undefined {
  return isRpcUrl(env.BASE_RPC_SECRET_URL) ? env.BASE_RPC_SECRET_URL!.trim() : env.BASE_RPC_URL;
}
/** False for a set-but-unusable value, e.g. a bare API key. */
export function isRpcUrl(value: string | undefined): boolean {
  return !!value && /^https:\/\/[^\s]+$/.test(value.trim());
}

/** Chain for a vault address: a known Sepolia vault => baseSepolia,
 *  any OTHER explicit address => base (a mainnet vault), NO address
 *  at all => baseSepolia. An absent vault must never silently route
 *  to mainnet: unknown means Sepolia. */
export function chainForVault(vaultAddress?: Address | string) {
  if (vaultAddress === undefined) return baseSepolia;
  const v = vaultAddress.toLowerCase();
  return v === V1_SEPOLIA_VAULT.toLowerCase() || v === V2_SEPOLIA_VAULT.toLowerCase() || v === GUARDED_SEPOLIA_VAULT.toLowerCase()
    ? baseSepolia
    : base;
}

/**
 * Ordered failover endpoint list for a chain. An explicitly configured
 * URL is tried first; the built-in list for that chain follows it
 * (deduplicated). The configured URL never widens the chain: callers
 * classify it by family ('sepolia' in the URL => Sepolia, else
 * mainnet) before calling, so a Sepolia URL can never gain mainnet
 * fallbacks or vice versa.
 */
export function rpcUrlsForChain(isMainnet: boolean, configuredUrl?: string): string[] {
  const builtIn = isMainnet ? MAINNET_RPC_URLS : SEPOLIA_RPC_URLS;
  if (!configuredUrl) return [...builtIn];
  return [configuredUrl, ...builtIn.filter((u) => u !== configuredUrl)];
}

/**
 * Ordered failover endpoint list for this env. Explicit BASE_RPC_URL
 * is primary (its family decides the chain, as before); otherwise the
 * list follows the vault's chain; with neither set, Sepolia.
 */
export function rpcUrlsForEnv(env: RpcEnv): string[] {
  const configured = configuredRpcUrl(env);
  if (configured) return rpcUrlsForChain(!configured.includes('sepolia'), configured);
  const chain = chainForVault(env.VAULT_ADDRESS);
  return rpcUrlsForChain(chain.id === base.id);
}

/**
 * Primary RPC URL for this env (first failover endpoint). Kept for
 * callers that only need a display/config value.
 */
export function rpcUrlForEnv(env: RpcEnv): string {
  return rpcUrlsForEnv(env)[0];
}

const COOLDOWN_MS = 30_000;
interface EndpointState { failedAt: number; reason: string }
/** Per isolate. An endpoint here failed recently and is tried last. */
const failing = new Map<string, EndpointState>();

function reasonOf(err: any): string {
  if (typeof err?.status === 'number') return `HTTP_${err.status}`;
  return err?.name === 'TimeoutError' ? 'TIMEOUT' : 'ERROR';
}
/** Last known state per endpoint, for /health. Never includes messages:
 *  they can carry the full URL. */
export function endpointState(url: string): string {
  const s = failing.get(url);
  return s && Date.now() - s.failedAt < COOLDOWN_MS ? s.reason : 'ok';
}

/**
 * Failover transport: endpoints in order, those that failed in the last
 * 30 s last. One attempt each, then (reads only) one more round, since a
 * 429 is often gone a moment later. Deterministic errors (a contract
 * revert, a rejected tx) throw at once without walking the list. A signed
 * transaction gets a single round: the relayer resolves ambiguity by hash.
 */
export function failoverTransport(
  urls: string[],
  attemptTimeoutMs: number = RPC_READ_ATTEMPT_TIMEOUT_MS
): Transport {
  return (config) => {
    const endpoints = urls.map((url) => ({
      url,
      transport: http(url, { timeout: attemptTimeoutMs, retryCount: 0 })({ ...config, retryCount: 0 })
    }));
    return createTransport({
      key: 'paylane-failover',
      name: 'Paylane RPC failover',
      type: 'failover',
      retryCount: 0,
      async request(args: any) {
        const rounds = args.method === 'eth_sendRawTransaction' ? 1 : 2;
        let lastError: unknown;
        for (let round = 0; round < rounds; round++) {
          if (round > 0) await new Promise((r) => setTimeout(r, 250));
          const cooling = (e: { url: string }) => (endpointState(e.url) === 'ok' ? 0 : 1);
          for (const e of [...endpoints].sort((x, y) => cooling(x) - cooling(y))) {
            try {
              const result = await e.transport.request(args);
              failing.delete(e.url);
              return result as any;
            } catch (err: any) {
              if (shouldThrow(err)) throw err;
              lastError = err;
              failing.set(e.url, { failedAt: Date.now(), reason: reasonOf(err) });
            }
          }
        }
        throw lastError;
      }
    });
  };
}

/**
 * Public client for this env. The chain ALWAYS follows the endpoint
 * actually used: when BASE_RPC_URL is set explicitly it decides the
 * chain (sepolia in the URL => baseSepolia, else base); otherwise the
 * chain follows the vault address and the URL follows the chain.
 * A mismatched chain+endpoint pair (Sepolia chain on a mainnet RPC) is
 * never constructed.
 */
/** Read client for a SPECIFIC vault address (the chain follows the
 *  vault, not the worker's configured env): per-deal reads — e.g. the
 *  release-retry receipt check — must read the chain the DEAL funded
 *  on, which is not necessarily the chain of the currently configured
 *  vault. Built-in endpoints for that chain only; a configured URL is
 *  deliberately not consulted (it belongs to the configured vault). */
export function publicClientForVault(vaultAddress: Address | string): PublicClient {
  const chain: Chain = chainForVault(vaultAddress);
  const isMainnet = chain.id === base.id;
  return createPublicClient({
    chain,
    transport: failoverTransport(rpcUrlsForChain(isMainnet), RPC_READ_ATTEMPT_TIMEOUT_MS)
  });
}

/** The vault a deal lives on, from its STORED record — never from a
 *  request, never from today's VAULT_ADDRESS. Records created before
 *  stamping carry no vaultAddress. They belong to whichever vault was
 *  configured back then, so set LEGACY_VAULT_ADDRESS to that vault in the
 *  same deploy that changes VAULT_ADDRESS; until then they fall back to
 *  VAULT_ADDRESS, which is still the right one. */
export function storedVaultAddress(deal: any, env: RpcEnv): string {
  return (typeof deal?.vaultAddress === 'string' && deal.vaultAddress) || env.LEGACY_VAULT_ADDRESS || (env.VAULT_ADDRESS as string);
}

/** `env` as seen by ONE deal: VAULT_ADDRESS is the deal's own vault. Use it
 *  for every chain read or permit about an existing deal. Configured RPC
 *  endpoints are kept only when that vault is on the same chain as the
 *  configured one; otherwise the built-in endpoints for its chain apply. */
export function envForDeal<E extends RpcEnv>(env: E, deal: any): E {
  const vault = storedVaultAddress(deal, env);
  if (!vault || vault.toLowerCase() === String(env.VAULT_ADDRESS ?? '').toLowerCase()) return env;
  const scoped: E = { ...env, VAULT_ADDRESS: vault };
  if (chainForVault(vault).id !== chainForVault(env.VAULT_ADDRESS).id) {
    delete (scoped as RpcEnv).BASE_RPC_URL;
    delete (scoped as RpcEnv).BASE_RPC_SECRET_URL;
  }
  return scoped;
}

export function publicClientForEnv(env: RpcEnv): PublicClient {
  // `chain` is typed as the abstract Chain (not base | baseSepolia) so
  // createPublicClient returns the generic PublicClient type — the two
  // concrete chain clients are not mutually assignable (viem's OP-stack
  // block types differ) and a union return type fails tsc (TS2719).
  let chain: Chain;
  const configured = configuredRpcUrl(env);
  if (configured) {
    chain = configured.includes('sepolia') ? baseSepolia : base;
  } else {
    chain = chainForVault(env.VAULT_ADDRESS);
  }
  return createPublicClient({ chain, transport: failoverTransport(rpcUrlsForEnv(env)) });
}
