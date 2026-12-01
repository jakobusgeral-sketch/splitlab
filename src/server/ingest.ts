/**
 * Event ingestion: tracks and exposures sent by SDKs.
 *
 * Data-quality safeguards:
 *  - Clock-skew correction: when a client's clock is clearly wrong (off by more
 *    than SKEW_THRESHOLD_MS), its timestamps are shifted by (server receive
 *    time − client send time). Smaller offsets are left alone: they are mostly
 *    network transit time, which varies per batch, and correcting for it could
 *    reorder an exposure and a conversion that happened milliseconds apart.
 *  - Exposure verification: the server recomputes the user's variant from the
 *    experiment seed and rejects exposures that disagree (tampering, stale
 *    SDK config, bugs), so they can never bias results.
 *  - Dedupe: one exposure row per (experiment, user); the first exposure wins.
 */
import type { DB } from './db';
import { variantFor } from '../shared/assign';
import type { EventBatch, SdkEvent } from '../shared/types';
import type { Experiment } from '../shared/models';
import { incrementRejected, listExperiments } from './repo';

export interface LiveEvent {
  receivedAt: number;
  ts: number;
  type: 'exposure' | 'track';
  userId: string;
  name: string;
  value?: number;
  variant?: string;
  status: 'accepted' | 'rejected';
  reason?: string;
}

/** Ring buffer of recent events for the live debugger in the dashboard. */
export class LiveBuffer {
  private items: LiveEvent[] = [];
  constructor(private capacity = 300) {}
  push(e: LiveEvent) {
    this.items.push(e);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }
  recent(limit = 100): LiveEvent[] {
    return this.items.slice(-limit).reverse();
  }
}

export interface IngestResult {
  accepted: number;
  rejected: number;
  reasons: Record<string, number>;
}

const MAX_FUTURE_MS = 0;
/** Offsets below this are treated as transit time, not a wrong clock. */
export const SKEW_THRESHOLD_MS = 10_000;

export function ingestBatch(db: DB, batch: EventBatch, live?: LiveBuffer, receivedAt = Date.now()): IngestResult {
  const rawSkew = typeof batch.sentAt === 'number' ? receivedAt - batch.sentAt : 0;
  const skew = Math.abs(rawSkew) > SKEW_THRESHOLD_MS ? rawSkew : 0;
  const running = new Map<string, Experiment>();
  for (const e of listExperiments(db)) if (e.status === 'running') running.set(e.key, e);

  const insertEvent = db.prepare('INSERT INTO events (user_id, name, value, ts, properties, received_at) VALUES (?, ?, ?, ?, ?, ?)');
  const upsertExposure = db.prepare(`
    INSERT INTO exposures (experiment_id, user_id, variant, first_exposed_at, last_exposed_at, exposure_count, conflicting, dims)
    VALUES (@exp, @user, @variant, @ts, @ts, 1, 0, @dims)
    ON CONFLICT (experiment_id, user_id) DO UPDATE SET
      conflicting      = CASE WHEN exposures.variant != excluded.variant THEN 1 ELSE exposures.conflicting END,
      first_exposed_at = MIN(exposures.first_exposed_at, excluded.first_exposed_at),
      last_exposed_at  = MAX(exposures.last_exposed_at, excluded.last_exposed_at),
      exposure_count   = exposures.exposure_count + 1`);

  const result: IngestResult = { accepted: 0, rejected: 0, reasons: {} };
  const rejectedByExperiment = new Map<string, number>();
  const reject = (e: SdkEvent, ts: number, reason: string) => {
    result.rejected++;
    result.reasons[reason] = (result.reasons[reason] ?? 0) + 1;
    live?.push({ receivedAt, ts, type: e.type, userId: e.userId, name: e.type === 'track' ? e.name : e.experiment, variant: e.type === 'exposure' ? e.variant : undefined, status: 'rejected', reason });
  };

  db.transaction(() => {
    for (const e of batch.events) {
      const clientTs = typeof e.ts === 'number' ? e.ts : typeof batch.sentAt === 'number' ? batch.sentAt : receivedAt;
      const ts = Math.min(Math.round(clientTs + skew), receivedAt + MAX_FUTURE_MS);

      if (e.type === 'track') {
        const value = typeof e.value === 'number' && Number.isFinite(e.value) ? e.value : null;
        const props = e.properties && Object.keys(e.properties).length ? JSON.stringify(e.properties) : null;
        insertEvent.run(e.userId, e.name, value, ts, props, receivedAt);
        result.accepted++;
        live?.push({ receivedAt, ts, type: 'track', userId: e.userId, name: e.name, value: value ?? undefined, status: 'accepted' });
        continue;
      }

      const exp = running.get(e.experiment);
      if (!exp) {
        reject(e, ts, 'experiment_not_running');
        continue;
      }
      if (!exp.variants.some((v) => v.key === e.variant)) {
        reject(e, ts, 'unknown_variant');
        rejectedByExperiment.set(exp.id, (rejectedByExperiment.get(exp.id) ?? 0) + 1);
        continue;
      }
      const expected = variantFor(exp.seed, exp.variants, e.userId);
      if (expected !== e.variant) {
        reject(e, ts, 'variant_mismatch');
        rejectedByExperiment.set(exp.id, (rejectedByExperiment.get(exp.id) ?? 0) + 1);
        continue;
      }
      const exposedAt = Math.max(ts, exp.startedAt ?? ts);
      upsertExposure.run({ exp: exp.id, user: e.userId, variant: e.variant, ts: exposedAt, dims: e.dims ? JSON.stringify(e.dims) : null });
      result.accepted++;
      live?.push({ receivedAt, ts: exposedAt, type: 'exposure', userId: e.userId, name: e.experiment, variant: e.variant, status: 'accepted' });
    }
    for (const [id, n] of rejectedByExperiment) incrementRejected(db, id, n);
  })();

  return result;
}
