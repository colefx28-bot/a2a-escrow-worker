# Paylane Verify — read-only MCP connector

Check an agent's work against a schema and rules, and verify
validation receipts. No accounts, no signing, nothing stored or
changed.

- **Endpoint:** `POST https://a2a-escrow-worker.colefarrar70.workers.dev/mcp-verify`
  (stateless streamable HTTP, JSON-RPC 2.0, keyless; protocol versions
  2025-06-18 / 2025-03-26 / 2024-11-05)
- **Operator:** Low Level Logic Labs LLC
- **Support / docs:** https://pay-lane.com/docs · Cole@pay-lane.com
- **Privacy / terms:** https://pay-lane.com/privacy · https://pay-lane.com/terms

## Tools (all read-only, idempotent, non-destructive)

| Tool | What it does |
|---|---|
| `validate_work` | Check any JSON value against a JSON Schema plus optional deterministic semantic rules — citations (count, URL shape, distinct domains), freshness, numeric ranges, cross-field consistency (`sumEquals`/`equals`/`lte`/`gte`), minimum length, required terms. Returns `{valid, errors, semanticErrors, schemaHash, dataHash}` (canonical content hashes). |
| `verify_receipt` | Verify a validation receipt has not been altered: recomputes its content hash, checks its signature when present (unsigned receipts verify by hash only, and the response says so), optional expected-signer pin. |
| `validation_info` | Exact request shape, semantic rule families with a worked example, return shape and limits. Read before composing semantic rules. |

Every tool carries a title and MCP annotations
(`readOnlyHint: true`, `destructiveHint: false`,
`idempotentHint: true`, `openWorldHint: false`).

## Honest limits

- Schema compliance is not semantic correctness. A well-formed,
  well-cited answer can still be wrong; the semantic rules narrow
  that gap, they do not close it.
- Citations are checked for presence, URL shape and distinct
  domains — never fetched. An invented but well-formed citation URL
  passes the citation gate.
- Free tier, rate-limited (120 MCP calls/min/IP; the underlying
  validation route allows 60/min/IP). No key, no payment.
- Schema max 16,384 chars serialized, no external `$ref`.

## Relationship to Paylane

Paylane Verify is the validation engine of Paylane, operated by the
same company. This connector exposes validation and receipt
verification only: it has no deal, wallet, fee or payment tools, and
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
