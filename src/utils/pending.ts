// Index of deals whose last transaction is unresolved. One IdempotencyDO
// instance holds it, so the 2-minute reconcile reads only those deals
// instead of listing every deal in KV (free plan: 1,000 lists a day).
type IndexEnv = { IDEMPOTENCY_DO?: DurableObjectNamespace };

async function call(env: IndexEnv, action: string, body: unknown): Promise<any> {
  if (!env.IDEMPOTENCY_DO) return null;
  try {
    const stub = env.IDEMPOTENCY_DO.get(env.IDEMPOTENCY_DO.idFromName('pending:v1'));
    const res = await stub.fetch(`https://idempotency.internal/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return await res.json();
  } catch {
    return null; // the hourly full scan is the backstop
  }
}

export const pendingAdd = (env: IndexEnv, dealId: string) => call(env, 'pending-add', { dealId });
export const pendingRemove = (env: IndexEnv, dealId: string) => call(env, 'pending-remove', { dealId });

/** Unresolved deals with the time (ms) each was indexed. null means the
 *  index is unavailable and the caller must scan KV instead. */
export async function pendingList(env: IndexEnv): Promise<Array<{ dealId: string; at: number }> | null> {
  const r = await call(env, 'pending-list', {});
  return Array.isArray(r?.pending) ? r.pending : null;
}
