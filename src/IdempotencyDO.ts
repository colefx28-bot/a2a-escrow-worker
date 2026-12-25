export class IdempotencyDO implements DurableObject {
  state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.replace('/', '');
    const { key, receipt } = (await request.json()) as { key: string; receipt?: unknown };

    if (action === 'reserve') {
      const existing = await this.state.storage.get(key);
      if (existing) {
        return new Response(JSON.stringify({ status: 'LOCKED', existing }), { status: 409 });
      }
      await this.state.storage.put(key, { status: 'PENDING', reservedAt: Date.now() });
      // PENDING TTL must exceed the worst-case settle duration: the
      // RelayerQueue is a single serialized queue and each tx can wait
      // up to 30s for its receipt, so a settle queued behind a few
      // others legitimately exceeds the old 60s. At 60s the alarm wiped
      // the lock mid-flight and a client retry with a fresh nonce (a
      // NEW on-chain dealId the vault's DEAL_EXISTS cannot stop) could
      // reserve and submit a second funding — the exact double-fund
      // this lock exists to prevent (audit fix 2026-12-25). 10 minutes
      // covers any realistic queue depth; a genuinely crashed settle
      // still self-clears.
      await this.state.storage.setAlarm(Date.now() + 600_000);
      return new Response(JSON.stringify({ status: 'RESERVED' }), { status: 200 });
    }

    if (action === 'finalize') {
      // Only a reserved (PENDING) or already-finalized key may be
      // finalized — finalizing a never-reserved key would block that
      // deal's settle for 24h (audit fix 2026-12-25).
      const existing = (await this.state.storage.get(key)) as { status?: string } | undefined;
      if (!existing || (existing.status !== 'PENDING' && existing.status !== 'COMPLETED')) {
        return new Response(JSON.stringify({ status: 'NOT_RESERVED' }), { status: 409 });
      }
      await this.state.storage.put(key, { status: 'COMPLETED', receipt });
      await this.state.storage.setAlarm(Date.now() + 86400_000);
      return new Response(JSON.stringify({ status: 'SUCCESS' }), { status: 200 });
    }

    if (action === 'release') {
      // Release only clears an in-flight reservation; it must never
      // delete a COMPLETED record (that would reopen a settled deal
      // to a duplicate settle) (audit fix 2026-12-25).
      const existing = (await this.state.storage.get(key)) as { status?: string } | undefined;
      if (existing && existing.status !== 'PENDING') {
        return new Response(JSON.stringify({ status: 'LOCKED', existing }), { status: 409 });
      }
      await this.state.storage.delete(key);
      return new Response(JSON.stringify({ status: 'RELEASED' }), { status: 200 });
    }

    return new Response('Invalid action', { status: 400 });
  }

  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }
}
