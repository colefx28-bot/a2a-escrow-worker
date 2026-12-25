import { createWalletClient, createPublicClient, http, Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import { RelayerRequest } from './types';

interface Env {
  RELAYER_PRIVATE_KEY: `0x${string}`;
  VAULT_ADDRESS: Address;
}

// v1 vault ABI — verified against repo/src/EscrowVault.sol.
// BEFORE (broken): fundAndSettle/fund took 10 flat args
//   (dealId, payer, payee, amount, validAfter, validBefore, nonce, v, r, s)
//   — an EIP-3009 TransferWithAuthorization shape the live vault never had,
//   so every relayer settlement reverted / failed ABI encoding.
// AFTER: fundAndSettle/fund take (DealIntent tuple, bytes signature) where
//   DealIntent = (address buyer, address provider, uint256 amount,
//                 bytes32 nonce, uint64 expiry, uint8 mode).
//   mode (2026-12-24, it44 fix 1) is part of the signed struct:
//   0 = instant (fundAndSettle), 1 = held (fund); the updated vault
//   rejects a signature used on the wrong path. The LIVE Sepolia vault
//   still has the 5-field tuple — this ABI matches the updated branch
//   contract and goes live with its deployment.
// release/refund take the DERIVED on-chain dealId
//   keccak256(abi.encode(buyer, provider, amount, nonce, expiry, mode)).
// releaseMilestone/releaseSplit are v2-vault functions: the ABI entries are
// here so the queue can forward them once VAULT_ADDRESS points at a v2
// vault; the HTTP layer 501s them while the v1 vault is configured.
const VAULT_ABI = [
  {
    type: 'function',
    name: 'fundAndSettle',
    inputs: [
      {
        name: 'intent',
        type: 'tuple',
        components: [
          { name: 'buyer', type: 'address' },
          { name: 'provider', type: 'address' },
          { name: 'amount', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
          { name: 'expiry', type: 'uint64' },
          { name: 'mode', type: 'uint8' }
        ]
      },
      { name: 'signature', type: 'bytes' }
    ],
    outputs: [{ name: 'dealId', type: 'bytes32' }],
    stateMutability: 'nonpayable'
  },
  {
    type: 'function',
    name: 'fund',
    inputs: [
      {
        name: 'intent',
        type: 'tuple',
        components: [
          { name: 'buyer', type: 'address' },
          { name: 'provider', type: 'address' },
          { name: 'amount', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
          { name: 'expiry', type: 'uint64' },
          { name: 'mode', type: 'uint8' }
        ]
      },
      { name: 'signature', type: 'bytes' }
    ],
    outputs: [{ name: 'dealId', type: 'bytes32' }],
    stateMutability: 'nonpayable'
  },
  {
    type: 'function',
    name: 'release',
    inputs: [{ name: 'dealId', type: 'bytes32' }],
    outputs: [],
    stateMutability: 'nonpayable'
  },
  {
    type: 'function',
    name: 'refund',
    inputs: [{ name: 'dealId', type: 'bytes32' }],
    outputs: [],
    stateMutability: 'nonpayable'
  },
  {
    type: 'function',
    name: 'releaseMilestone',
    inputs: [
      { name: 'dealId', type: 'bytes32' },
      { name: 'milestoneIndex', type: 'uint256' }
    ],
    outputs: [],
    stateMutability: 'nonpayable'
  },
  {
    type: 'function',
    name: 'resolveDispute',
    inputs: [
      { name: 'dealId', type: 'bytes32' },
      { name: 'releaseToProvider', type: 'bool' }
    ],
    outputs: [],
    stateMutability: 'nonpayable'
  },
  {
    type: 'function',
    name: 'raiseDisputeWithSig',
    inputs: [
      { name: 'dealId', type: 'bytes32' },
      { name: 'raiser', type: 'address' },
      { name: 'signature', type: 'bytes' }
    ],
    outputs: [],
    stateMutability: 'nonpayable'
  },
  {
    type: 'function',
    name: 'releaseSplit',
    inputs: [
      { name: 'dealId', type: 'bytes32' },
      { name: 'recipients', type: 'address[]' },
      { name: 'amounts', type: 'uint256[]' }
    ],
    outputs: [],
    stateMutability: 'nonpayable'
  }
] as const;

// The live vault is on Base Sepolia; the old code hardcoded Base mainnet
// chain + mainnet.base.org, so even a correctly-shaped call would have
// been sent to the wrong chain. Pick the chain from the vault address.
export const V1_SEPOLIA_VAULT = '0xe088bf7a912d546fc250c74535e5ee66d19b8f2d';

function chainForVault(vaultAddress: Address) {
  return vaultAddress.toLowerCase() === V1_SEPOLIA_VAULT
    ? { chain: baseSepolia, rpc: 'https://sepolia.base.org' }
    : { chain: base, rpc: 'https://mainnet.base.org' };
}

export class RelayerQueue implements DurableObject {
  private queue: Promise<Response> = Promise.resolve(new Response());
  private account;
  private walletClient;
  private publicClient;
  private cachedNonce: number | null = null;

  constructor(private state: DurableObjectState, private env: Env) {
    this.account = privateKeyToAccount(env.RELAYER_PRIVATE_KEY);
    const { chain, rpc } = chainForVault(env.VAULT_ADDRESS);
    this.publicClient = createPublicClient({ chain, transport: http(rpc) });
    this.walletClient = createWalletClient({ account: this.account, chain, transport: http(rpc) });
  }

  async fetch(request: Request): Promise<Response> {
    this.queue = this.queue.then(() => this.handle(request), () => this.handle(request));
    return this.queue;
  }

  private buildArgs(req: RelayerRequest): readonly unknown[] {
    switch (req.fn) {
      case 'fundAndSettle': {
        const i = req.params.intent;
        return [
          {
            buyer: i.buyer,
            provider: i.provider,
            amount: BigInt(i.amount),
            nonce: i.nonce,
            expiry: BigInt(i.expiry),
            mode: i.mode
          },
          req.params.signature
        ];
      }
      case 'fund': {
        const i = req.params.intent;
        return [
          {
            buyer: i.buyer,
            provider: i.provider,
            amount: BigInt(i.amount),
            nonce: i.nonce,
            expiry: BigInt(i.expiry),
            mode: i.mode
          },
          req.params.signature
        ];
      }
      case 'release':
        return [req.params.dealId];
      case 'resolveDispute':
        return [req.params.dealId, req.params.releaseToProvider];
      case 'raiseDisputeWithSig':
        return [req.params.dealId, req.params.raiser, req.params.signature];
      case 'refund':
        return [req.params.dealId];
      case 'releaseMilestone':
        return [req.params.dealId, BigInt(req.params.milestoneIndex)];
      case 'releaseSplit':
        return [
          req.params.dealId,
          req.params.recipients,
          req.params.amounts.map((a) => BigInt(a))
        ];
    }
  }

  private async handle(request: Request): Promise<Response> {
    try {
      const req = (await request.json()) as RelayerRequest;
      const args = this.buildArgs(req);

      if (this.cachedNonce === null) {
        this.cachedNonce = await this.publicClient.getTransactionCount({
          address: this.account.address,
          blockTag: 'pending'
        });
      }
      const nonce = this.cachedNonce;

      // Fail closed if the configured vault has no code on the chain this
      // relayer is pointed at. A contract call to an address with no code
      // SUCCEEDS on-chain (it is just a call to an EOA), so without this
      // check a chain/vault misconfiguration — e.g. VAULT_ADDRESS set to a
      // vault that lives on the OTHER chain, which chainForVault() would
      // silently route by address comparison — would make the relayer
      // report ok:true for fund/settle calls that never touched a vault,
      // and the worker would mark deals funded/released and record
      // revenue for settlements that never happened. (2026-12-23)
      const vaultCode = await this.publicClient.getBytecode({ address: this.env.VAULT_ADDRESS });
      if (!vaultCode || vaultCode === '0x') {
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'VAULT_HAS_NO_CODE_ON_CONFIGURED_CHAIN',
            detail: `VAULT_ADDRESS ${this.env.VAULT_ADDRESS} has no contract code on chain ${this.publicClient.chain?.id}. Refusing to submit.`
          }),
          { status: 500 }
        );
      }

      const feeData = await this.publicClient.estimateFeesPerGas();
      const maxFeePerGas = (feeData.maxFeePerGas * 120n) / 100n;
      const maxPriorityFeePerGas = (feeData.maxPriorityFeePerGas * 120n) / 100n;

      const txHash = await this.walletClient.writeContract({
        address: this.env.VAULT_ADDRESS,
        abi: VAULT_ABI,
        functionName: req.fn,
        args: args as any,
        nonce,
        maxFeePerGas,
        maxPriorityFeePerGas
      });

      this.cachedNonce = nonce + 1;

      const receipt = await this.publicClient
        .waitForTransactionReceipt({
          hash: txHash,
          confirmations: 1,
          timeout: 30_000,
          pollingInterval: 1_000
        })
        .catch((err) => {
          if (err.name === 'WaitForTransactionReceiptTimeoutError' || err.message?.includes('timed out')) {
            return null;
          }
          throw err;
        });

      if (receipt === null) {
        return new Response(
          JSON.stringify({ ok: false, txHash, nonce, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' }),
          { status: 202 }
        );
      }

      if (receipt.status !== 'success') {
        return new Response(
          JSON.stringify({ ok: false, txHash, error: 'TX_REVERTED_ON_CHAIN' }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ ok: true, txHash, nonce }), { status: 200 });
    } catch (err: any) {
      this.cachedNonce = null;
      return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500 });
    }
  }
}
