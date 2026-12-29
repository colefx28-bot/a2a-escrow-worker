// Idempotency / coordination Durable Object.
//
// One class, three instance families (instance name decides the role —
// never mix roles in one instance):
//   'settle:<dealId>'   per-deal settle lock (reserve/finalize/release/reset)
//   'daily-volume:v1'   atomic daily-volume reservations (volume-*)
//   'admin-throttle'    atomic admin failed-attempt gate (admin-*)
//   'pending:v1'        deals with an unresolved transaction (pending-*)
//
// SECURITY REVIEW 2026-12-27 additions:
// - Daily-volume reservations: the $500/day cap was previously checked
//   against KV reads (settled revenue + in-flight deals). KV is
//   eventually consistent and the check-then-submit sequence is not
//   atomic, so N parallel settles could ALL pass the cap check before
//   any of them recorded volume (worst case unbounded by the cap —
//   bounded only by buyer funds and relayer throughput), and 5
//   unauthenticated $100 deal creations could exhaust the cap for
//   everyone for 24h (created-but-unfunded deals counted as committed).
//   Reservations now happen atomically inside this DO at settle time:
//   a settle that cannot reserve volume never reaches the relayer.
// - Admin gate: the failed-attempt throttle was a KV get/put counter;
//   parallel guesses all read the same count and overwrote each other,
//   so the 20/min limit did not hold under concurrency. The gate now
//   counts attempts atomically in this DO.
// - alarm() prunes expired entries instead of deleteAll(): a shared
//   instance's alarm must never wipe other keys' live state early.

interface LockRecord {
  status: 'PENDING' | 'COMPLETED';
  reservedAt?: number;
  completedAt?: number;
  receipt?: unknown;
}

interface VolumeEntry {
  amountRaw: string;
  at: number; // unix seconds, reservation/finalization time
  status: 'reserved' | 'settled';
}

const LOCK_PENDING_TTL_MS = 600_000; // 10 min, see reserve()
const LOCK_COMPLETED_TTL_MS = 86_400_000; // 24 h
const VOLUME_WINDOW_SECONDS = 86_400;
const VOLUME_RESERVED_TTL_SECONDS = 1_800; // crashed settle self-clears in 30 min
const ADMIN_FAIL_LIMIT = 20;
const ADMIN_WINDOW_MS = 60_000;

export class IdempotencyDO implements DurableObject {
  state: DurableObjectState;
  // Per-instance serialization chain (D3b, 2026-12-28): reserve is
  // get-then-put across awaits, so two parallel reserves could both
  // read "no lock" and both proceed — double funding with fresh
  // nonces. Every fetch action runs to completion before the next
  // starts, making check-and-set atomic in-process and in the DO.
  private tail: Promise<unknown> = Promise.resolve();

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  /** Schedule the alarm at the earliest expiry among stored records. */
  private async armAlarm(): Promise<void> {
    const all = await this.state.storage.list();
    let earliest = Infinity;
    const now = Date.now();
    for (const [key, value] of all) {
      const expiry = this.expiryOf(key, value);
      if (expiry !== null && expiry < earliest) earliest = expiry;
    }
    if (earliest !== Infinity) {
      await this.state.storage.setAlarm(Math.max(earliest, now + 1000));
    } else {
      await this.state.storage.deleteAlarm();
    }
  }

  private expiryOf(key: string, value: any): number | null {
    if (key === 'volume:entries') {
      const entries = value as Record<string, VolumeEntry>;
      let earliest = Infinity;
      for (const e of Object.values(entries ?? {})) {
        const ttl =
          e.status === 'settled' ? VOLUME_WINDOW_SECONDS : VOLUME_RESERVED_TTL_SECONDS;
        earliest = Math.min(earliest, (e.at + ttl) * 1000);
      }
      return earliest === Infinity ? null : earliest;
    }
    if (key.startsWith('pending:')) return null; // removed by reconcile only
    if (key.startsWith('adminfail:')) {
      return typeof value?.windowStart === 'number'
        ? value.windowStart + ADMIN_WINDOW_MS
        : null;
    }
    const rec = value as LockRecord;
    if (rec?.status === 'PENDING' && typeof rec.reservedAt === 'number') {
      return rec.reservedAt + LOCK_PENDING_TTL_MS;
    }
    if (rec?.status === 'COMPLETED' && typeof rec.completedAt === 'number') {
      return rec.completedAt + LOCK_COMPLETED_TTL_MS;
    }
    // Legacy COMPLETED records (pre-2026-12-27) carry no completedAt;
    // give them a full TTL from the next sweep rather than forever.
    if (rec?.status === 'COMPLETED') return Date.now() + LOCK_COMPLETED_TTL_MS;
    return null;
  }

  async fetch(request: Request): Promise<Response> {
    const run = () => this.handleFetch(request);
    const result = this.tail.then(run, run);
    this.tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  private async handleFetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.replace('/', '');
    let body: any;
    try {
      body = await request.json();
    } catch {
      return this.json({ status: 'BAD_REQUEST' }, 400);
    }
    const { key, receipt } = body ?? {};

    // --- Per-deal settle lock -------------------------------------------
    if (action === 'reserve' || action === 'finalize' || action === 'release' || action === 'reset') {
      if (typeof key !== 'string' || key.length === 0 || key.length > 200) {
        return this.json({ status: 'BAD_KEY' }, 400);
      }
      if (action === 'reserve') {
        const existing = (await this.state.storage.get(key)) as LockRecord | undefined;
        if (existing) {
          return this.json({ status: 'LOCKED', existing }, 409);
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
        await this.armAlarm();
        return this.json({ status: 'RESERVED' });
      }
      if (action === 'finalize') {
        // Only a reserved (PENDING) or already-finalized key may be
        // finalized — finalizing a never-reserved key would block that
        // deal's settle for 24h (audit fix 2026-12-25).
        const existing = (await this.state.storage.get(key)) as LockRecord | undefined;
        if (!existing || (existing.status !== 'PENDING' && existing.status !== 'COMPLETED')) {
          return this.json({ status: 'NOT_RESERVED' }, 409);
        }
        await this.state.storage.put(key, {
          status: 'COMPLETED',
          completedAt: Date.now(),
          receipt
        });
        await this.armAlarm();
        return this.json({ status: 'SUCCESS' });
      }
      if (action === 'release') {
        // Release only clears an in-flight reservation; it must never
        // delete a COMPLETED record (that would reopen a settled deal
        // to a duplicate settle) (audit fix 2026-12-25).
        const existing = (await this.state.storage.get(key)) as LockRecord | undefined;
        if (existing && existing.status !== 'PENDING') {
          return this.json({ status: 'LOCKED', existing }, 409);
        }
        await this.state.storage.delete(key);
        await this.armAlarm();
        return this.json({ status: 'RELEASED' });
      }
      // reset: unconditional clear. INTERNAL ONLY — reconcile calls this
      // after it has PROVEN on-chain that the pending tx reverted or was
      // dropped (vault status NONE), so the deal can be settled again
      // instead of staying locked COMPLETED for 24h behind a KV status
      // that was reset to 'created' (security review 2026-12-27).
      await this.state.storage.delete(key);
      await this.armAlarm();
      return this.json({ status: 'RESET' });
    }

    // --- Unresolved-transaction index (instance 'pending:v1') -----------
    if (action === 'pending-add' || action === 'pending-remove') {
      if (typeof body?.dealId !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(body.dealId)) {
        return this.json({ status: 'BAD_REQUEST' }, 400);
      }
      if (action === 'pending-add') await this.state.storage.put(`pending:${body.dealId}`, { at: Date.now() });
      else await this.state.storage.delete(`pending:${body.dealId}`);
      return this.json({ status: 'OK' });
    }
    if (action === 'pending-list') {
      const all = await this.state.storage.list<{ at: number }>({ prefix: 'pending:' });
      return this.json({ status: 'OK', pending: [...all].map(([k, v]) => ({ dealId: k.slice('pending:'.length), at: v.at })) });
    }

    // --- Daily-volume reservations (instance 'daily-volume:v1') ---------
    if (action.startsWith('volume-')) {
      const nowSec = Math.floor(Date.now() / 1000);
      const entries =
        ((await this.state.storage.get('volume:entries')) as Record<string, VolumeEntry>) ?? {};
      // Prune expired entries on every touch.
      for (const [id, e] of Object.entries(entries)) {
        const ttl = e.status === 'settled' ? VOLUME_WINDOW_SECONDS : VOLUME_RESERVED_TTL_SECONDS;
        if (nowSec - e.at > ttl) delete entries[id];
      }
      const total = () =>
        Object.values(entries).reduce((acc, e) => acc + BigInt(e.amountRaw), 0n);

      if (action === 'volume-status') {
        return this.json({ status: 'OK', committedRaw: total().toString() });
      }
      if (action === 'volume-reserve') {
        const { id, amountRaw, capRaw, floorRaw } = body;
        if (
          typeof id !== 'string' ||
          !/^\d+$/.test(String(amountRaw ?? '')) ||
          !/^\d+$/.test(String(capRaw ?? '')) ||
          !/^\d+$/.test(String(floorRaw ?? '0'))
        ) {
          return this.json({ status: 'BAD_REQUEST' }, 400);
        }
        const amount = BigInt(amountRaw);
        const cap = BigInt(capRaw);
        // floorRaw is the caller's KV-derived committed volume (settled
        // revenue + funded in-flight deals, excluding unfunded 'created'
        // deals). It covers volume that predates this DO / legacy deals;
        // max() avoids double-counting entries present in both.
        const floor = BigInt(floorRaw ?? '0');
        const committed = total() > floor ? total() : floor;
        const existing = entries[id];
        if (existing && existing.status === 'settled') {
          return this.json(
            { status: 'ALREADY_COUNTED', committedRaw: committed.toString() },
            409
          );
        }
        // Re-reserving the same id (retry after a crash between reserve
        // and submit) refreshes the existing reservation instead of
        // double-counting it.
        const others = existing ? committed - BigInt(existing.amountRaw) : committed;
        if (others + amount > cap) {
          await this.state.storage.put('volume:entries', entries);
          await this.armAlarm();
          return this.json(
            { status: 'CAP_EXCEEDED', committedRaw: committed.toString(), capRaw: cap.toString() },
            429
          );
        }
        entries[id] = { amountRaw: amount.toString(), at: nowSec, status: 'reserved' };
        await this.state.storage.put('volume:entries', entries);
        await this.armAlarm();
        return this.json({ status: 'RESERVED', committedRaw: (others + amount).toString() });
      }
      if (action === 'volume-finalize') {
        const { id } = body;
        if (typeof id === 'string' && entries[id]) {
          entries[id] = { ...entries[id], status: 'settled', at: nowSec };
          await this.state.storage.put('volume:entries', entries);
          await this.armAlarm();
        }
        return this.json({ status: 'SUCCESS', committedRaw: total().toString() });
      }
      if (action === 'volume-release') {
        const { id } = body;
        if (typeof id === 'string' && entries[id]?.status === 'reserved') {
          delete entries[id];
          await this.state.storage.put('volume:entries', entries);
          await this.armAlarm();
        }
        return this.json({ status: 'RELEASED', committedRaw: total().toString() });
      }
      return this.json({ status: 'BAD_REQUEST' }, 400);
    }

    // --- Admin failed-attempt gate (instance 'admin-throttle') ----------
    if (action === 'admin-check' || action === 'admin-reset') {
      const ip = typeof body?.ip === 'string' ? body.ip.slice(0, 64) : 'unknown';
      const failKey = `adminfail:${ip}`;
      if (action === 'admin-reset') {
        await this.state.storage.delete(failKey);
        await this.armAlarm();
        return this.json({ status: 'RESET' });
      }
      // Count the ATTEMPT atomically before the caller compares the
      // secret: parallel guesses serialize through this DO, so at most
      // ADMIN_FAIL_LIMIT comparisons happen per IP per minute no matter
      // how concurrent the guessing is. A successful login calls
      // admin-reset, so legitimate use never accumulates.
      const now = Date.now();
      const rec = (await this.state.storage.get(failKey)) as
        | { count: number; windowStart: number }
        | undefined;
      if (rec && now - rec.windowStart < ADMIN_WINDOW_MS && rec.count >= ADMIN_FAIL_LIMIT) {
        return this.json({ status: 'RATE_LIMITED' }, 429);
      }
      const next =
        rec && now - rec.windowStart < ADMIN_WINDOW_MS
          ? { count: rec.count + 1, windowStart: rec.windowStart }
          : { count: 1, windowStart: now };
      await this.state.storage.put(failKey, next);
      await this.armAlarm();
      return this.json({ status: 'ALLOWED', attempts: next.count });
    }

    return new Response('Invalid action', { status: 400 });
  }

  async alarm(): Promise<void> {
    // Prune only what has actually expired (security review
    // 2026-12-27): the old deleteAll() let one key's alarm wipe every
    // other key in the instance, including live reservations.
    const now = Date.now();
    const all = await this.state.storage.list();
    for (const [key, value] of all) {
      if (key === 'volume:entries') {
        const entries = value as Record<string, VolumeEntry>;
        const nowSec = Math.floor(now / 1000);
        let changed = false;
        for (const [id, e] of Object.entries(entries ?? {})) {
          const ttl =
            e.status === 'settled' ? VOLUME_WINDOW_SECONDS : VOLUME_RESERVED_TTL_SECONDS;
          if (nowSec - e.at > ttl) {
            delete entries[id];
            changed = true;
          }
        }
        if (changed) {
          if (Object.keys(entries).length === 0) await this.state.storage.delete(key);
          else await this.state.storage.put(key, entries);
        }
        continue;
      }
      const expiry = this.expiryOf(key, value);
      if (expiry !== null && expiry <= now) {
        await this.state.storage.delete(key);
      }
    }
    await this.armAlarm();
  }
}
