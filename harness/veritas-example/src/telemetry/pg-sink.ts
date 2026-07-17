/**
 * PgSink (Feature 4) — a second EventBus subscriber that persists every HarnessEvent
 * to Postgres, alongside the NDJSON StructuredLogger.
 *
 * NON-THROWING by contract, exactly like StructuredLogger: a database failure must
 * never break a mission — the emitter never awaits `write()`, so inserts are
 * fire-and-forget from the mission loop's perspective. But a caller that is about to
 * close the underlying connection pool (a short-lived CLI process, or a graceful
 * server shutdown) needs to know when the LAST fire-and-forget insert has actually
 * landed, or it races `closeDb()` and silently drops the tail of the stream (observed:
 * `mission.end`, the very last event, failing to persist because the pool closed out
 * from under it). `flush()` tracks in-flight inserts internally and resolves once
 * they have all settled — ordering within a mission is still by the events table's
 * bigserial id, not by await-ing each insert individually.
 */
import type { EventBus } from "./bus.ts";
import type { HarnessEvent } from "./types.ts";
import type { Db } from "../persistence/db.ts";
import { insertEvent } from "../persistence/repo.ts";

export class PgSink {
  private warned = false;
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly sessionId: string,
  ) {}

  private write(event: HarnessEvent): void {
    // Fire-and-forget from the emitter's perspective; never let a DB error propagate
    // into the mission loop. Tracked in `pending` so flush() can still await it.
    const p = insertEvent(this.db, this.sessionId, event).catch((err) => {
      if (!this.warned) {
        this.warned = true;
        process.stderr.write(`pg-sink: warn — event persistence failing (${(err as Error).message})\n`);
      }
    });
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  /** Subscribe to a bus. Returns the unsubscribe function. */
  attach(bus: EventBus): () => void {
    return bus.on((event) => this.write(event));
  }

  /** Await every insert issued so far. Call before closing the db connection. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }
}
