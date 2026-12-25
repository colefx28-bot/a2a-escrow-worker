// Shared read-client construction for the worker's background paths
// (cron sweep, reconcile). v1-only: the live vault is on Base Sepolia.
//
// RULE (2026-11-10): the DEFAULT read chain is Sepolia. Mainnet is only
// used when the deployment says so — either the configured VAULT_ADDRESS
// is not the Sepolia v1 vault, or BASE_RPC_URL explicitly points at a
// mainnet endpoint. Never hardcode https://mainnet.base.org again: the
// old cron.ts / reconcile.ts did exactly that, so a Sepolia refund sweep
// would have read mainnet state (wrong chain, wrong deals — silent no-op
// at best, wrong refunds at worst).
//
// Env: BASE_RPC_URL overrides the endpoint; VAULT_ADDRESS picks the
// chain when BASE_RPC_URL is unset. Both optional — unset means Sepolia.
import { createPublicClient, http, type Address, type Chain, type PublicClient } from 'viem';
import { base, baseSepolia } from 'viem/chains';

export const SEPOLIA_RPC_URL = 'https://sepolia.base.org';
export const MAINNET_RPC_URL = 'https://mainnet.base.org';

// Live v1 vault (Sepolia). Same constant as RelayerQueue.ts — the chain
// is picked from the vault address in both places so the writer and the
// reader can never disagree about which chain they are on.
export const V1_SEPOLIA_VAULT = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f';

export interface RpcEnv {
  VAULT_ADDRESS?: Address | string;
  BASE_RPC_URL?: string;
}

/** Chain for a vault address: the Sepolia v1 vault => baseSepolia, any
 *  OTHER explicit address => base (a mainnet vault), NO address at all
 *  => baseSepolia. An absent vault must never silently route to mainnet:
 *  the live system is Sepolia, so unknown means Sepolia. */
export function chainForVault(vaultAddress?: Address | string) {
  if (vaultAddress === undefined) return baseSepolia;
  return vaultAddress.toLowerCase() === V1_SEPOLIA_VAULT.toLowerCase()
    ? baseSepolia
    : base;
}

/**
 * RPC URL for this env. Explicit BASE_RPC_URL wins; otherwise the URL
 * follows the vault's chain; with neither set, Sepolia (the live default).
 */
export function rpcUrlForEnv(env: RpcEnv): string {
  if (env.BASE_RPC_URL) return env.BASE_RPC_URL;
  const chain = chainForVault(env.VAULT_ADDRESS);
  return chain.id === baseSepolia.id ? SEPOLIA_RPC_URL : MAINNET_RPC_URL;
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
  let rpcUrl: string;
  if (env.BASE_RPC_URL) {
    rpcUrl = env.BASE_RPC_URL;
    chain = rpcUrl.includes('sepolia') ? baseSepolia : base;
  } else {
    chain = chainForVault(env.VAULT_ADDRESS);
    rpcUrl = chain.id === baseSepolia.id ? SEPOLIA_RPC_URL : MAINNET_RPC_URL;
  }
  return createPublicClient({ chain, transport: http(rpcUrl) });
}
