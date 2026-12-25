// Thin re-export so the agent.json sdk.typescript path (sdk/paylane.ts) resolves.
// The implementation lives in src/sdk/index.ts.
export * from '../src/sdk/index';
export { PaylaneClient as default } from '../src/sdk/index';
