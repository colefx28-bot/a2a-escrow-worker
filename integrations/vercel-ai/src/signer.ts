// Buyer signing for Paylane deals — runs ONLY on the caller's machine.
//
// The buyer never sends a transaction and needs no ETH: it signs an EIP-712
// DealIntent (and, for held releases, a ReleaseApproval) off-chain, and the
// Paylane relayer submits. That signature is a payment authorization:
//
//   * NEVER hardcode a private key in code, prompts, or tool arguments.
//     The LLM must never see the key — tools take a signer object built by
//     the host application, outside the model's reach.
//   * privateKeySignerFromEnv() reads the key from an environment variable
//     on the user's own machine (default PAYLANE_PRIVATE_KEY). Use a
//     dedicated, low-balance buyer wallet: caps are 100 USDC/deal,
//     500 USDC/day.
//   * callbackSigner() delegates to any external signer (KMS, HSM, smart
//     account / ERC-1271 wallet): it receives the full EIP-712 typed data
//     and must return a 65-byte 0x signature.
//   * No signer configured = read/create-only tools; settle/release then
//     require a pre-signed signature passed explicitly by the host app.

import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import type { DealIntent, Hex } from './client.js';

export const DOMAIN_NAME = 'A2AEscrowMonopolyEngine';
export const DOMAIN_VERSION = '6';

export const DEAL_INTENT_TYPES = {
  DealIntent: [
    { name: 'buyer', type: 'address' },
    { name: 'provider', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expiry', type: 'uint64' },
    { name: 'mode', type: 'uint8' },
    { name: 'deliveryWindow', type: 'uint64' },
  ],
} as const;

export const RELEASE_APPROVAL_TYPES = {
  ReleaseApproval: [{ name: 'dealId', type: 'bytes32' }],
} as const;

export function escrowDomain(chainId: number, vaultAddress: Hex) {
  return {
    name: DOMAIN_NAME,
    version: DOMAIN_VERSION,
    chainId,
    verifyingContract: vaultAddress,
  } as const;
}

export function dealIntentTypedData(
  intent: DealIntent,
  chainId: number,
  vaultAddress: Hex,
) {
  return {
    domain: escrowDomain(chainId, vaultAddress),
    types: DEAL_INTENT_TYPES,
    primaryType: 'DealIntent' as const,
    message: {
      buyer: intent.buyer,
      provider: intent.provider,
      amount: BigInt(intent.amount),
      nonce: intent.nonce,
      expiry: BigInt(intent.expiry),
      mode: intent.mode,
      deliveryWindow: BigInt(intent.deliveryWindow ?? '0'),
    },
  };
}

export function releaseApprovalTypedData(
  onChainDealId: Hex,
  chainId: number,
  vaultAddress: Hex,
) {
  return {
    domain: escrowDomain(chainId, vaultAddress),
    types: RELEASE_APPROVAL_TYPES,
    primaryType: 'ReleaseApproval' as const,
    message: { dealId: onChainDealId },
  };
}

export type TypedData =
  | ReturnType<typeof dealIntentTypedData>
  | ReturnType<typeof releaseApprovalTypedData>;

/** Anything that can authorize Paylane payments for one buyer address. */
export interface PaylaneSigner {
  readonly address: Hex;
  signDealIntent(
    intent: DealIntent,
    chainId: number,
    vaultAddress: Hex,
  ): Promise<Hex>;
  signReleaseApproval(
    onChainDealId: Hex,
    chainId: number,
    vaultAddress: Hex,
  ): Promise<Hex>;
}

function normalizeSig(sig: string): Hex {
  const s = sig.startsWith('0x') ? sig : `0x${sig}`;
  if (s.length !== 132) {
    throw new Error('signer returned a signature that is not 65 bytes');
  }
  return s as Hex;
}

/**
 * Delegate signing to a host-provided callback:
 *   callback(typedData) -> 0x signature.
 * Use for KMS/HSM/smart accounts — the key never enters this process.
 */
export function callbackSigner(
  address: Hex,
  callback: (typedData: TypedData) => Promise<string> | string,
): PaylaneSigner {
  return {
    address,
    async signDealIntent(intent, chainId, vaultAddress) {
      return normalizeSig(
        await callback(dealIntentTypedData(intent, chainId, vaultAddress)),
      );
    },
    async signReleaseApproval(onChainDealId, chainId, vaultAddress) {
      return normalizeSig(
        await callback(
          releaseApprovalTypedData(onChainDealId, chainId, vaultAddress),
        ),
      );
    },
  };
}

/** Sign with a viem account (e.g. privateKeyToAccount). Host-app only. */
export function accountSigner(account: PrivateKeyAccount): PaylaneSigner {
  return {
    address: account.address,
    signDealIntent(intent, chainId, vaultAddress) {
      return account.signTypedData(
        dealIntentTypedData(intent, chainId, vaultAddress),
      );
    },
    signReleaseApproval(onChainDealId, chainId, vaultAddress) {
      return account.signTypedData(
        releaseApprovalTypedData(onChainDealId, chainId, vaultAddress),
      );
    },
  };
}

/**
 * Sign with a private key read from an environment variable on this
 * machine. The key is never logged or returned. For anything beyond a
 * capped, dedicated buyer wallet, prefer callbackSigner with a KMS/HSM.
 */
export function privateKeySignerFromEnv(
  envVar = 'PAYLANE_PRIVATE_KEY',
  env: Record<string, string | undefined> = process.env,
): PaylaneSigner {
  const key = env[envVar];
  if (!key) {
    throw new Error(
      `no private key: set ${envVar} in the environment of the machine ` +
        'running the agent (never hardcode it, never put it in a prompt)',
    );
  }
  const normalized = (key.startsWith('0x') ? key : `0x${key}`) as Hex;
  return accountSigner(privateKeyToAccount(normalized));
}
