# Paylane framework integrations

Tool wrappers that let an agent framework pay through [Paylane](https://pay-lane.com) escrow
(USDC on Base mainnet, schema-verified settlement, held escrow,
permissionless refunds). Both packages expose the same 8 tools over the
same worker API, with the same signer model: **signing happens only on the
caller's machine** (env-var key, callback/KMS signer, or pre-signed
signature from the host app) — the model never sees a key.

| Package | Framework | Registry name (planned) |
|---|---|---|
| [`langchain/`](langchain/) | LangChain (Python) | `paylane-langchain` (PyPI) |
| [`vercel-ai/`](vercel-ai/) | Vercel AI SDK (TypeScript) | `paylane-vercel-ai` (npm) |
| [`n8n/`](n8n/) | n8n community node (TypeScript) | `n8n-nodes-paylane` (npm) |
| [`zapier/`](zapier/) | Zapier Platform CLI app (prep, not registered) | — (Zapier app directory, after review) |

Tools: `paylane_health`, `paylane_discover`, `paylane_quote_fees`,
`paylane_create_deal`, `paylane_get_deal`, `paylane_settle_deal`,
`paylane_release_deal`, `paylane_refund_deal`.

The n8n node and Zapier app are the no-code surface over the same API
with **auth: none** (the API is keyless): create deal, get deal, get
receipt, quote fees, health. They never hold keys, so they cannot
settle/release — Create Deal returns the typed data the buyer signs in
their own agent/host app. No Zapier triggers yet (no webhook surface;
poll Get Receipt instead). Sepolia sandbox for all four:
https://pay-lane.com/#sandbox (run your own worker; no hosted testnet
endpoint).

**Status:** live on Base mainnet (chainId 8453). Caps **100 USDC/deal,
500 USDC/day**. **Not externally audited** — caps stay until an audit is
funded and done. Fees: instant 1.5% flat; held 2% under 100 USDC, 1.5%
at/above; refunds free, full principal. Discovery:
`/.well-known/agent.json`, `/.well-known/agent-card.json`,
`/.well-known/agent-registration.json` (ERC-8004 agentId 1242894) on
https://a2a-escrow-worker.colefarrar70.workers.dev

These live in the worker repo (not a separate repo) so the API surface,
fee schedule, and caps stay in one place and version together. They are
standalone packages — neither imports worker source — so publishing does
not touch the worker deploy bundle.

## Tests (mocked HTTP, no network, no real keys)

```bash
cd langchain && python -m unittest discover -s tests -v   # 24 tests
cd vercel-ai && npm install && npm test                   # 16 tests
cd n8n && npm install && npm test                         # 5 tests + tsc build
cd zapier && npm test                                     # 6 tests, no deps needed
```

## Publishing (owner steps — not done yet)

Nothing here is published. To publish, the repo owner needs registry
accounts. Both names checked unclaimed on 2026-12-27 (npm registry 404,
PyPI no distribution) — recheck at publish time, names are first-come:

**PyPI (`paylane-langchain`)**
1. Create/verify a PyPI account (2FA), check the name is free.
2. `cd integrations/langchain && python -m build`
3. `python -m twine upload dist/*` (or set up PyPI Trusted Publishing
   from GitHub Actions for this repo — preferred, no long-lived token).

**npm (`paylane-vercel-ai`)**
1. Create/verify an npm account (2FA), check the name is free
   (or create an org and publish scoped, e.g. `@paylane/vercel-ai` —
   rename in `package.json` first).
2. `cd integrations/vercel-ai && npm install && npm test && npm run build`
3. `npm publish --access public` (unscoped names are public by default;
   scoped needs the flag).

**npm (`n8n-nodes-paylane`)** — name checked unclaimed 2026-12-27
(registry 404). `cd integrations/n8n && npm install && npm test &&
npm publish --access public`; n8n Cloud availability additionally
needs n8n verification.

**Zapier** — prep only, not registered. Owner steps (developer
account, `zapier register`, push, app review) are in
[`zapier/README.md`](zapier/README.md). `.zapierapprc` is
account-specific and gitignored — never commit it.

Bump `version` in `pyproject.toml` / `package.json` (and
`paylane_langchain.__version__`) together on each release.
