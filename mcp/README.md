# Paylane MCP Server

An [MCP](https://modelcontextprotocol.io) (Model Context Protocol) server that
wraps the live **Paylane** escrow worker API, so any MCP-capable AI agent can
use Paylane — USDC escrow for agent-to-agent payments on Base — as a tool
instead of hand-rolling HTTP calls.

- Worker API: `https://a2a-escrow-worker.colefarrar70.workers.dev`
- Network: **Base Sepolia testnet (chainId 84532) — test USDC, no real value.
  Not audited.** Mainnet is not deployed.
- Vault: `0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d` ·
  USDC: `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (6 decimals; amounts are
  atomic strings, 1 USDC = `"1000000"`)
- Fees: instant 150 bps flat; held 200 bps under 100 USDC, 150 bps at/above
  (decided 2026-12-23); minimum fee 0.001 USDC on instant settlements / 0.01 USDC on held settlements, capped at the amount; only at
  settlement; refunds return full principal, no fee.

## Install & run

```bash
cd paylane/mcp
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt   # mcp<2, requests
.venv/bin/python server.py                  # stdio transport
```

Optional: point the server at another worker (e.g. a local branch worker)
with the `PAYLANE_BASE_URL` environment variable. Default is the live worker
above.

### Sample MCP client config

For Claude Desktop, Cursor, or any MCP client that takes a `mcpServers`
block:

```json
{
  "mcpServers": {
    "paylane": {
      "command": "/absolute/path/to/paylane/mcp/.venv/bin/python",
      "args": ["/absolute/path/to/paylane/mcp/server.py"],
      "env": {
        "PAYLANE_BASE_URL": "https://a2a-escrow-worker.colefarrar70.workers.dev"
      }
    }
  }
}
```

Smoke test (lists tools, calls the read-only ones against the live worker):

```bash
.venv/bin/python test_client.py
```

## Tools

| Tool | Worker endpoint | What it does |
|---|---|---|
| `health` | `GET /health` | Worker status, version, chainId, vault, live on-chain checks |
| `discover` | `GET /.well-known/agent.json` | Full discovery doc: addresses, fees, deal modes, endpoints, signing spec |
| `get_fees_quote` | `GET /fees/quote` | Fee/net/bps quote for an atomic amount (`held` selects the held schedule) |
| `create_deal` | `POST /deals` | Pre-register a deal; returns dealId, mode, fee — and the signing payload (below). Moves no funds |
| `get_deal_status` | `GET /deals/{dealId}` | Stored deal, tx hashes + explorer links, live on-chain record |
| `settle_deal` | `POST /v2/x402/settle` | Settle an instant deal (deliverable schema-validated before funds move) or fund a held deal |
| `release_deal` | `POST /deals/{dealId}/release` | Release a funded held deal to the provider after deliverable validation; requires the buyer's ReleaseApproval signature (`release_signature` param — this server holds no keys, the buyer signs externally) |
| `refund_deal` | `POST /deals/{dealId}/refund` | Permissionless full-principal refund after expiry |
| `get_revenue` | `GET /revenue` | Revenue totals/breakdowns (`range` = day/week/month/all) |
| `get_revenue_for_deal` | `GET /revenue/{dealId}` | One deal's recorded fee breakdown |

**Live-vs-branch availability (verified against the live worker):** the live
worker is `6.6.0-sepolia-free`. `/fees/quote`, `/revenue`, and `/registry`
ship with worker `7.1.0-monetized` (the branch the SDKs target) and are not
deployed yet — the live worker answers `404 {"error":"NOT_FOUND",...}`.

- `get_revenue` / `get_revenue_for_deal` pass that 404 through verbatim;
  they will start returning data the day the 7.1.0 worker deploys.
- `get_fees_quote` falls back on a 404 to the SDK's local mirror of the fee
  schedule (`src/utils/fees.ts`) and labels the result
  `"source": "local-mirror"` (volume-tier/premium adjustments need buyer
  state and are not applied in the fallback). Worker answers are labeled
  `"source": "worker"`.

Worker error bodies are never swallowed: any non-2xx response comes back as
`{"httpStatus": <code>, "workerError": <the worker's exact JSON>}`.

## The deal flow

1. `create_deal(payer, payee, amount, expected_schema)` — under 25 USDC the
   deal is *instant*; 25 USDC and up it is *held*.
2. **Sign** (external — see the limitation below).
3. `settle_deal(deal_id, signature, deliverable_payload)` — instant deals
   settle atomically (`SETTLED` + txHash); held deals fund the vault
   (`FUNDED_PENDING_RELEASE`).
4. Held deals finish with `release_deal` (before expiry) or `refund_deal`
   (after expiry). `get_deal_status` tracks everything throughout.

## Signing limitation — this server holds NO keys

The server never holds, asks for, or sees a private key, and it cannot sign
anything. That is by design, mirroring the Paylane SDKs: **the buyer signs
client-side.**

- `create_deal`'s response contains `sign.dealIntent` — the exact EIP-712
  typed data (domain `A2AEscrowMonopolyEngine` v6, chainId 84532,
  verifyingContract = the vault) that the buyer must sign — and
  `sign.permit`, which says whether an EIP-2612 USDC permit signature is
  also required (only when the buyer hasn't already approved the vault).
- Sign with whatever holds the buyer's key: their wallet, `cast wallet sign`,
  `eth_account`, viem — outside this server.
- Pass the resulting `0x…` signature (and the permit object, if one was
  required) to `settle_deal`. The signature is the authorization; the server
  is only the messenger.
- Before signing, a careful buyer verifies the deal terms per the discovery
  doc's `beforeYouSign` checks (termsHash / nonce / dealId recomputation).
- EOA signatures only — the current vault does not accept ERC-1271
  smart-wallet signatures.

## Transport notes (both verified live)

- The server sends `User-Agent: PaylaneMCP/1.0` — Cloudflare rejects the
  default Python-urllib UA with a 403.
- HTTP goes through `requests` (urllib3); plain urllib streams can be
  truncated mid-body behind some egress proxies (observed with the ~10 KB
  discovery document). urllib remains as a fallback if `requests` is absent.
