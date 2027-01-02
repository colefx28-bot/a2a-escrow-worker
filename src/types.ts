// Shared Paylane types — v1 vault (EscrowVault 0xdbe6429d7f436Bded3F1e620c7878afe18fD221f)
// takes a signed EIP-712 DealIntent, NOT the old 10-arg EIP-3009 shape.
// Verified against repo/src/EscrowVault.sol:
//   struct DealIntent { address buyer; address provider; uint256 amount;
//                        bytes32 nonce; uint64 expiry; uint8 mode;
//                        uint64 deliveryWindow; }
//   EIP712("A2AEscrowMonopolyEngine", "6")
//   fundAndSettle(DealIntent, bytes signature) / fund(DealIntent, bytes signature)
//   dealId (on-chain) = keccak256(abi.encode(buyer, provider, amount, nonce, expiry, mode, deliveryWindow))
//   release(bytes32 dealId) / refund(bytes32 dealId) take the DERIVED dealId.
//
// MODE (2026-12-24, it44 fix 1): `mode` is part of the SIGNED struct —
// 0 = instant (fundAndSettle), 1 = held (fund). Before this, both vault
// entry points verified the same 5-field signature, so a signature made
// for held escrow could be settled instantly by anyone holding it. The
// branch vault requires the mode to match the entry point
// (MODE_MISMATCH / INVALID_SIGNATURE otherwise). NOTE: the LIVE Sepolia
// vault is still the old 5-field build — this shape goes live only when
// the updated contract is deployed.
//
// DELIVERY WINDOW (2026-12-25, it44 round 2): `deliveryWindow` is part
// of the signed struct — seconds, counted from FUNDING. The vault sets
// refundOpensAt = fundedAt + max(deliveryWindow, MIN_DELIVERY_WINDOW);
// expiry is only the funding deadline. 0 = the 1h floor applies.

export interface DealIntent {
  buyer: `0x${string}`;
  provider: `0x${string}`;
  amount: string; // atomic USDC units, decimal string
  nonce: `0x${string}`; // bytes32
  expiry: string; // unix seconds, decimal string (uint64 on-chain)
  mode: number; // uint8 on-chain: 0 = instant, 1 = held (signed — see above)
  deliveryWindow: string; // uint64 on-chain: signed delivery window in seconds, counted from funding; "0" = 1h floor (2026-12-25)
  // Referrer recorded on the deal (POST /deals `referrer`). It is carried
  // in the intent object the buyer is asked to sign and in the Universal
  // (v2) intent builder — but it is NOT part of the v1 signed struct.
  // See src/utils/dealIntent.ts for the v2 shape.
  referrer?: `0x${string}`;
}

export type RelayerRequest =
  | { fn: 'permit'; params: { owner:`0x${string}`; spender:`0x${string}`; value:string; deadline:string; v:number; r:`0x${string}`; s:`0x${string}` } }
  | {
      fn: 'fundAndSettle';
      // `vault`: the deal's stored vault (see release).
      params: { intent: DealIntent; signature: `0x${string}`; vault?: `0x${string}` };
    }
  | {
      fn: 'fund';
      // `vault`: the deal's stored vault (see release).
      params: { intent: DealIntent; signature: `0x${string}`; vault?: `0x${string}` };
    }
  | {
      fn: 'release';
      params: {
        dealId: `0x${string}`; // on-chain DERIVED dealId, not the KV id
        // EscrowVaultGuarded (2027-01-01) only: the buyer's ReleaseApproval
        // signature, forwarded byte-for-byte as the worker verified it —
        // release(dealId, buyerSignature) checks it on-chain. REQUIRED
        // when `vault` is the Guarded vault; must be ABSENT for the old
        // vaults, whose release(dealId) takes no signature (the relayer
        // refuses the mismatched combinations, fail closed).
        buyerSignature?: `0x${string}`;
        // The vault THIS DEAL was funded on, read from the stored deal
        // record — never from the release request and never from the
        // worker's current VAULT_ADDRESS default. The relayer submits to
        // exactly this address and refuses unknown or cross-chain targets.
        // Absent => the relayer's configured VAULT_ADDRESS (legacy
        // callers that predate per-deal vault records).
        vault?: `0x${string}`;
      };
    }
  | {
      fn: 'refund';
      params: {
        dealId: `0x${string}`; // on-chain DERIVED dealId, not the KV id
        // The deal's stored vault (see release). Refund is
        // permissionless on every vault, but it still has to reach the
        // vault the deal actually funded on.
        vault?: `0x${string}`;
      };
    }
  | {
      // v2 vault only — the live v1 vault has no such function; the worker
      // 501s these while VAULT_ADDRESS is the v1 vault (see x402.ts).
      fn: 'releaseMilestone';
      params: { dealId: `0x${string}`; milestoneIndex: number };
    }
  | {
      // v2 vault only — see releaseMilestone note above.
      fn: 'releaseSplit';
      params: {
        dealId: `0x${string}`;
        recipients: `0x${string}`[];
        amounts: string[]; // atomic units, decimal strings
      };
    }
  | {
      // v2 vault only: owner arbitration. resolveDispute(dealId, releaseToProvider)
      // charges 100 bps on the amount still held, win or lose; works pre-expiry.
      fn: 'resolveDispute';
      params: { dealId: `0x${string}`; releaseToProvider: boolean };
    }
  | {
      // v2 vault only: relayed dispute raise. The relayer is neither deal
      // party, so a plain raiseDispute call would revert NOT_PARTY — the
      // contract's raiseDisputeWithSig(dealId, raiser, signature) verifies
      // the party's EIP-712 DisputeRaise signature on-chain instead.
      fn: 'raiseDisputeWithSig';
      params: { dealId: `0x${string}`; raiser: `0x${string}`; signature: `0x${string}` };
    }
  | {
      // v2 vault only: owner sets/clears a premium agent on-chain
      // (UniversalEscrowVault.setPremiumAgent). Submitted by
      // POST /admin/premium so the KV flag and the chain flag can
      // never diverge (M4 fix, 2026-12-25).
      fn: 'setPremiumAgent';
      params: { buyer: `0x${string}`; premium: boolean };
    };

// EIP-3009 TransferWithAuthorization payload (USDC domain). Kept for
// /verify-escrow (backwards compat) and the standard x402 settle flow,
// where it proves the payer authorized a payment. It is NOT a DealIntent
// signature and cannot settle against the v1 vault on its own.
export interface EIP3009Authorization {
  from: `0x${string}`;
  to: `0x${string}`;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: `0x${string}`;
  v: number;
  r: `0x${string}`;
  s: `0x${string}`;
}

export interface Env {
  IDEMPOTENCY_DO?: DurableObjectNamespace;
  RELAYER_QUEUE: DurableObjectNamespace;
  DEAL_EXPIRY: DurableObjectNamespace;
  DEALS_KV: KVNamespace;
  VAULT_ADDRESS: `0x${string}`;
  FEE_SINK_ADDRESS?: `0x${string}`;
  RELAYER_PRIVATE_KEY?: `0x${string}`;
  BASE_RPC_URL?: string;
  // Dedicated Base endpoint, may contain an API key: secret only
  // (`wrangler secret put BASE_RPC_SECRET_URL`), never in a config file.
  BASE_RPC_SECRET_URL?: string;
  // Safety caps enforced at deal creation (POST /deals) — USDC decimal
  // strings, set as plain worker vars (wrangler.jsonc `vars` / dashboard),
  // NOT secrets. Unset/invalid/non-positive => defaults 100 / 500 USDC;
  // the caps are always on (see src/utils/limits.ts).
  MAX_DEAL_USDC?: string;
  DAILY_VOLUME_CAP_USDC?: string;
  // Smallest deal accepted, USDC decimal string (default 0.50).
  MIN_DEAL_USDC?: string;
  MOCK_MODE?: string;
  API_SECRET_KEY?: string;
  // Owner shared secret for admin endpoints (POST /admin/premium, dispute
  // resolution). Set with `wrangler secret put ADMIN_SECRET` — NEVER commit
  // a value, never put one in wrangler.jsonc. Unset => admin endpoints 503.
  ADMIN_SECRET?: string;
  // ERC-8021 Builder Code attribution opt-in: only '1' enables the
  // bc_2j2byqhu calldata suffix on relayer submissions. Default OFF
  // until Sepolia settle+refund prove the vault ignores trailing
  // calldata (see utils/builderCode.ts).
  BUILDER_CODE_ATTRIBUTION?: string;
  // Dedicated low-value receipt-signing key (secp256k1, 0x + 64 hex),
  // set with `wrangler secret put RECEIPT_SIGNING_KEY` — NEVER the
  // relayer/owner key, never committed. Unset => receipts served
  // unsigned (current behavior). Set-but-malformed => receipt route
  // fails closed (500), never silently downgrades to unsigned.
  RECEIPT_SIGNING_KEY?: string;
  // Paylane Verify results: Ed25519 seed, `openssl rand -hex 32`. Secret,
  // used for nothing else. Unset => results are unsigned.
  VERIFY_SIGNING_KEY?: string;
  // Coinbase API key (Ed25519) for POST /paid/check-work. Both are secrets.
  // Unset => the paid call answers 503 and never charges.
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
}
