import { createWalletClient, createPublicClient, Address, encodeFunctionData, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import { RelayerRequest } from './types';
import { maybeAppendBuilderCode } from './utils/builderCode';
import {
  failoverTransport,
  rpcUrlsForChain,
  configuredRpcUrl,
  RPC_READ_ATTEMPT_TIMEOUT_MS,
  RPC_WRITE_ATTEMPT_TIMEOUT_MS
} from './utils/rpc';

interface Env {
  RELAYER_PRIVATE_KEY: `0x${string}`;
  VAULT_ADDRESS: Address;
  BASE_RPC_URL?: string;
  BASE_RPC_SECRET_URL?: string;
  RELAYER_ALLOW_MAINNET?: string;
  // ERC-8021 Builder Code attribution opt-in ('1' enables; default
  // OFF — see utils/builderCode.ts for why and the enable gate).
  BUILDER_CODE_ATTRIBUTION?: string;
}

// v1 vault ABI — verified against repo/src/EscrowVault.sol.
// BEFORE (broken): fundAndSettle/fund took 10 flat args
//   (dealId, payer, payee, amount, validAfter, validBefore, nonce, v, r, s)
//   — an EIP-3009 TransferWithAuthorization shape the live vault never had,
//   so every relayer settlement reverted / failed ABI encoding.
// AFTER: fundAndSettle/fund take (DealIntent tuple, bytes signature) where
//   DealIntent = (address buyer, address provider, uint256 amount,
//                 bytes32 nonce, uint64 expiry, uint8 mode,
//                 uint64 deliveryWindow).
//   mode (2026-12-24, it44 fix 1) is part of the signed struct:
//   0 = instant (fundAndSettle), 1 = held (fund); the updated vault
//   rejects a signature used on the wrong path. deliveryWindow
//   (2026-12-25, it44 round 2) is the signed delivery window in
//   seconds, counted from funding. The LIVE Sepolia vault still has
//   the 5-field tuple — this ABI matches the updated branch contract
//   and goes live with its deployment.
// release/refund take the DERIVED on-chain dealId
//   keccak256(abi.encode(buyer, provider, amount, nonce, expiry, mode, deliveryWindow)).
// releaseMilestone/releaseSplit are v2-vault functions: the ABI entries are
// here so the queue can forward them once VAULT_ADDRESS points at a v2
// vault; the HTTP layer 501s them while the v1 vault is configured.
const USDC_ABI=[{type:'function',name:'permit',inputs:[{name:'owner',type:'address'},{name:'spender',type:'address'},{name:'value',type:'uint256'},{name:'deadline',type:'uint256'},{name:'v',type:'uint8'},{name:'r',type:'bytes32'},{name:'s',type:'bytes32'}],outputs:[],stateMutability:'nonpayable'}] as const;
const USDC_BY_CHAIN:Record<number,string>={8453:'0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',84532:'0x036CbD53842c5426634e7929541eC2318f3dCF7e'};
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
          { name: 'mode', type: 'uint8' },
          { name: 'deliveryWindow', type: 'uint64' }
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
          { name: 'mode', type: 'uint8' },
          { name: 'deliveryWindow', type: 'uint64' }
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
    // EscrowVaultGuarded only: release additionally requires the buyer's
    // ReleaseApproval signature on-chain. viem picks the overload by
    // argument count — buildArgs returns [dealId] for the old vaults and
    // [dealId, buyerSignature] for the Guarded vault.
    type: 'function',
    name: 'release',
    inputs: [
      { name: 'dealId', type: 'bytes32' },
      { name: 'buyerSignature', type: 'bytes' }
    ],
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
  },
  {
    // v2 vault only (M4 fix, 2026-12-25): POST /admin/premium submits
    // this so the on-chain premium flag and the worker KV flag agree.
    type: 'function',
    name: 'setPremiumAgent',
    inputs: [
      { name: 'agent', type: 'address' },
      { name: 'flag', type: 'bool' }
    ],
    outputs: [],
    stateMutability: 'nonpayable'
  }
] as const;

// Chain selection (audit fix 2026-12-25 — FAIL CLOSED). The old code
// routed by exclusion: the one hardcoded Sepolia v1 address meant
// Sepolia, and EVERY other address — a typo, a redeployed Sepolia
// vault, the v2 Sepolia vault — silently meant Base MAINNET with the
// relayer's real key. The bytecode check below only refused when the
// address had no code on mainnet, which a same-address contract on
// both chains (or any unrelated mainnet contract) defeats. Now:
// known Sepolia vaults route to Sepolia; mainnet requires the
// explicit RELAYER_ALLOW_MAINNET=1 opt-in (set only by the mainnet
// launch configuration); anything else refuses every submission.
export const V1_SEPOLIA_VAULT = '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f';
export const V2_SEPOLIA_VAULT = '0xcbd4D168De6eD2B4F65F3B43edc3d11e698F91cb';
export const V1_MAINNET_VAULT = '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d';
export const V2_MAINNET_VAULT = '0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA';
// EscrowVaultGuarded on Base Sepolia (deployed 2027-01-01, testnet only):
// fund/fundAndSettle are operator-only and release requires the buyer's
// ReleaseApproval signature on-chain. NOT deployed on mainnet.
export const GUARDED_SEPOLIA_VAULT = '0xe8bF615ebfD714c3D3CA7eef2c2dFD730F26E641';

export const KNOWN_VAULTS: readonly string[] = [
  V1_SEPOLIA_VAULT,
  V2_SEPOLIA_VAULT,
  V1_MAINNET_VAULT,
  V2_MAINNET_VAULT,
  GUARDED_SEPOLIA_VAULT
];

export function isGuardedVault(vaultAddress?: string | null): boolean {
  return !!vaultAddress && vaultAddress.toLowerCase() === GUARDED_SEPOLIA_VAULT.toLowerCase();
}

function isSepoliaVault(vaultAddress: string): boolean {
  const v = vaultAddress.toLowerCase();
  return (
    v === V1_SEPOLIA_VAULT.toLowerCase() ||
    v === V2_SEPOLIA_VAULT.toLowerCase() ||
    v === GUARDED_SEPOLIA_VAULT.toLowerCase()
  );
}

function chainForVault(vaultAddress: Address, env: Env) {
  const v = vaultAddress.toLowerCase();
  if (isSepoliaVault(v)) {
    return { chain: baseSepolia, rpcUrls: rpcUrlsForChain(false) };
  }
  // Known mainnet vaults (deployed 2026-12-27) and any other explicit
  // address still require the RELAYER_ALLOW_MAINNET=1 opt-in.
  if (env.RELAYER_ALLOW_MAINNET === '1') {
    // A Sepolia-family BASE_RPC_URL with a mainnet vault is a
    // misconfiguration, not an endpoint to submit through (same
    // fail-closed family check as utils/eip3009.ts). The configured
    // mainnet URL, if any, is primary; built-in mainnet endpoints
    // follow it as failover (utils/rpc.ts).
    if (configuredRpcUrl(env)?.includes('sepolia')) {
      throw new Error(
        'BASE_RPC_URL_CHAIN_MISMATCH: BASE_RPC_URL looks like Sepolia but VAULT_ADDRESS routes to mainnet — refusing to submit.'
      );
    }
    return { chain: base, rpcUrls: rpcUrlsForChain(true, configuredRpcUrl(env)) };
  }
  throw new Error(
    `UNKNOWN_VAULT_CHAIN: VAULT_ADDRESS ${vaultAddress} is not a known Sepolia vault and RELAYER_ALLOW_MAINNET is not set — refusing to guess a chain for the relayer key.`
  );
}

export class RelayerQueue implements DurableObject {
  private queue: Promise<Response> = Promise.resolve(new Response());
  private account: ReturnType<typeof privateKeyToAccount> | null = null;
  private walletClient;
  private publicClient;
  private chainId: number;
  private cachedNonce: number | null = null;
  private configError: string | null = null;

  constructor(private state: DurableObjectState, private env: Env) {
    // A missing/invalid RELAYER_PRIVATE_KEY must fail closed with a
    // clean RELAYER_MISCONFIGURED response, not crash the DO
    // constructor on every submission (security review 2026-12-27).
    try {
      if (!env.RELAYER_PRIVATE_KEY) throw new Error('RELAYER_PRIVATE_KEY is not set');
      this.account = privateKeyToAccount(env.RELAYER_PRIVATE_KEY);
    } catch (err: any) {
      this.configError = `RELAYER_KEY_MISSING_OR_INVALID: ${err.message}`;
    }
    try {
      const { chain, rpcUrls } = chainForVault(env.VAULT_ADDRESS, env);
      this.chainId = chain.id;
      // Ordered RPC failover (utils/rpc.ts): reads abandon a hanging
      // endpoint after the short attempt timeout; submissions get the
      // longer write timeout. All endpoints down still throws.
      this.publicClient = createPublicClient({
        chain,
        transport: failoverTransport(rpcUrls, RPC_READ_ATTEMPT_TIMEOUT_MS)
      });
      this.walletClient = createWalletClient({
        account: this.account ?? undefined,
        chain,
        transport: failoverTransport(rpcUrls, RPC_WRITE_ATTEMPT_TIMEOUT_MS)
      });
    } catch (err: any) {
      // Fail closed: keep the DO alive so submissions get a clean,
      // explicit refusal instead of an opaque constructor crash.
      this.configError = this.configError ?? err.message;
      this.chainId = baseSepolia.id;
      this.publicClient = createPublicClient({
        chain: baseSepolia,
        transport: failoverTransport(rpcUrlsForChain(false))
      });
      this.walletClient = createWalletClient({
        account: this.account ?? undefined,
        chain: baseSepolia,
        transport: failoverTransport(rpcUrlsForChain(false), RPC_WRITE_ATTEMPT_TIMEOUT_MS)
      });
    }
    // Persist the nonce across DO eviction (audit fix 2026-12-25):
    // memory-only state meant an evicted instance re-read the pending
    // count — usually right, but the storage copy makes the resume
    // deterministic and survives hibernation.
    this.state.blockConcurrencyWhile(async () => {
      const stored = await this.state.storage.get<number>('cachedNonce');
      if (typeof stored === 'number') this.cachedNonce = stored;
    });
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
            mode: i.mode,
            deliveryWindow: BigInt(i.deliveryWindow ?? '0')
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
            mode: i.mode,
            deliveryWindow: BigInt(i.deliveryWindow ?? '0')
          },
          req.params.signature
        ];
      }
      case 'permit': { const q=req.params; return [q.owner,q.spender,BigInt(q.value),BigInt(q.deadline),q.v,q.r,q.s]; }
      case 'release':
        // Signed vault: [dealId, buyerSignature] selects the
        // release(bytes32,bytes) overload; old vaults: [dealId].
        return req.params.buyerSignature
          ? [req.params.dealId, req.params.buyerSignature]
          : [req.params.dealId];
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
      case 'setPremiumAgent':
        return [req.params.buyer, req.params.premium];
      default:
        throw new Error(`UNKNOWN_RELAYER_FN: ${(req as any)?.fn}`);
    }
  }

  private async handle(request: Request): Promise<Response> {
    try {
      if (this.configError || !this.account) {
        return new Response(
          JSON.stringify({ ok: false, error: 'RELAYER_MISCONFIGURED', detail: this.configError ?? 'relayer account unavailable' }),
          { status: 500 }
        );
      }
      const req = (await request.json()) as RelayerRequest;

      // --- Per-deal vault routing (EscrowVaultGuarded, 2027-01-01) -----
      // Funding, release and refund carry the deal's own vault (read by
      // the HTTP layer from the STORED deal record); a permit names it as
      // the spender, which must be one of our vaults on this chain too. The submission goes
      // to that address — never silently to the configured default when
      // the two differ — and every check below runs BEFORE any RPC or
      // nonce work, so a routing mistake is a clean refusal, never a
      // broadcast to the wrong contract:
      //   - target must be a KNOWN vault (no arbitrary addresses);
      //   - target's chain must be THIS queue's chain (a Sepolia queue
      //     never submits to a mainnet vault or vice versa);
      //   - a signed-vault release MUST carry the buyer signature, and
      //     a buyer signature must NEVER be sent to an old vault (its
      //     release takes no signature — the pairing itself is wrong).
      const targetVault: Address =
        req.fn === 'permit' ? req.params.spender : (((req.params as any)?.vault as Address | undefined) ?? this.env.VAULT_ADDRESS);
      {
        if (!KNOWN_VAULTS.some((a) => a.toLowerCase() === targetVault.toLowerCase())) {
          return new Response(
            JSON.stringify({ ok: false, error: 'UNKNOWN_VAULT_ADDRESS', detail: `target vault ${targetVault} is not a known Paylane vault — refusing to submit.` }),
            { status: 500 }
          );
        }
        const targetChainId = isSepoliaVault(targetVault) ? baseSepolia.id : base.id;
        if (targetChainId !== this.chainId) {
          return new Response(
            JSON.stringify({ ok: false, error: 'VAULT_CHAIN_MISMATCH', detail: `target vault ${targetVault} is on chain ${targetChainId} but this relayer is on chain ${this.chainId} — refusing to submit.` }),
            { status: 500 }
          );
        }
        if (req.fn === 'release') {
          const sig = (req.params as any)?.buyerSignature as string | undefined;
          if (isGuardedVault(targetVault) && !sig) {
            return new Response(
              JSON.stringify({ ok: false, error: 'BUYER_SIGNATURE_REQUIRED_FOR_GUARDED_VAULT', detail: 'The Guarded vault release(dealId, buyerSignature) cannot be called without the buyer ReleaseApproval signature.' }),
              { status: 500 }
            );
          }
          if (!isGuardedVault(targetVault) && sig) {
            return new Response(
              JSON.stringify({ ok: false, error: 'BUYER_SIGNATURE_NOT_ACCEPTED_BY_VAULT', detail: `target vault ${targetVault} is not the Guarded vault; its release takes no signature — refusing a misrouted signed release.` }),
              { status: 500 }
            );
          }
        }
      }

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
      // vault that lives on the OTHER chain — would make the relayer
      // report ok:true for fund/settle calls that never touched a vault,
      // and the worker would mark deals funded/released and record
      // revenue for settlements that never happened. (2026-12-23;
      // chainForVault itself now also fails closed — see above.)
      const vaultCode = await this.publicClient.getBytecode({ address: targetVault });
      if (!vaultCode || vaultCode === '0x') {
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'VAULT_HAS_NO_CODE_ON_CONFIGURED_CHAIN',
            detail: `target vault ${targetVault} has no contract code on chain ${this.publicClient.chain?.id}. Refusing to submit.`
          }),
          { status: 500 }
        );
      }

      // --- Estimate, sign locally, then broadcast ---------------------
      // Security review 2026-12-27: the old writeContract() path could
      // throw AFTER the tx was accepted by an RPC endpoint (failover
      // resubmission of the same signed tx to the next endpoint errors
      // 'already known'; a response timeout looks identical). The catch
      // returned a generic error, settle handlers treated it as a
      // definitive revert, RELEASED the settle lock, and a client retry
      // with a fresh intent nonce could fund the same deal twice.
      // Now: estimation (which simulates the call) happens before
      // signing, the tx hash is known before broadcast, and any
      // broadcast-phase error that is not provably definitive returns
      // CONFIRMATION_TIMEOUT_PENDING_UNKNOWN with the hash — handlers
      // finalize the lock and reconcile resolves by hash.
      // ERC-8021 Builder Code suffix (bc_2j2byqhu), appended before
      // estimation so a vault that rejected trailing calldata fails
      // here — nothing broadcasts, no funds move. Flag off (default)
      // leaves calldata byte-identical. See utils/builderCode.ts.
      const data = maybeAppendBuilderCode(
        encodeFunctionData({ abi: req.fn==='permit'?USDC_ABI:VAULT_ABI, functionName: req.fn, args: args as any }),
        this.env
      );
      // Simulate via eth_call + fixed gas (2026-12-28 live desk test:
      // eth_estimateGas HTTP/timeout-fails from Workers egress on every
      // public RPC, while eth_call works; estimate failure was misread
      // as revert). Fixed limits are generous for these known calls;
      // unused gas is refunded, relayer balance check is on-chain.
      const GAS_LIMITS: Record<string, bigint> = { permit: 150_000n, fund: 600_000n, fundAndSettle: 600_000n, release: 300_000n, refund: 200_000n };
      let gasEstimate = GAS_LIMITS[req.fn] ?? 500_000n;
      try {
        await this.publicClient.call({
          account: this.account.address,
          to: (req.fn==='permit'?USDC_BY_CHAIN[this.chainId]:targetVault) as Address,
          data
        });
      } catch (estErr: any) {
        const msg = String(estErr?.message ?? '');
        if (/insufficient funds/i.test(msg)) {
          return new Response(JSON.stringify({ ok: false, error: 'RELAYER_INSUFFICIENT_ETH' }), { status: 500 });
        }
        const isRevert = /execution reverted|reverted with/i.test(msg);
        if (!isRevert) {
          return new Response(
            JSON.stringify({ ok: false, error: `RPC_UNAVAILABLE:${msg.slice(0, 160)}` }),
            { status: 502 }
          );
        }
        const m = msg.match(/reverted with the following reason:\s*\n?\s*([^\n]+)/);
        return new Response(
          JSON.stringify({
            ok: false,
            error: m ? `TX_REVERTED_ON_CHAIN:${m[1].slice(0,120)}` : `TX_REVERTED_ON_CHAIN:${msg.slice(0,160)}`
          }),
          { status: 200 }
        );
      }
      const gas = gasEstimate;
      if (gas > 1_500_000n) {
        // Sanity bound on relayer gas spend per submission (a split
        // with thousands of recipients, a pathological vault loop):
        // refuse rather than burn the relayer's ETH.
        return new Response(JSON.stringify({ ok: false, error: 'GAS_ESTIMATE_TOO_HIGH' }), { status: 400 });
      }

      const feeData = await this.publicClient.estimateFeesPerGas();
      const maxPriorityFeePerGas = (feeData.maxPriorityFeePerGas * 120n) / 100n;
      let maxFeePerGas = (feeData.maxFeePerGas * 120n) / 100n;
      if (maxFeePerGas < maxPriorityFeePerGas) maxFeePerGas = maxPriorityFeePerGas;

      const serialized = await this.account.signTransaction({
        chainId: this.chainId,
        nonce,
        to: (req.fn==='permit'?USDC_BY_CHAIN[this.chainId]:targetVault) as Address,
        data,
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas,
        type: 'eip1559',
        value: 0n
      });
      const txHash = keccak256(serialized);

      try {
        await this.walletClient.sendRawTransaction({ serializedTransaction: serialized });
      } catch (sendErr: any) {
        const msg = String(sendErr?.message ?? '');
        // Provably-definitive rejections: the signed tx can never land.
        const definitive =
          /nonce too low/i.test(msg) ||
          /insufficient funds/i.test(msg) ||
          /intrinsic gas too low/i.test(msg) ||
          /max fee per gas less than block base fee/i.test(msg) ||
          /gas limit reached/i.test(msg);
        this.cachedNonce = null;
        await this.state.storage.delete('cachedNonce');
        if (definitive) {
          return new Response(
            JSON.stringify({ ok: false, txHash, error: `TX_REJECTED:${msg.slice(0, 200)}` }),
            { status: 500 }
          );
        }
        // Ambiguous ('already known', timeout, network): the tx may be
        // in a mempool. Report pending-unknown with the hash so the
        // settle lock stays finalized and reconcile can resolve it.
        return new Response(
          JSON.stringify({ ok: false, txHash, nonce, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' }),
          { status: 202 }
        );
      }

      this.cachedNonce = nonce + 1;
      await this.state.storage.put('cachedNonce', nonce + 1);

      const receipt = await this.publicClient
        .waitForTransactionReceipt({
          hash: txHash,
          confirmations: 1,
          timeout: 30_000,
          pollingInterval: 1_000
        })
        .catch(() => null); // any receipt-wait failure = confirmation unknown, never definitive

      if (receipt === null) {
        // Confirmation unknown (audit fix 2026-12-25): do NOT keep the
        // incremented nonce cached. If the tx was actually dropped,
        // the next submission would carry nonce+1 and stall behind
        // the gap indefinitely. Resync from the pending count on the
        // next call instead: a still-pending tx is counted there (so
        // the next nonce steps over it), and a dropped tx's nonce is
        // correctly reused.
        this.cachedNonce = null;
        await this.state.storage.delete('cachedNonce');
        return new Response(
          JSON.stringify({ ok: false, txHash, nonce, error: 'CONFIRMATION_TIMEOUT_PENDING_UNKNOWN' }),
          { status: 202 }
        );
      }

      if (receipt.status !== 'success') {
        // Decode the revert reason with an eth_call replay so callers
        // can distinguish NOT_EXPIRED / NOT_HELD / DEAL_EXISTS instead
        // of guessing from a collapsed code (audit fix 2026-12-25).
        // Best-effort: state may have moved since the reverted tx, so
        // the reason is advisory; the bare code remains the fallback
        // and stays a prefix of the enriched error string, so existing
        // `error.includes('TX_REVERTED_ON_CHAIN')` checks still match.
        let reason: string | undefined;
        try {
          await this.publicClient.call({
            account: this.account.address,
            to: (req.fn==='permit'?USDC_BY_CHAIN[this.chainId]:targetVault) as Address,
            data
          });
        } catch (callErr: any) {
          const msg = String(callErr?.message ?? '');
          const m = msg.match(/reverted with the following reason:\s*\n?\s*([A-Za-z_][A-Za-z0-9_]*)/)
            ?? msg.match(/\b([A-Z][A-Z_]{3,})\b/);
          reason = m?.[1];
        }
        return new Response(
          JSON.stringify({
            ok: false,
            txHash,
            error: reason ? `TX_REVERTED_ON_CHAIN:${reason}` : 'TX_REVERTED_ON_CHAIN'
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ ok: true, txHash, nonce }), { status: 200 });
    } catch (err: any) {
      this.cachedNonce = null;
      await this.state.storage.delete('cachedNonce');
      return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500 });
    }
  }
}
