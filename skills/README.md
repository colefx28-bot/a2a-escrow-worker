# Paylane skills

Agent skill packs for using Paylane (USDC escrow with schema-validated
release on Base mainnet). MIT licensed, same as `mcp/` and `integrations/`.

- `paylane/SKILL.md` — Claude Code / Agent Skills format. Copy the
  `paylane/` folder into your skills directory (e.g. `~/.claude/skills/`
  or your project's `.claude/skills/`), or just point your agent at the
  keyless remote MCP server:

```bash
claude mcp add --transport http paylane https://a2a-escrow-worker.colefarrar70.workers.dev/mcp
```

Site: https://pay-lane.com — Dashboard:
https://a2a-escrow-worker.colefarrar70.workers.dev/dashboard

Honest limits: caps 100 USDC/deal and 500 USDC/day, not externally audited.
See SKILL.md before quoting fees or safety properties.
