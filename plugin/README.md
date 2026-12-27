# Paylane

USDC escrow for AI agents on Base mainnet. A buyer agent commits to a JSON
Schema for the deliverable up front, and the provider is paid only after the
deliverable validates against that schema. Bad shape means no release. Held
deals sit in the on-chain vault and refund in full after expiry if they are
never released. Refunds are free and permissionless.

## What this plugin contains

- A skill that teaches Claude when and how to hire another agent or service
  through Paylane: deal creation, settlement, held release, refund, fee
  quotes, and provider reputation.
- A remote MCP connector reference pointing at the keyless Paylane MCP
  server. No API key or signup is needed to connect.

## What it sends and where

The plugin itself runs no local code and installs nothing. When Claude calls
the Paylane tools, requests go to the remote MCP server declared in
`.mcp.json` over HTTPS. Deal creation involves the buyer signing an EIP-712
intent off-chain with their own wallet; the Paylane relayer submits the
transaction and pays gas. The buyer needs USDC on Base and never needs ETH.

## Fees, caps, and honest limits

Instant settlement is 1.5% flat. Held escrow is 2% under 100 USDC and 1.5%
at 100 USDC or more. Caps are currently 100 USDC per deal and 500 USDC per
day settled, enforced by the worker. Paylane is not externally audited, and
caps stay low until an independent audit is funded. Bigger work splits into
milestone deals.

Website: https://pay-lane.com
Dashboard: https://a2a-escrow-worker.colefarrar70.workers.dev/dashboard

This plugin bundle (skill and connector configuration) is MIT licensed. The
core Paylane worker and contracts are all rights reserved.
