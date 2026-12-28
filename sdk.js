// Legacy verify-escrow client (pre-7.0 surface). New integrations should
// use sdk/paylane.ts (PaylaneClient) — this class only wraps
// POST /verify-escrow, which moves no funds.
import { verifyTypedData } from 'viem'; // re-exported for legacy callers
export { verifyTypedData };

export class A2AEscrowClient {
  constructor(workerUrl = 'https://a2a-escrow-worker.colefarrar70.workers.dev') {
    const parsed = new URL(workerUrl);
    const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      throw new Error('workerUrl must be https:// (http:// only for loopback)');
    }
    if (parsed.username || parsed.password) {
      throw new Error('workerUrl must not carry credentials');
    }
    this.workerUrl = workerUrl.replace(/\/+$/, '');
  }

  async verifyEscrow(payload, idempotencyKey) {
    const res = await fetch(`${this.workerUrl}/verify-escrow`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey || `a2a-${crypto.randomUUID()}`
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`Paylane ${res.status}: ${JSON.stringify(body)}`);
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return body;
  }
}
