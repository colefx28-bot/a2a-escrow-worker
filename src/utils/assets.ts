// Asset/chain registry — multi-asset groundwork (2026-12-27).
//
// PURPOSE: one typed place that describes every (chain, asset, vault)
// combination Paylane runs or could run, so expansion is a config row
// instead of scattered constants. Today the live worker hardcodes Base
// USDC in index.ts / x402.ts / eip3009.ts / sdk/index.ts and picks the
// chain from the vault address (utils/rpc.ts). This module does NOT
// change any live behavior: nothing in the settlement path imports it
// yet. It exists so the next step (wiring deal creation to a registry
// lookup) starts from verified data + tests instead of a refactor
// under time pressure.
//
// CODE FACTS this encodes (verified in repo 2026-12-27):
// - Vault token is an immutable constructor arg (EscrowVault.sol:15,
//   UniversalEscrowVault.sol:186). Same bytecode redeploys per token
//   and per chain — no contract rewrite for another ERC-20.
// - BUT fee constants hardcode 6 decimals: HELD_TIER_THRESHOLD =
//   100_000_000 atomic, MIN_FEE_INSTANT = 1_000, MIN_FEE_HELD = 10_000.
//   A token with != 6 decimals (e.g. DAI, 18) deployed into the
//   current bytecode gets a broken tier threshold and dust minimums.
//   `vaultCompatible` below is false for such tokens until a vault
//   version parameterizes decimals.
// - Buyer gasless funding needs EIP-2612 permit on the token;
//   the x402 exact path needs EIP-3009 transferWithAuthorization.
//   A token missing permit forces buyer-paid-gas approve() funding;
//   missing 3009 kills the x402 exact path for that asset.
// - feeSink is immutable in both vaults (EscrowVault.sol:16) — a new
//   fee sink means a new vault deploy, not a config change.

export interface AssetConfig {
  /** Short symbol, e.g. 'USDC'. */
  symbol: string;
  /** ERC-20 contract address on this chain (checksummed). */
  token: `0x${string}`;
  decimals: number;
  /** EIP-2612 permit — required for gasless buyer funding. */
  permit: boolean;
  /** EIP-3009 transferWithAuthorization — required for x402 exact. */
  eip3009: boolean;
  /** EIP-712 domain name/version for permit/3009 signing, if known. */
  eip712Name?: string;
  eip712Version?: string;
  /** True only if the CURRENT vault bytecode's hardcoded 6-decimal
   *  fee constants are correct for this token. */
  vaultCompatible: boolean;
  status: 'live' | 'testnet' | 'candidate';
  note?: string;
}

export interface ChainConfig {
  chainId: number;
  /** x402 network identifier, e.g. 'base', 'base-sepolia'. */
  network: string;
  name: string;
  assets: AssetConfig[];
  /** Deployed vault addresses on this chain, by version. `signed` is
   *  EscrowVaultGuarded (operator-only submission, buyer-signed
   *  release) — a v1-family variant, not a third fee schedule. */
  vaults: { v1?: `0x${string}`; v2?: `0x${string}`; guarded?: `0x${string}` };
  status: 'live' | 'testnet' | 'candidate';
}

export const CHAINS: ChainConfig[] = [
  {
    chainId: 8453,
    network: 'base',
    name: 'Base',
    status: 'live',
    vaults: {
      v1: '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d',
      v2: '0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA'
    },
    assets: [
      {
        symbol: 'USDC',
        token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        decimals: 6,
        permit: true,
        eip3009: true,
        // Verified on-chain 2026-12-27 via name()/version() reads.
        eip712Name: 'USD Coin',
        eip712Version: '2',
        vaultCompatible: true,
        status: 'live'
      }
      // Candidate rows (USDT/PYUSD/EURC on Base) are added only after
      // address + permit/3009 support are verified on-chain — a wrong
      // row here would be worse than no row. See
      // revenue-and-multiasset-plan-2026-12-27.md for the sequence.
    ]
  },
  {
    chainId: 84532,
    network: 'base-sepolia',
    name: 'Base Sepolia',
    status: 'testnet',
    vaults: {
      v1: '0xdbe6429d7f436Bded3F1e620c7878afe18fD221f',
      v2: '0xcbd4D168De6eD2B4F65F3b43edc3d11e698F91cb',
      guarded: '0xe8bF615ebfD714c3D3CA7eef2c2dFD730F26E641',
    },
    assets: [
      {
        symbol: 'USDC',
        token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        decimals: 6,
        permit: true,
        eip3009: true,
        // Verified on-chain 2026-12-28: Sepolia USDC name() is "USDC",
        // NOT "USD Coin" (that is mainnet only). Version "2" on both.
        eip712Name: 'USDC',
        eip712Version: '2',
        vaultCompatible: true,
        status: 'testnet'
      }
    ]
  }
];

/** Look up a chain by id. Undefined = not configured; callers must
 *  fail closed, never default to mainnet. */
export function chainById(chainId: number): ChainConfig | undefined {
  return CHAINS.find((c) => c.chainId === chainId);
}

/** Look up an asset on a chain by symbol (case-insensitive). */
export function assetOnChain(chainId: number, symbol: string): AssetConfig | undefined {
  return chainById(chainId)?.assets.find(
    (a) => a.symbol.toLowerCase() === symbol.toLowerCase()
  );
}

/** The live production (chain, asset) pair. Exactly one must exist. */
export function liveAsset(): { chain: ChainConfig; asset: AssetConfig } {
  for (const chain of CHAINS) {
    for (const asset of chain.assets) {
      if (chain.status === 'live' && asset.status === 'live') return { chain, asset };
    }
  }
  throw new Error('asset registry: no live chain/asset configured');
}

/** Registry invariants. Returns a list of problems; empty = sound.
 *  Guards the mistakes that would silently break money paths when a
 *  new row is added: duplicate chain ids, a live asset the current
 *  vault bytecode can't price, a live asset without permit (buyer
 *  funding would stop being gasless), malformed addresses. */
export function validateRegistry(chains: ChainConfig[] = CHAINS): string[] {
  const problems: string[] = [];
  const seenChains = new Set<number>();
  let liveCount = 0;
  for (const chain of chains) {
    if (seenChains.has(chain.chainId)) problems.push(`duplicate chainId ${chain.chainId}`);
    seenChains.add(chain.chainId);
    const seenSymbols = new Set<string>();
    for (const asset of chain.assets) {
      const sym = asset.symbol.toLowerCase();
      if (seenSymbols.has(sym)) {
        problems.push(`duplicate asset ${asset.symbol} on chain ${chain.chainId}`);
      }
      seenSymbols.add(sym);
      if (!/^0x[0-9a-fA-F]{40}$/.test(asset.token)) {
        problems.push(`malformed token address ${asset.token} (${asset.symbol}/${chain.chainId})`);
      }
      if (asset.vaultCompatible && asset.decimals !== 6) {
        problems.push(
          `${asset.symbol}/${chain.chainId} marked vaultCompatible but decimals=${asset.decimals} (vault constants hardcode 6)`
        );
      }
      if (chain.status === 'live' && asset.status === 'live') {
        liveCount++;
        if (!asset.vaultCompatible) {
          problems.push(`live asset ${asset.symbol}/${chain.chainId} is not vaultCompatible`);
        }
        if (!asset.permit) {
          problems.push(`live asset ${asset.symbol}/${chain.chainId} lacks EIP-2612 permit`);
        }
      }
    }
    for (const [version, addr] of Object.entries(chain.vaults)) {
      if (addr && !/^0x[0-9a-fA-F]{40}$/.test(addr)) {
        problems.push(`malformed vault address ${addr} (${version}/${chain.chainId})`);
      }
    }
  }
  if (liveCount !== 1) problems.push(`expected exactly 1 live chain/asset, found ${liveCount}`);
  return problems;
}
