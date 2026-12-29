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
// All paths now go through a viem `fallback` transport over an ordered
// endpoint list with a short per-attempt timeout and no same-endpoint
// retries: a hanging endpoint costs one timeout, then the next endpoint
// answers. If EVERY endpoint fails the call still throws — fail closed,
// never silently proceed (health reports RPC_UNAVAILABLE, relayer
// refuses, exactly as before).
//
// Endpoint order = observed latency from the VM on 2026-12-27
// (eth_chainId + eth_getCode on the mainnet vault, 3 rounds each):
// publicnode ~70-690 ms, drpc ~245-311 ms steady, 1rpc ~143-1111 ms.
// Rejected in the same probe: blastapi (timeouts / compute-unit limit),
// meowrpc (timeout + bad getCode), tenderly gateway (rate limit on
// getCode). mainnet.base.org is fast from the VM but unreachable from
// Workers egress, so it stays LAST as a harmless final fallback.
//
// Env: BASE_RPC_URL overrides the primary endpoint (it is tried first,
// the built-in list for its chain family follows); VAULT_ADDRESS picks
// the chain when BASE_RPC_URL is unset. Both optional — unset means
// Sepolia.
import { createPublicClient, fallback, http, type Address, type Chain, type PublicClient, type Transport } from 'viem';
import { base, baseSepolia } from 'viem/chains';

export const SEPOLIA_RPC_URLS = ['https://sepolia.base.org'];
export const MAINNET_RPC_URLS = [
  // drpc first (2026-12-28 live desk test): publicnode estimateGas
  // timed out / HTTP-errored from Workers egress, misread as revert.
  'https://base.drpc.org',
  'https://1rpc.io/base',
  'https://base-rpc.publicnode.com',
  // Last: unreachable from Cloudflare Workers egress (2026-12-27), but
  // harmless as a final fallback if that ever changes.
  'https://mainnet.base.org'
];
export const SEPOLIA_RPC_URL = SEPOLIA_RPC_URLS[0];
export const MAINNET_RPC_URL = MAINNET_RPC_URLS[0];

/** Per-attempt timeout for read calls. A dead endpoint must cost
 *  seconds, not the old 8 s timeout x viem's 3 default retries. */
export const RPC_READ_ATTEMPT_TIMEOUT_MS = 4000;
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

export interface RpcEnv {
  VAULT_ADDRESS?: Address | string;
  BASE_RPC_URL?: string;
}

/** Chain for a vault address: a known Sepolia vault => baseSepolia,
 *  any OTHER explicit address => base (a mainnet vault), NO address
 *  at all => baseSepolia. An absent vault must never silently route
 *  to mainnet: unknown means Sepolia. */
export function chainForVault(vaultAddress?: Address | string) {
  if (vaultAddress === undefined) return baseSepolia;
  const v = vaultAddress.toLowerCase();
  return v === V1_SEPOLIA_VAULT.toLowerCase() || v === V2_SEPOLIA_VAULT.toLowerCase()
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
  if (env.BASE_RPC_URL) {
    return rpcUrlsForChain(!env.BASE_RPC_URL.includes('sepolia'), env.BASE_RPC_URL);
  }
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

/**
 * Failover transport over the given endpoints, tried in order.
 * retryCount 0 both per-endpoint and for the fallback as a whole:
 * a failing endpoint is abandoned for the next one immediately
 * instead of being retried in place. viem's default shouldThrow
 * still applies, so deterministic errors (contract revert, rejected
 * tx) throw immediately without walking the list. If every endpoint
 * fails, the last error throws — callers fail closed.
 */
export function failoverTransport(
  urls: string[],
  attemptTimeoutMs: number = RPC_READ_ATTEMPT_TIMEOUT_MS
): Transport {
  return fallback(
    urls.map((url) => http(url, { timeout: attemptTimeoutMs, retryCount: 2, retryDelay: 500 })),
    { retryCount: 0, rank: false }
  );
}

/**
 * Public client for this env. The chain ALWAYS follows the endpoint
 * actually used: when BASE_RPC_URL is set explicitly it decides the
 * chain (sepolia in the URL => baseSepolia, else base); otherwise the
 * chain follows the vault address and the URL follows the chain.
 * A mismatched chain+endpoint pair (Sepolia chain on a mainnet RPC) is
 * never constructed.
 */
export function publicClientForEnv(env: RpcEnv): PublicClient {
  // `chain` is typed as the abstract Chain (not base | baseSepolia) so
  // createPublicClient returns the generic PublicClient type — the two
  // concrete chain clients are not mutually assignable (viem's OP-stack
  // block types differ) and a union return type fails tsc (TS2719).
  let chain: Chain;
  if (env.BASE_RPC_URL) {
    chain = env.BASE_RPC_URL.includes('sepolia') ? baseSepolia : base;
  } else {
    chain = chainForVault(env.VAULT_ADDRESS);
  }
  return createPublicClient({ chain, transport: failoverTransport(rpcUrlsForEnv(env)) });
}
