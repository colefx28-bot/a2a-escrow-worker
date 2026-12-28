// Deliverable JSON Schema validation — Workers-safe (no eval/codegen).
//
// Root cause of the 2026-12-27 mainnet proof-deal failure: this used to
// be ajv, whose compile() generates validator code with `new Function`.
// Cloudflare Workers forbids code generation from strings, so every
// POST /deals (compile-check added 2026-12-25) and every settle/release
// validation threw "Code generation from strings disallowed for this
// context" in production. Local tests passed because Node allows eval.
// The Sepolia proof predated the compile-check / ran off-Workers.
//
// Replacement: @cfworker/json-schema, a pure interpreter built for
// Workers (no eval), draft-07 to match ajv's previous default.
//
// Parity notes vs ajv:
// - Invalid schemas are rejected at creation by validating the schema
//   against the draft-07 meta-schema (ajv did this inside compile()).
// - Known `format` values are now ASSERTED (ajv without ajv-formats
//   ignored them). Stricter: a schema promising format:"email" now
//   actually requires an email-shaped string. Unknown formats ignored,
//   same as before.
// - External $refs are rejected at creation (ajv would have thrown
//   "can't resolve reference" at compile; the interpreter throws at
//   validate time, which is too late). Local refs must resolve.
// - Error objects are {instancePath, keyword, message} (ajv-shaped
//   enough for API consumers; exact ajv params/schemaPath are gone).
//
// Hardening preserved from the 2026-12-27 security review:
// - Boolean top-level schemas rejected (`true` accepts anything).
// - $async rejected (async validator Promise is always truthy).
// - Catastrophic-regex nested quantifiers rejected; pattern length cap.
// - Node-count cap against pathological nesting.
// Added: pattern must compile as a JS RegExp (interpreter throws at
// validate time otherwise), external/unresolvable $ref rejection.
import { Validator } from '@cfworker/json-schema';
import { semanticErrors, semanticProblem } from './semantic';

// Draft-07 meta-schema (json-schema.org), embedded so schema validity
// can be checked with the same interpreter — no network fetch.
const DRAFT07_META_SCHEMA: Record<string, unknown> = {
  "$schema": "http://json-schema.org/draft-07/schema#",
  "$id": "http://json-schema.org/draft-07/schema#",
  "title": "Core schema meta-schema",
  "definitions": {
    "schemaArray": {
      "type": "array",
      "minItems": 1,
      "items": {"$ref": "#"}
    },
    "nonNegativeInteger": {
      "type": "integer",
      "minimum": 0
    },
    "nonNegativeIntegerDefault0": {
      "allOf": [{"$ref": "#/definitions/nonNegativeInteger"}, {"default": 0}]
    },
    "simpleTypes": {
      "enum": ["array", "boolean", "integer", "null", "number", "object", "string"]
    },
    "stringArray": {
      "type": "array",
      "items": {"type": "string"},
      "uniqueItems": true,
      "default": []
    }
  },
  "type": ["object", "boolean"],
  "properties": {
    "$id": {
      "type": "string",
      "format": "uri-reference"
    },
    "$schema": {
      "type": "string",
      "format": "uri"
    },
    "$ref": {
      "type": "string",
      "format": "uri-reference"
    },
    "$comment": {
      "type": "string"
    },
    "title": {
      "type": "string"
    },
    "description": {
      "type": "string"
    },
    "default": true,
    "readOnly": {
      "type": "boolean",
      "default": false
    },
    "examples": {
      "type": "array",
      "items": true
    },
    "multipleOf": {
      "type": "number",
      "exclusiveMinimum": 0
    },
    "maximum": {
      "type": "number"
    },
    "exclusiveMaximum": {
      "type": "number"
    },
    "minimum": {
      "type": "number"
    },
    "exclusiveMinimum": {
      "type": "number"
    },
    "maxLength": {"$ref": "#/definitions/nonNegativeInteger"},
    "minLength": {"$ref": "#/definitions/nonNegativeIntegerDefault0"},
    "pattern": {
      "type": "string",
      "format": "regex"
    },
    "additionalItems": {"$ref": "#"},
    "items": {
      "anyOf": [{"$ref": "#"}, {"$ref": "#/definitions/schemaArray"}],
      "default": true
    },
    "maxItems": {"$ref": "#/definitions/nonNegativeInteger"},
    "minItems": {"$ref": "#/definitions/nonNegativeIntegerDefault0"},
    "uniqueItems": {
      "type": "boolean",
      "default": false
    },
    "contains": {"$ref": "#"},
    "maxProperties": {"$ref": "#/definitions/nonNegativeInteger"},
    "minProperties": {"$ref": "#/definitions/nonNegativeIntegerDefault0"},
    "required": {"$ref": "#/definitions/stringArray"},
    "additionalProperties": {"$ref": "#"},
    "definitions": {
      "type": "object",
      "additionalProperties": {"$ref": "#"},
      "default": {}
    },
    "properties": {
      "type": "object",
      "additionalProperties": {"$ref": "#"},
      "default": {}
    },
    "patternProperties": {
      "type": "object",
      "additionalProperties": {"$ref": "#"},
      "propertyNames": {"format": "regex"},
      "default": {}
    },
    "dependencies": {
      "type": "object",
      "additionalProperties": {
        "anyOf": [{"$ref": "#"}, {"$ref": "#/definitions/stringArray"}]
      }
    },
    "propertyNames": {"$ref": "#"},
    "const": true,
    "enum": {
      "type": "array",
      "items": true,
      "minItems": 1,
      "uniqueItems": true
    },
    "type": {
      "anyOf": [
        {"$ref": "#/definitions/simpleTypes"},
        {
          "type": "array",
          "items": {"$ref": "#/definitions/simpleTypes"},
          "minItems": 1,
          "uniqueItems": true
        }
      ]
    },
    "format": {"type": "string"},
    "contentMediaType": {"type": "string"},
    "contentEncoding": {"type": "string"},
    "if": {"$ref": "#"},
    "then": {"$ref": "#"},
    "else": {"$ref": "#"},
    "allOf": {"$ref": "#/definitions/schemaArray"},
    "anyOf": {"$ref": "#/definitions/schemaArray"},
    "oneOf": {"$ref": "#/definitions/schemaArray"},
    "not": {"$ref": "#"}
  },
  "default": true
};

const NESTED_QUANTIFIER = /\([^)]*[+*][^)]*\)[+*{]/;
const MAX_SCHEMA_NODES = 5000;
const MAX_PATTERN_CHARS = 200;

function resolveLocalRef(root: unknown, ref: string): boolean {
  // Only fragment refs reach here ('#', '#/definitions/x', ...).
  const fragment = ref.slice(1);
  if (fragment === '') return true;
  if (!fragment.startsWith('/')) return false; // plain-name fragments unsupported
  let node: any = root;
  for (const rawPart of fragment.slice(1).split('/')) {
    let part: string;
    try {
      part = decodeURIComponent(rawPart).replace(/~1/g, '/').replace(/~0/g, '~');
    } catch {
      return false;
    }
    if (node === null || typeof node !== 'object') return false;
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/.test(part) || Number(part) >= node.length) return false;
      node = node[Number(part)];
    } else {
      if (!Object.prototype.hasOwnProperty.call(node, part)) return false;
      node = node[part];
    }
  }
  return true;
}

/**
 * Returns a human-readable problem with the schema, or null if the
 * schema is acceptable and safe to validate against at settle time.
 */
export function schemaProblem(schema: unknown): string | null {
  let cacheKey: string | null = null;
  try {
    const serialized = JSON.stringify(schema);
    if (typeof serialized === 'string' && serialized.length <= MAX_CACHED_SCHEMA_CHARS) cacheKey = serialized;
  } catch {
    cacheKey = null;
  }
  if (cacheKey !== null) {
    const hit = lruGet(problemCache, cacheKey);
    if (hit !== undefined) return hit;
  }
  const problem = schemaProblemUncached(schema);
  if (cacheKey !== null) lruSet(problemCache, cacheKey, problem);
  return problem;
}

function schemaProblemUncached(schema: unknown): string | null {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return 'expectedSchema must be a JSON Schema object (boolean schemas are not accepted: `true` would accept any deliverable).';
  }
  const stack: unknown[] = [schema];
  let nodes = 0;
  while (stack.length) {
    const node: any = stack.pop();
    if (++nodes > MAX_SCHEMA_NODES) return 'expectedSchema is too deeply nested.';
    if (node && typeof node === 'object') {
      if (node.$async) return 'Async JSON Schemas ($async) are not supported.';
      if (typeof node.$ref === 'string') {
        if (!node.$ref.startsWith('#')) {
          return 'External $ref in expectedSchema is not supported; inline the referenced schema or use a local (#/...) reference.';
        }
        if (!resolveLocalRef(schema, node.$ref)) {
          return `expectedSchema $ref "${node.$ref}" does not resolve within the schema.`;
        }
      }
      for (const k of ['pattern', 'patternProperties']) {
        const v = node[k];
        const patterns = k === 'pattern' ? [v] : v && typeof v === 'object' ? Object.keys(v) : [];
        for (const pat of patterns) {
          if (typeof pat !== 'string') continue;
          if (pat.length > MAX_PATTERN_CHARS) return 'Schema pattern exceeds 200 characters.';
          if (NESTED_QUANTIFIER.test(pat)) {
            return 'Schema pattern contains a nested quantifier (catastrophic-backtracking risk) and is not accepted.';
          }
          try {
            new RegExp(pat, 'u');
          } catch {
            return `Schema pattern "${pat}" is not a valid regular expression.`;
          }
        }
      }
      for (const v of Object.values(node)) stack.push(v);
    }
  }
  // Meta-schema validation: catches structurally invalid schemas
  // (unknown type names, required not an array, etc.) that the
  // interpreter would otherwise silently mis-validate against.
  const semProblem = semanticProblem((schema as any)['x-paylane-semantic']);
  if (semProblem) return semProblem;
  const meta = metaValidator().validate(schema);
  if (!meta.valid) {
    const first = meta.errors[0];
    return `expectedSchema is not a valid JSON Schema (draft-07): ${first ? `${first.instanceLocation} ${first.error}` : 'meta-schema mismatch'}`;
  }
  return null;
}

// Validator caching (hardening pass): constructing a Validator
// dereferences the whole schema; settle/release re-validated the same
// stored schema on every call, and schemaProblem rebuilt the
// meta-schema validator per deal creation. Validators are pure
// interpreters — validate() keeps no per-call state on the instance —
// so reuse is safe. Bounded LRU keyed by the serialized schema
// (schemas are capped at 16 KiB at creation; larger keys are not
// cached). Keying on the serialization, not object identity, means a
// mutated schema object can never hit a stale entry.
const MAX_CACHED_VALIDATORS = 64;
const MAX_CACHED_SCHEMA_CHARS = 16_384;
const validatorCache = new Map<string, Validator>();
const problemCache = new Map<string, string | null>();
let metaValidatorInstance: Validator | null = null;
let validatorCacheHits = 0;
let validatorCacheMisses = 0;

function metaValidator(): Validator {
  if (!metaValidatorInstance) {
    metaValidatorInstance = new Validator(DRAFT07_META_SCHEMA as any, '7', false);
  }
  return metaValidatorInstance;
}

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}
function lruSet<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_CACHED_VALIDATORS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function cachedValidator(schema: unknown): Validator {
  let key: string | null = null;
  try {
    const serialized = JSON.stringify(schema);
    if (typeof serialized === 'string' && serialized.length <= MAX_CACHED_SCHEMA_CHARS) key = serialized;
  } catch {
    key = null;
  }
  if (key === null) return new Validator(schema as any, '7', false);
  const hit = lruGet(validatorCache, key);
  if (hit) {
    validatorCacheHits++;
    return hit;
  }
  validatorCacheMisses++;
  const validator = new Validator(schema as any, '7', false);
  lruSet(validatorCache, key, validator);
  return validator;
}

/** Cache observability for tests/ops; counts only, no schema content. */
export function schemaValidatorCacheStats(): { validators: number; problems: number; hits: number; misses: number } {
  return {
    validators: validatorCache.size,
    problems: problemCache.size,
    hits: validatorCacheHits,
    misses: validatorCacheMisses
  };
}

export interface DeliverableError {
  instancePath: string;
  keyword: string;
  message: string;
}

/** Returns null when the deliverable is valid, else the error list. */
export function deliverableErrors(schema: unknown, payload: unknown): DeliverableError[] | null {
  const result = cachedValidator(schema).validate(payload);
  const schemaErrs: DeliverableError[] = result.valid ? [] :
    (!result.errors.length ? [{ instancePath: '', keyword: 'schema', message: 'schema mismatch' }] :
    result.errors.map((e) => ({
      instancePath: e.instanceLocation === '#' ? '' : e.instanceLocation.replace(/^#/, ''),
      keyword: e.keyword,
      message: e.error
    })));
  // Semantic gates committed in the schema (x-paylane-semantic) run on
  // every settle/release path through here — schema-valid but stale,
  // uncited, or inconsistent deliverables do not release funds.
  const semErrs = semanticErrors((schema as any)?.['x-paylane-semantic'], payload);
  const all = [...schemaErrs, ...semErrs];
  return all.length ? all : null;
}
