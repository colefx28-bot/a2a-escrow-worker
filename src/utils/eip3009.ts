import { createWalletClient, parseAbi } from 'viem';
import { baseSepolia, base } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { EIP3009Authorization, Env } from '../types';
import { configuredRpcUrl, failoverTransport, rpcUrlsForChain, RPC_WRITE_ATTEMPT_TIMEOUT_MS } from './rpc';
import { builderCodeAttributionEnabled, erc8021Suffix } from './builderCode';

const USDC_ABI = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external'
]);

const USDC_BASE_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

export async function submitEIP3009Relay(
  auth: EIP3009Authorization,
  env: Env,
  isMainnet = false
): Promise<string> {
  if (env.MOCK_MODE === 'true') {
    return `0x_MOCK_TX_${crypto.randomUUID().replace(/-/g, '')}`;
  }

  if (!env.RELAYER_PRIVATE_KEY || !env.RELAYER_PRIVATE_KEY.startsWith('0x')) {
    throw new Error('RELAYER_PRIVATE_KEY not bound or invalid — refusing to process live settlement');
  }

  const account = privateKeyToAccount(env.RELAYER_PRIVATE_KEY as `0x${string}`);
  const targetChain = isMainnet ? base : baseSepolia;
  // Chain/transport consistency, fail closed (2026-12-23): the transport
  // previously defaulted to the Sepolia RPC regardless of isMainnet, and
  // a BASE_RPC_URL pointing at the other chain's endpoint would be used
  // verbatim — a mainnet settlement built for chain 8453 would be thrown
  // at a testnet endpoint (and vice versa). Mirror the family heuristic
  // in utils/rpc.ts (URL contains 'sepolia' => Sepolia, else mainnet):
  // a configured URL whose family contradicts the target chain is a
  // misconfiguration, not something to silently submit through.
  const rpcUrl = configuredRpcUrl(env);
  if (rpcUrl) {
    const urlIsSepolia = rpcUrl.includes('sepolia');
    if (urlIsSepolia === isMainnet) {
      throw new Error(
        `BASE_RPC_URL chain mismatch: URL looks ${urlIsSepolia ? 'Sepolia' : 'mainnet'} but this settlement targets ${isMainnet ? 'mainnet' : 'Sepolia'} — refusing to submit`
      );
    }
  }
  // Ordered RPC failover for the target chain (utils/rpc.ts): the
  // configured URL first, built-in endpoints for the same chain
  // family after it. All endpoints down still throws — fail closed.
  const transport = failoverTransport(
    rpcUrlsForChain(isMainnet, rpcUrl),
    RPC_WRITE_ATTEMPT_TIMEOUT_MS
  );

  const walletClient = createWalletClient({ account, chain: targetChain, transport });

  const txHash = await walletClient.writeContract({
    address: isMainnet ? '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' : USDC_BASE_SEPOLIA,
    abi: USDC_ABI,
    functionName: 'transferWithAuthorization',
    args: [
      auth.from,
      auth.to,
      BigInt(auth.value),
      BigInt(auth.validAfter),
      BigInt(auth.validBefore),
      auth.nonce,
      auth.v,
      auth.r,
      auth.s
    ],
    // ERC-8021 Builder Code attribution (bc_2j2byqhu), same opt-in
    // flag as the vault relayer path; off = no suffix. See
    // utils/builderCode.ts.
    ...(builderCodeAttributionEnabled(env) ? { dataSuffix: erc8021Suffix() } : {})
  });

  return txHash;
}
