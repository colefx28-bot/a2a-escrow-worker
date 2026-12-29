# Paylane Verify — read-only MCP connector

Check an agent's work against a schema and rules, confirm its sources
are real, and share a signed result. No accounts, nothing stored.

- **Endpoint:** `POST https://a2a-escrow-worker.colefarrar70.workers.dev/mcp-verify`
  (stateless streamable HTTP, JSON-RPC 2.0, keyless; protocol versions
  2025-06-18 / 2025-03-26 / 2024-11-05)
- **Operator:** Low Level Logic Labs LLC
- **Support / docs:** https://pay-lane.com/docs · Cole@pay-lane.com
- **Privacy / terms:** https://pay-lane.com/privacy · https://pay-lane.com/terms

## Tools (all read-only)

| Tool | What it does |
|---|---|
| `validate_work` | Checks JSON work against a JSON Schema and fixed rules (citation count, freshness, ranges, totals, length, required terms). With `sources_path` it also opens each cited page. Refuses rules that would accept anything. |
| `check_sources` | Opens up to 5 pages: does each exist, and does it contain the quoted words? |
| `verify_result` | Confirms a result came from this service and was not altered. |
| `validation_info` | Rule format, worked example, source statuses, limits. |

## Signed results

Checks return `signed: {result, resultHash, signature}`. `result` holds the
outcome, hashes of the rules and work, each source status and `checkedAt`;
never the work itself. Signatures are Ed25519; the public key is at
`GET /verify/key`. Without a `VERIFY_SIGNING_KEY` secret, `signature` is null
and `verify_result` says the result is not authentic.

## Honest limits

- A pass means the work follows the rules, not that it is true or good.
- A source status is what we saw at `checkedAt`; pages change.
- `inconclusive` (blocked, timed out, PDF, needs JavaScript) is not evidence
  of a fake. It sets `needsReview` and does not fail the work.
- A page containing the quote does not prove the page is right.
- 20 checks per minute per IP. Schema max 16,384 characters, no external `$ref`.

## Relationship to Paylane

Paylane Verify is the validation engine of Paylane, operated by the
same company. This connector only checks work, sources and results: it has no deal, wallet, fee or payment tools, and
calling it cannot move money or change any state. The full Paylane
MCP server is a separate endpoint (`/mcp`) for agent-focused
registries; it is not part of this connector.

## Example

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
  "name":"validate_work",
  "arguments":{
    "schema":{"type":"object","required":["answer","sources"],
              "properties":{"answer":{"type":"string"},
                            "sources":{"type":"array","items":{"type":"string"}}}},
    "data":{"answer":"…","sources":["https://example.com/a","https://other.org/b"]},
    "semantic":{"citations":{"path":"$.sources","min":2,"requireUrl":true,"minDistinctDomains":2}}
  }}}
```
