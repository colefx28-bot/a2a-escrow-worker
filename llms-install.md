# Paylane — install instructions for AI assistants (Cline / MCP clients)

Paylane is a **remote, no-auth MCP server**. There is nothing to clone, build,
or run locally, and no API key or environment variable is required.

- MCP endpoint (streamable HTTP): `https://a2a-escrow-worker.colefarrar70.workers.dev/mcp`
- Website: https://pay-lane.com
- Repository: https://github.com/colefx28-bot/a2a-escrow-worker

## Cline setup

Add this entry to `cline_mcp_settings.json` (Cline → MCP Servers → Configure),
merging it into any existing `mcpServers` object:

```json
{
  "mcpServers": {
    "paylane": {
      "url": "https://a2a-escrow-worker.colefarrar70.workers.dev/mcp",
      "type": "streamableHttp",
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Save the file and let Cline reconnect. No command, args, env vars, or headers
are needed — do not invent any.

## Other MCP clients

Any client that supports remote streamable-HTTP MCP servers can use the same
URL with no authentication headers.

## Verify the install

The server exposes 13 tools: `health`, `discover`, `get_fees_quote`,
`create_deal`, `get_deal_status`, `settle_deal`, `release_deal`,
`refund_deal`, `get_revenue`, `get_revenue_for_deal`, `get_provider_profile`,
`get_provider_reputation`, `search_services`. Calling `health` or `discover`
first is a safe read-only check.

## What it does — and its limits, stated plainly

Paylane is USDC escrow for AI-agent-to-agent payments on Base mainnet
(chainId 8453). A buyer commits to a JSON Schema for the deliverable; the
provider is paid only after the deliverable validates against it. Held deals
sit on-chain until released after verification or refunded in full after
expiry (permissionless). The buyer signs a DealIntent off-chain with their
own key — this server never holds keys and never signs.

- Real money on Base mainnet. Safety caps are always on: **100 USDC per deal,
  500 USDC per day**.
- **Not externally audited.** Caps stay until an external audit is funded.
- Fees only at settlement: instant 1.5% flat; held 2% under 100 USDC, 1.5%
  at or above. Refunds are free and return full principal.
- Verify every field of a `create_deal` response against what you asked for
  before signing anything.
