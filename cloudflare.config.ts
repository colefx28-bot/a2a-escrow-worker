import { bindings, defineConfig, triggers } from "cf/config";

/**
 * This migration needs manual work. Resolve every TODO in this file, then remove the error below.
 */
/**
 * TODO(@cloudflare): cf migrate: durable_objects.bindings[0]: The local Durable Object binding `IDEMPOTENCY_DO` references `IdempotencyDO`, but no live export could be inferred. Verify its `class_name`, then add its creation migration or declare a live export with the correct storage backend.
 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
 */
/**
 * TODO(@cloudflare): cf migrate: durable_objects.bindings[1]: The local Durable Object binding `RELAYER_QUEUE` references `RelayerQueue`, but no live export could be inferred. Verify its `class_name`, then add its creation migration or declare a live export with the correct storage backend.
 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
 */
/**
 * TODO(@cloudflare): cf migrate: durable_objects.bindings[2]: The local Durable Object binding `DEAL_EXPIRY` references `DealExpiryDO`, but no live export could be inferred. Verify its `class_name`, then add its creation migration or declare a live export with the correct storage backend.
 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
 */

export default defineConfig({
	worker: {
		name: "a2a-escrow-worker",
		compatibilityDate: "2026-08-15",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		triggers: [
			triggers.scheduled({
				schedule: "*/2 * * * *",
			}),
		],
		env: {
			BASE_RPC_URL: bindings.text("https://base-rpc.publicnode.com"),
			DAILY_VOLUME_CAP_USDC: bindings.text("500"),
			DESK_ENABLED: bindings.text("0"),
			FEE_SINK_ADDRESS: bindings.text("0x44b28353654bf6E94687aD3af17583263c2d6834"),
			MAX_DEAL_USDC: bindings.text("100"),
			RELAYER_ALLOW_MAINNET: bindings.text("1"),
			VAULT_ADDRESS: bindings.text("0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d"),
			DEALS_KV: bindings.kv({
				id: "3ee5fc8bc4c848cc9da86e546f23b93e",
			}),
			IDEMPOTENCY_DO: bindings.durableObject({
				/**
				 * cf migrate: `IDEMPOTENCY_DO` binds to `IdempotencyDO`, which this Worker exports. Use `exports.IdempotencyDO` from `cloudflare:workers` (or `ctx.exports.IdempotencyDO`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `IDEMPOTENCY_DO` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: "a2a-escrow-worker",
				exportName: "IdempotencyDO",
			}),
			RELAYER_QUEUE: bindings.durableObject({
				/**
				 * cf migrate: `RELAYER_QUEUE` binds to `RelayerQueue`, which this Worker exports. Use `exports.RelayerQueue` from `cloudflare:workers` (or `ctx.exports.RelayerQueue`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `RELAYER_QUEUE` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: "a2a-escrow-worker",
				exportName: "RelayerQueue",
			}),
			DEAL_EXPIRY: bindings.durableObject({
				/**
				 * cf migrate: `DEAL_EXPIRY` binds to `DealExpiryDO`, which this Worker exports. Use `exports.DealExpiryDO` from `cloudflare:workers` (or `ctx.exports.DealExpiryDO`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `DEAL_EXPIRY` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: "a2a-escrow-worker",
				exportName: "DealExpiryDO",
			}),
			CF_VERSION_METADATA: bindings.versionMetadata(),
		},
		/**
		 * TODO(@cloudflare): cf migrate: The local Durable Object binding `IDEMPOTENCY_DO` references `IdempotencyDO`, but no live export could be inferred. Verify its `class_name`, then add its creation migration or declare a live export with the correct storage backend.
		 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
		 */
		/**
		 * TODO(@cloudflare): cf migrate: The local Durable Object binding `RELAYER_QUEUE` references `RelayerQueue`, but no live export could be inferred. Verify its `class_name`, then add its creation migration or declare a live export with the correct storage backend.
		 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
		 */
		/**
		 * TODO(@cloudflare): cf migrate: The local Durable Object binding `DEAL_EXPIRY` references `DealExpiryDO`, but no live export could be inferred. Verify its `class_name`, then add its creation migration or declare a live export with the correct storage backend.
		 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
		 */
	},
});
