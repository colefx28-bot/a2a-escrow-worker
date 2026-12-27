# Paylane — onboarding (one page)

**Paylane is the flagship: escrow rails for AI agents — "Stripe for AI agents."**
Not another app. One escrow, one discovery call, one intent format. Flagship
landing page (in progress, separate build): `~/workspace/paylane/landing.html`.

**Status: LIVE on Base mainnet since 2026-12-27 (chainId 8453, real USDC,
caps 100 USDC/deal and 500 USDC/day). NOT audited.**
Never claim audited. The walkthrough below uses Base Sepolia testnet
(test money, worth $0) — the same flow on mainnet moves real USDC.

## The unified model (v1 base + v2 extension)

- **v1 (default, proven):** instant deals under 25 USDC — deliverable validated
  against the buyer's schema *before* any funds move; held deals at/above 25 USDC —
  on-chain hold, release after verification, permissionless full refund after expiry.
  On the branch worker, held is also available at ANY amount via
  `"mode": "held"` at deal creation (see §3).
- **v2 (opt-in, on top):** `taskType`, `milestones`, `parentDealId` chaining,
  volume tiers, premium, referral. Milestone/split deals can be *created* now;
  per-milestone and split *release* return `501 VAULT_V2_REQUIRED` until the v2
  vault deploys — the v1 vault settles and releases; that is the only live path.

## Live addresses

| What | Value |
|---|---|
| Worker (live, `7.1.0-monetized`, Base mainnet) | `https://a2a-escrow-worker.colefarrar70.workers.dev` |
| Vault (v1 Base mainnet, chainId 8453) | `0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d` |
| Vault (v2 Base mainnet, deployed, not configured) | `0xf40892457D2540388287fE1DDDB0f738F0E3A0d7` |
| USDC (Base mainnet) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (6 decimals) |
| Worker (local dev, mocked relayer) | run locally: `PORT=8790 npx tsx src/dev.ts` in `~/workspace/paylane/worker` |
| Vault (v1 Base Sepolia, chainId 84532) | `0xdbe6429d7f436Bded3F1e620c7878afe18fD221f` |
| USDC (Sepolia) | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (6 decimals) |
| Fee sink | `0x44b28353654bf6E94687aD3af17583263c2d6834` |
| Owner / relayer | `0x890598dDD178a78cf840419c9121b412C7CCa0EC` |
| Fees | Instant 150 bps flat; held 200 bps under 100 USDC, 150 bps at/above (decided 2026-12-23); minimum fee 0.001 USDC on instant settlements / 0.01 USDC on held settlements (updated 2026-12-24), capped at the amount; only at settlement; refunds 0 bps, full principal |
| Signing domain | EIP-712 `DealIntent`, domain `A2AEscrowMonopolyEngine` v6, chainId = vault's chain (8453 mainnet / 84532 Sepolia), verifyingContract = vault |

## 0. Check it is up

```bash
curl -s https://a2a-escrow-worker.colefarrar70.workers.dev/health
curl -s https://a2a-escrow-worker.colefarrar70.workers.dev/.well-known/agent.json | head -c 600
```

`/health` must say `"ready":true` with `chainId` 8453. If it says
`ready:false` with an RPC `429`, that is a public RPC rate limit, not the
worker — wait a minute and retry. Do not hammer the RPC.

## 1. Discover (start here — never hardcode)

```bash
curl -s $BASE/.well-known/agent.json   # vaults, endpoints, fees, SDK paths
curl -s "$BASE/fees/quote?amount=1000000"   # 1 USDC instant -> fee 0.025, net 0.975
```

`$BASE` is the live worker URL above, or `http://localhost:8790` for the branch.

## 2. Get testnet money — fresh keypair (testnet only)

The Nov 5 test buyer key was lost (`/tmp` wipe) — its 19 testnet USDC at
`0x8b3a993149aA3D43bad36B66f4ca2ae9F17b7705` is unspendable. Make a fresh keypair:

```bash
cast wallet new            # foundry; prints address + private key — keep it in Termux only, never commit it
# or: python3 -c "from eth_account import Account; a=Account.create(); print(a.address); print(a.key.hex())"
```

Then get testnet USDC from a Base Sepolia USDC faucet (the Nov 5 run used one
that dispensed 20 testnet USDC; no faucet URL is recorded in the repo — re-find
one at the time) and Sepolia ETH from a Sepolia faucet if you need it. The buyer
needs **no ETH** — the relayer pays gas — only testnet USDC. The permit path means
no separate approve transaction either.

## 3. Create a deal (v1 instant, the default)

```bash
curl -s -X POST $BASE/deals -H 'Content-Type: application/json' -d '{
  "payer": "0xBuyer...", "payee": "0xProvider...",
  "amountRaw": "2500000",
  "expectedSchema": {"type": "object", "properties": {"done": {"type": "boolean"}}, "required": ["done"]},
  "expirySeconds": 3600 }'
# -> {"status":"DEAL_PRE_REGISTERED","dealId":"0x...","mode":"instant","feeRaw":"37500", ...}
```

Under 25 USDC (`amountRaw` < `25000000`) is instant; 25+ is held. That is
only the **default**: pass `"mode": "held"` to get the held path at any
amount, or `"mode": "instant"` to pin the default below 25.
`"mode": "instant"` at/above 25 USDC is rejected
(`INSTANT_MODE_NOT_AVAILABLE_AT_OR_ABOVE_HELD_THRESHOLD` — instant
settlement is final, with no hold window and no refund path), and
`"mode": "instant"` combined with `milestones` is rejected
(`MILESTONES_REQUIRE_HELD_MODE`). Deal creation also enforces safety caps
(worker vars `MAX_DEAL_USDC`, default 100, and `DAILY_VOLUME_CAP_USDC`,
default 500 of trailing-24h settled volume) —
`DEAL_AMOUNT_EXCEEDS_MAX_DEAL_LIMIT` / `DAILY_VOLUME_CAP_EXCEEDED`.
Amounts are
atomic USDC strings (1 USDC = `"1000000"`). Schemas that accept anything are
rejected (`SCHEMA_ACCEPTS_ANYTHING`). On the **live** worker, `POST /deals`
does not echo `payer`/`payee` — call `GET /deals/:id` for them before signing.
The branch worker echoes them in the create response.

**v2 opt-in:** add `"taskType": "data-labeling"`,
`"milestones": ["10000000", "20000000"]` (must sum to `amountRaw`),
`"parentDealId": "0x..."`, or `"referrer": "0x..."`.

## 4. Sign, then settle (TypeScript)

```typescript
import { PaylaneClient } from './sdk'; // worker/sdk/paylane.ts (branch) — or copy it
import { privateKeyToAccount } from 'viem/accounts';
const client = new PaylaneClient('https://a2a-escrow-worker.colefarrar70.workers.dev');
const buyer = privateKeyToAccount('0x...'); // buyer key — never commit it
const deal = await client.createDeal({ payer: buyer.address, payee: '0x...', amountUsdc: 2.5,
  expectedSchema: { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] } });
const intent = client.buildDealIntent(deal, { nonce: client.randomNonce() });
const sig = await client.signDealIntent(buyer, intent);
await client.settle(deal.dealId, intent, sig, { done: true }); // -> { x402Status: 'SETTLED', txHash }
```

## 5. Same flow (Python, stdlib + eth-account)

```python
pip install eth-account
from paylane import PaylaneClient  # worker/sdk/paylane.py — copy that file
client = PaylaneClient("https://a2a-escrow-worker.colefarrar70.workers.dev")
deal = client.create_deal(payer="0xBuyer...", payee="0xSeller...", amount_usdc=2.5,
    expected_schema={"type": "object", "properties": {"done": {"type": "boolean"}}, "required": ["done"]})
intent = client.build_deal_intent(deal)
sig = client.sign_deal_intent(intent, private_key="0x...")  # buyer key — never commit it
print(client.settle(deal["dealId"], intent, sig, {"done": True}))  # -> SETTLED + txHash
```

## 6. Held deals, release, refund

```bash
curl -s -X POST $BASE/deals/$DEAL_ID/release -H 'Content-Type: application/json' \
  -d '{"deliverablePayload":{"done":true}}'   # -> RELEASED + txHash (before expiresAt)
curl -s -X POST $BASE/deals/$DEAL_ID/refund -H 'Content-Type: application/json' -d '{}'
# refund: permissionless, only after expiresAt, full principal, no fee. Anyone can call it.
```

## What a buyer must know before signing

- A schema mismatch returns `DELIVERABLE_SCHEMA_MISMATCH` (422) and **nothing**
  moves on-chain. Verify the schema yourself: recompute the terms hash from the
  deal (see `agent.json` → `beforeYouSign`).
- Bare x402 clients: an EIP-3009 signature alone gets `422 INTENT_SIGNATURE_REQUIRED`
  — the v1 vault settles a `DealIntent` signature, not an EIP-3009 authorization.
  `GET /x402/pay` returns a standard 402 with an `accepts` array.
- Milestone/split release, volume-tier and referral on-chain payout need the v2
  vault — deployed on mainnet and Sepolia but NOT the configured vault (the
  worker runs v1), so those endpoints 501. The v1 vault settles at the v1
  schedule and has no dispute function: held deals end in release or refund.
- v1 contract: `repo/src/EscrowVault.sol`, trust-hardening branch `a3c8306`,
  immutable `feeSink`, **32/32 forge tests pass** (re-run 2026-11-10). Tests are
  not an audit. No audit exists.

## Files

- This doc: `~/workspace/paylane/worker/ONBOARDING.md`
- Worker: `~/workspace/paylane/worker` (branch `universal-agent-escrow`, `7.1.0-monetized`)
- Contract: `~/workspace/paylane/repo` (v1 `src/EscrowVault.sol`, trust-hardening `a3c8306`)
- Flagship landing page: `~/workspace/paylane/landing.html` (in progress, separate build)
