// paylane-vercel-ai — Vercel AI SDK tools for Paylane escrow.
//
// Live on Base mainnet (chainId 8453), caps 100 USDC/deal and 500 USDC/day,
// NOT externally audited. Fees: instant 1.5% flat; held 2% under 100 USDC,
// 1.5% at/above; refunds free, full principal.

export { paylaneTools, type PaylaneTools, type PaylaneToolsOptions } from './tools.js';
export {
  PaylaneClient,
  PaylaneError,
  usdcToAtomic,
  DEFAULT_WORKER_URL,
  CHAIN_MAINNET,
  CHAIN_SEPOLIA,
  VAULT_MAINNET,
  VAULT_SEPOLIA,
  USDC_MAINNET,
  ERC8004_AGENT_ID,
  MAX_DEAL_USDC,
  DAILY_VOLUME_CAP_USDC,
  type Deal,
  type DealIntent,
  type Hex,
  type PaylaneClientOptions,
} from './client.js';
export {
  accountSigner,
  callbackSigner,
  privateKeySignerFromEnv,
  dealIntentTypedData,
  releaseApprovalTypedData,
  escrowDomain,
  DEAL_INTENT_TYPES,
  RELEASE_APPROVAL_TYPES,
  type PaylaneSigner,
  type TypedData,
} from './signer.js';
