// Schema validation checks — run with: npx tsx test/schema.ts
//
// Regression suite for the 2026-12-27 production outage: ajv compile()
// uses `new Function`, which Cloudflare Workers forbids, so POST /deals
// 400ed and settle validation would have thrown in prod while Node
// tests passed. The first checks therefore run with eval/Function
// stubbed to throw, simulating the Workers runtime.
declare const process: { exit(code: number): never };
import { deliverableErrors, schemaProblem } from '../src/utils/schema';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) {
    passed++;
    console.log(`ok - ${name}`);
  } else {
    failed++;
    console.log(`FAIL - ${name}`);
  }
}

const PROOF_SCHEMA = {
  type: 'object',
  properties: { proof: { type: 'string' }, ts: { type: 'number' } },
  required: ['proof', 'ts'],
  additionalProperties: false
};

// --- Workers simulation: code generation from strings is banned ---
const realEval = globalThis.eval;
const realFunction = globalThis.Function;
const banned = () => {
  throw new Error('Code generation from strings disallowed for this context');
};
(globalThis as any).eval = banned;
(globalThis as any).Function = banned;
try {
  check('no-eval: proof schema accepted', schemaProblem(PROOF_SCHEMA) === null);
  check(
    'no-eval: valid deliverable passes',
    deliverableErrors(PROOF_SCHEMA, { proof: 'paylane-mainnet-first-deal', ts: 1766837660 }) === null
  );
  check(
    'no-eval: invalid deliverable fails',
    deliverableErrors(PROOF_SCHEMA, { proof: 5, ts: 'x', extra: true }) !== null
  );
  check(
    'no-eval: missing required fails',
    deliverableErrors(PROOF_SCHEMA, { proof: 'x' }) !== null
  );
} finally {
  (globalThis as any).eval = realEval;
  (globalThis as any).Function = realFunction;
}

// --- Schema acceptance / rejection at creation ---
check('boolean schema rejected', schemaProblem(true) !== null);
check('non-object schema rejected', schemaProblem('nope') !== null);
check('$async rejected', schemaProblem({ $async: true, type: 'string' }) !== null);
check('unknown type name rejected (meta-schema)', schemaProblem({ type: 'nope' }) !== null);
check('required not array rejected (meta-schema)', schemaProblem({ type: 'object', required: 'x' }) !== null);
check(
  'exclusiveMinimum boolean rejected (draft-07 meta-schema)',
  schemaProblem({ type: 'number', minimum: 5, exclusiveMinimum: true }) !== null
);
check('external $ref rejected', schemaProblem({ $ref: 'https://example.com/s.json' }) !== null);
check('unresolvable local $ref rejected', schemaProblem({ $ref: '#/definitions/nope' }) !== null);
check(
  'resolvable local $ref accepted',
  schemaProblem({
    definitions: { a: { type: 'string' } },
    type: 'object',
    properties: { x: { $ref: '#/definitions/a' } }
  }) === null
);
check('recursive local $ref accepted', schemaProblem({ type: 'object', properties: { child: { $ref: '#' } } }) === null);
check('nested-quantifier pattern rejected (ReDoS)', schemaProblem({ type: 'string', pattern: '(a+)+$' }) !== null);
check('overlong pattern rejected', schemaProblem({ type: 'string', pattern: 'a'.repeat(201) }) !== null);
check('uncompilable pattern rejected', schemaProblem({ type: 'string', pattern: '([' }) !== null);
check(
  'pathological nesting rejected',
  schemaProblem(JSON.parse('{"a":'.repeat(6000) + '1' + '}'.repeat(6000))) !== null
);

// --- Deliverable validation semantics ---
check(
  'local $ref enforced',
  deliverableErrors(
    { definitions: { a: { type: 'string' } }, type: 'object', properties: { x: { $ref: '#/definitions/a' } } },
    { x: 5 }
  ) !== null
);
check('pattern enforced', deliverableErrors({ type: 'string', pattern: '^a+$' }, 'bbb') !== null);
check('enum enforced', deliverableErrors({ enum: ['a', 'b'] }, 'c') !== null);
check('const enforced', deliverableErrors({ const: 42 }, 41) !== null);
check(
  'if/then enforced',
  deliverableErrors({ if: { properties: { a: { const: 1 } } }, then: { required: ['b'] } }, { a: 1 }) !== null
);
check(
  'boolean subschema false enforced',
  deliverableErrors({ type: 'object', properties: { a: false } }, { a: 1 }) !== null
);
check('format asserted (stricter than ajv-no-formats)', deliverableErrors({ type: 'string', format: 'email' }, 'nope') !== null);
check('valid email passes format', deliverableErrors({ type: 'string', format: 'email' }, 'a@b.co') === null);
check('unknown format ignored', deliverableErrors({ type: 'string', format: 'frobnicate' }, 'x') === null);
check(
  'errors carry instancePath/keyword/message',
  (() => {
    const errs = deliverableErrors(PROOF_SCHEMA, { proof: 5, ts: 1 });
    return !!errs && errs.length > 0 && errs.every((e) => typeof e.message === 'string' && typeof e.keyword === 'string');
  })()
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
