<!-- mcp-name: io.github.colefx28-bot/paylane -->

# Paylane MCP Server

An [MCP](https://modelcontextprotocol.io) (Model Context Protocol) server that
wraps the live **Paylane** escrow worker API, so any MCP-capable AI agent can
use Paylane — USDC escrow for agent-to-agent payments on Base — as a tool
instead of hand-rolling HTTP calls.

- Website: https://pay-lane.com
- Worker API: `https://a2a-escrow-worker.colefarrar70.workers.dev`
- Network: **Base MAINNET (chainId 8453) — REAL USDC.** Caps 100 USDC/deal,
  500 USDC/day. **Not externally audited.** A signature passed to
  `settle_deal` authorizes a real-money settlement — verify the deal terms
  in the `create_deal` response (payer, payee, amount, mode) against what
  you asked for before signing anything.
- Vault (v1, configured): `0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d` ·
  USDC: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (6 decimals; amounts are
  atomic strings, 1 USDC = `"1000000"`)
- Fees: instant 150 bps flat; held 200 bps under 100 USDC, 150 bps at/above
  (decided 2026-12-23); minimum fee 0.001 USDC on instant settlements / 0.01 USDC on held settlements, capped at the amount; only at
  settlement; refunds return full principal, no fee.

## Install & run

Not on PyPI yet. Install from GitHub (console command `paylane-mcp`):

```bash
pip install "git+https://github.com/colefx28-bot/a2a-escrow-worker#subdirectory=mcp"
paylane-mcp                                  # stdio transport
```

From a source checkout of
[colefx28-bot/a2a-escrow-worker](https://github.com/colefx28-bot/a2a-escrow-worker):

```bash
cd a2a-escrow-worker/mcp
python3 -m venv .venv
.venv/bin/pip install .                      # or: pip install -r requirements.txt
.venv/bin/paylane-mcp                        # stdio transport
# no-install fallback (deps only): .venv/bin/python server.py
```

Optional: point the server at another worker (e.g. a local branch worker)
with the `PAYLANE_BASE_URL` environment variable. Default is the live worker
above. The value must be a bare `https://` origin (`http://` only for
loopback) — it decides where buyer signatures and permits are sent, so the
server refuses userinfo, paths, and plaintext non-loopback URLs.

### Sample MCP client config

For Claude Desktop, Cursor, or any MCP client that takes a `mcpServers`
block:

```json
{
  "mcpServers": {
    "paylane": {
      "command": "uvx",
      "args": ["--from", "git+https://github.com/colefx28-bot/a2a-escrow-worker#subdirectory=mcp", "paylane-mcp"],
      "env": {
        "PAYLANE_BASE_URL": "https://a2a-escrow-worker.colefarrar70.workers.dev"
      }
    }
  }
}
```

(With a pip install instead of uvx: `"command": "paylane-mcp", "args": []`.)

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
| `get_provider_profile` | `GET /providers/{address}` | Full provider profile: stats, settled volume, services, validation record (aggregate-only) |
| `get_provider_reputation` | `GET /providers/{address}/reputation` | Provider reputation summary from schema-validated settled deals |
| `search_services` | `GET /services?provider&taskType&q` | Search service listings (each with providerStats; listings unmoderated) |

**Availability:** the live worker is `7.1.0-monetized` on Base mainnet;
`/fees/quote`, `/revenue`, and `/registry` are live. Against an older
self-hosted worker, `get_revenue` / `get_revenue_for_deal` pass a 404
through verbatim, and `get_fees_quote` falls back on a 404 to a local mirror
of the v1 fee schedule (no volume/premium/referrer adjustments — those are
v2-vault-only and the configured v1 vault applies none of them), labeled
`"source": "local-mirror"`. Worker answers are labeled `"source": "worker"`.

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
  typed data (domain `A2AEscrowMonopolyEngine` v6, chainId 8453,
  verifyingContract = the v1 vault above) that the buyer must sign — and
  `sign.permit`, which says whether an EIP-2612 USDC permit signature is
  also required (only when the buyer hasn't already approved the vault).
- Sign with whatever holds the buyer's key: their wallet, `cast wallet sign`,
  `eth_account`, viem — outside this server.
- Pass the resulting `0x…` signature (and the permit object, if one was
  required) to `settle_deal`. The signature is the authorization; the server
  is only the messenger.
- Before signing, a careful buyer verifies the typed data against the
  deal they asked for: buyer, provider, amount, mode, expiry, and the
  domain's chainId/verifyingContract. Whoever controls the worker response
  controls what you are asked to sign.
- Buyer signatures go through OpenZeppelin `SignatureChecker`: EOA (ECDSA)
  and ERC-1271 contract-wallet buyers are both accepted.

## Transport notes (both verified live)

- The server sends `User-Agent: PaylaneMCP/1.0` — Cloudflare rejects the
  default Python-urllib UA with a 403.
- HTTP goes through `requests` (urllib3); plain urllib streams can be
  truncated mid-body behind some egress proxies (observed with the ~10 KB
  discovery document). urllib remains as a fallback if `requests` is absent.

## Identity & proof

- ERC-8004 Identity Registry (Base): agentId `1242894`, registry
  `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`.
- First mainnet deal settled Dec 27, 2026 (1 USDC instant):
  `0x16d7e77cd8999d8c33e186c798a8c46d3308a53531489979a5ec7eeb160317f3`.

## License

MIT — see [LICENSE](LICENSE). This package only; the Paylane
worker/contracts remain all rights reserved.
