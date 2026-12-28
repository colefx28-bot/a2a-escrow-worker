// Asset/chain registry checks — run with: npx tsx test/assets.ts
// Standalone (not wired into package.json scripts yet): the registry
// module is groundwork and nothing in the live path imports it, so
// its suite runs on its own until the wiring step lands.
declare const process: { exit(code: number): never };
import {
  CHAINS,
  chainById,
  assetOnChain,
  liveAsset,
  validateRegistry,
  type ChainConfig
} from '../src/utils/assets';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) {
    passed++;
    console.log(`ok - ${name}`);
  } else {
    failed++;
    console.log(`FAIL - ${name}`);
  }
}

// Live pair is Base mainnet USDC with the deployed vaults.
const live = liveAsset();
check('live chain is Base 8453', live.chain.chainId === 8453 && live.chain.network === 'base');
check('live asset is USDC 6dp', live.asset.symbol === 'USDC' && live.asset.decimals === 6);
check(
  'live USDC address matches worker constants',
  live.asset.token === '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
);
check(
  'live vaults match deployed mainnet vaults',
  live.chain.vaults.v1 === '0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d' &&
    live.chain.vaults.v2 === '0x6fd4F9F398A76753F9A4BB3d91Cd1248dda4a1AA'
);
check('live asset permit + 3009', live.asset.permit && live.asset.eip3009);

// Testnet pair present and distinct.
const sep = assetOnChain(84532, 'usdc');
check('sepolia USDC lookup case-insensitive', sep?.token === '0x036CbD53842c5426634e7929541eC2318f3dCF7e');
check('unknown chain fails closed (undefined)', chainById(1) === undefined);
check('unknown asset undefined', assetOnChain(8453, 'DAI') === undefined);

// Shipped registry is sound.
check('validateRegistry clean', validateRegistry().length === 0);

// Invariants actually bite on bad rows.
const badDecimals: ChainConfig[] = structuredClone(CHAINS);
badDecimals[0].assets.push({
  symbol: 'DAI',
  token: '0x0000000000000000000000000000000000000001',
  decimals: 18,
  permit: true,
  eip3009: false,
  vaultCompatible: true, // wrong: 18dp vs hardcoded 6dp constants
  status: 'candidate'
});
check(
  '18dp token marked vaultCompatible is flagged',
  validateRegistry(badDecimals).some((p) => p.includes('DAI'))
);

const dupChain: ChainConfig[] = structuredClone(CHAINS);
dupChain.push(structuredClone(CHAINS[0]));
check(
  'duplicate chainId flagged',
  validateRegistry(dupChain).some((p) => p.includes('duplicate chainId'))
);

const noPermit: ChainConfig[] = structuredClone(CHAINS);
noPermit[0].assets[0].permit = false;
check(
  'live asset without permit flagged',
  validateRegistry(noPermit).some((p) => p.includes('permit'))
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
