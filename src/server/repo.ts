/** Data access layer. All SQL lives here and in analysis.ts. */
import { randomBytes, randomUUID } from 'node:crypto';
import type { DB } from './db';
import type { AuditEntry, Experiment, ExperimentResults, Metric } from '../shared/models';
import type { SdkConfig, SdkExperiment } from '../shared/types';
import { createHash } from 'node:crypto';

export const newId = () => randomUUID();
export const newSeed = () => randomBytes(8).toString('hex');

/* ------------------------------------------------------------------ settings */

export function getSetting(db: DB, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/* ------------------------------------------------------------------- metrics */

interface MetricRow {
  id: string;
  key: string;
  name: string;
  description: string;
  type: Metric['type'];
  event_name: string;
  value_source: Metric['valueSource'];
  denominator_event: string | null;
  denominator_source: Metric['denominatorSource'];
  higher_is_better: number;
  window_hours: number | null;
  capping_type: Metric['capping']['type'];
  capping_value: number;
  cuped: number;
  cuped_lookback_days: number;
  created_at: number;
  updated_at: number;
}

function toMetric(r: MetricRow): Metric {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    type: r.type,
    eventName: r.event_name,
    valueSource: r.value_source,
    denominatorEvent: r.denominator_event,
    denominatorSource: r.denominator_source,
    higherIsBetter: !!r.higher_is_better,
    windowHours: r.window_hours,
    capping: { type: r.capping_type, value: r.capping_value },
    cuped: !!r.cuped,
    cupedLookbackDays: r.cuped_lookback_days,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export type MetricInput = Omit<Metric, 'id' | 'createdAt' | 'updatedAt'>;

function metricParams(m: MetricInput) {
  return {
    key: m.key,
    name: m.name,
    description: m.description,
    type: m.type,
    event_name: m.eventName,
    value_source: m.valueSource,
    denominator_event: m.type === 'ratio' ? m.denominatorEvent : null,
    denominator_source: m.denominatorSource,
    higher_is_better: m.higherIsBetter ? 1 : 0,
    window_hours: m.windowHours,
    capping_type: m.capping.type,
    capping_value: m.capping.value,
    cuped: m.cuped ? 1 : 0,
    cuped_lookback_days: m.cupedLookbackDays,
  };
}

export function listMetrics(db: DB): Metric[] {
  return (db.prepare('SELECT * FROM metrics ORDER BY name COLLATE NOCASE').all() as MetricRow[]).map(toMetric);
}

export function getMetric(db: DB, id: string): Metric | null {
  const row = db.prepare('SELECT * FROM metrics WHERE id = ? OR key = ?').get(id, id) as MetricRow | undefined;
  return row ? toMetric(row) : null;
}

export function createMetric(db: DB, m: MetricInput): Metric {
  const now = Date.now();
  const id = newId();
  db.prepare(
    `INSERT INTO metrics (id, key, name, description, type, event_name, value_source, denominator_event, denominator_source,
       higher_is_better, window_hours, capping_type, capping_value, cuped, cuped_lookback_days, created_at, updated_at)
     VALUES (@id, @key, @name, @description, @type, @event_name, @value_source, @denominator_event, @denominator_source,
       @higher_is_better, @window_hours, @capping_type, @capping_value, @cuped, @cuped_lookback_days, @now, @now)`,
  ).run({ id, now, ...metricParams(m) });
  return getMetric(db, id)!;
}

export function updateMetric(db: DB, id: string, m: MetricInput): Metric {
  db.prepare(
    `UPDATE metrics SET key=@key, name=@name, description=@description, type=@type, event_name=@event_name,
       value_source=@value_source, denominator_event=@denominator_event, denominator_source=@denominator_source,
       higher_is_better=@higher_is_better, window_hours=@window_hours, capping_type=@capping_type,
       capping_value=@capping_value, cuped=@cuped, cuped_lookback_days=@cuped_lookback_days, updated_at=@now
     WHERE id=@id`,
  ).run({ id, now: Date.now(), ...metricParams(m) });
  return getMetric(db, id)!;
}

export function metricUsage(db: DB, id: string): { id: string; name: string; status: string }[] {
  return db
    .prepare(
      `SELECT id, name, status FROM experiments
       WHERE primary_metric_id = @id
          OR EXISTS (SELECT 1 FROM json_each(secondary_metric_ids) WHERE value = @id)
          OR EXISTS (SELECT 1 FROM json_each(guardrail_metric_ids) WHERE value = @id)`,
    )
    .all({ id }) as { id: string; name: string; status: string }[];
}

export function deleteMetric(db: DB, id: string): void {
  db.prepare('DELETE FROM metrics WHERE id = ?').run(id);
}

/* --------------------------------------------------------------- experiments */

interface ExperimentRow {
  id: string;
  key: string;
  name: string;
  hypothesis: string;
  description: string;
  owner: string;
  status: Experiment['status'];
  variants: string;
  coverage: number;
  targeting: string;
  layer_key: string | null;
  layer_start: number | null;
  layer_end: number | null;
  seed: string;
  primary_metric_id: string;
  secondary_metric_ids: string;
  guardrail_metric_ids: string;
  stats: string;
  planning: string;
  started_at: number | null;
  stopped_at: number | null;
  decision: string | null;
  rollout_variant: string | null;
  rejected_exposures: number;
  created_at: number;
  updated_at: number;
}

function toExperiment(r: ExperimentRow): Experiment {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    hypothesis: r.hypothesis,
    description: r.description,
    owner: r.owner,
    status: r.status,
    variants: JSON.parse(r.variants),
    coverage: r.coverage,
    targeting: JSON.parse(r.targeting),
    layerKey: r.layer_key,
    layerRange: r.layer_start !== null && r.layer_end !== null ? [r.layer_start, r.layer_end] : null,
    seed: r.seed,
    primaryMetricId: r.primary_metric_id,
    secondaryMetricIds: JSON.parse(r.secondary_metric_ids),
    guardrailMetricIds: JSON.parse(r.guardrail_metric_ids),
    stats: JSON.parse(r.stats),
    planning: JSON.parse(r.planning),
    startedAt: r.started_at,
    stoppedAt: r.stopped_at,
    decision: r.decision ? JSON.parse(r.decision) : null,
    rolloutVariant: r.rollout_variant,
    rejectedExposures: r.rejected_exposures,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export type ExperimentInput = Pick<
  Experiment,
  | 'key'
  | 'name'
  | 'hypothesis'
  | 'description'
  | 'owner'
  | 'variants'
  | 'coverage'
  | 'targeting'
  | 'layerKey'
  | 'primaryMetricId'
  | 'secondaryMetricIds'
  | 'guardrailMetricIds'
  | 'stats'
  | 'planning'
>;

export function listExperiments(db: DB, opts: { includeArchived?: boolean } = {}): Experiment[] {
  const sql = opts.includeArchived
    ? 'SELECT * FROM experiments ORDER BY created_at DESC'
    : "SELECT * FROM experiments WHERE status != 'archived' ORDER BY created_at DESC";
  return (db.prepare(sql).all() as ExperimentRow[]).map(toExperiment);
}

export function getExperiment(db: DB, idOrKey: string): Experiment | null {
  const row = db.prepare('SELECT * FROM experiments WHERE id = ? OR key = ?').get(idOrKey, idOrKey) as ExperimentRow | undefined;
  return row ? toExperiment(row) : null;
}

export function createExperiment(db: DB, e: ExperimentInput): Experiment {
  const now = Date.now();
  const id = newId();
  db.prepare(
    `INSERT INTO experiments (id, key, name, hypothesis, description, owner, status, variants, coverage, targeting, layer_key,
       seed, primary_metric_id, secondary_metric_ids, guardrail_metric_ids, stats, planning, created_at, updated_at)
     VALUES (@id, @key, @name, @hypothesis, @description, @owner, 'draft', @variants, @coverage, @targeting, @layer_key,
       @seed, @primary, @secondary, @guardrail, @stats, @planning, @now, @now)`,
  ).run({
    id,
    now,
    seed: newSeed(),
    key: e.key,
    name: e.name,
    hypothesis: e.hypothesis,
    description: e.description,
    owner: e.owner,
    variants: JSON.stringify(e.variants),
    coverage: e.coverage,
    targeting: JSON.stringify(e.targeting),
    layer_key: e.layerKey,
    primary: e.primaryMetricId,
    secondary: JSON.stringify(e.secondaryMetricIds),
    guardrail: JSON.stringify(e.guardrailMetricIds),
    stats: JSON.stringify(e.stats),
    planning: JSON.stringify(e.planning),
  });
  return getExperiment(db, id)!;
}

/** Persist a full experiment object (used after validated state transitions). */
export function saveExperiment(db: DB, e: Experiment): Experiment {
  db.prepare(
    `UPDATE experiments SET key=@key, name=@name, hypothesis=@hypothesis, description=@description, owner=@owner, status=@status,
       variants=@variants, coverage=@coverage, targeting=@targeting, layer_key=@layer_key, layer_start=@layer_start,
       layer_end=@layer_end, seed=@seed, primary_metric_id=@primary, secondary_metric_ids=@secondary,
       guardrail_metric_ids=@guardrail, stats=@stats, planning=@planning, started_at=@started_at, stopped_at=@stopped_at,
       decision=@decision, rollout_variant=@rollout_variant, updated_at=@now
     WHERE id=@id`,
  ).run({
    id: e.id,
    key: e.key,
    name: e.name,
    hypothesis: e.hypothesis,
    description: e.description,
    owner: e.owner,
    status: e.status,
    variants: JSON.stringify(e.variants),
    coverage: e.coverage,
    targeting: JSON.stringify(e.targeting),
    layer_key: e.layerKey,
    layer_start: e.layerRange?.[0] ?? null,
    layer_end: e.layerRange?.[1] ?? null,
    seed: e.seed,
    primary: e.primaryMetricId,
    secondary: JSON.stringify(e.secondaryMetricIds),
    guardrail: JSON.stringify(e.guardrailMetricIds),
    stats: JSON.stringify(e.stats),
    planning: JSON.stringify(e.planning),
    started_at: e.startedAt,
    stopped_at: e.stoppedAt,
    decision: e.decision ? JSON.stringify(e.decision) : null,
    rollout_variant: e.rolloutVariant,
    now: Date.now(),
  });
  return getExperiment(db, e.id)!;
}

export function deleteExperiment(db: DB, id: string): void {
  db.transaction(() => {
    db.prepare('DELETE FROM exposures WHERE experiment_id = ?').run(id);
    db.prepare('DELETE FROM snapshots WHERE experiment_id = ?').run(id);
    db.prepare('DELETE FROM audit_log WHERE experiment_id = ?').run(id);
    db.prepare('DELETE FROM experiments WHERE id = ?').run(id);
  })();
}

export function incrementRejected(db: DB, experimentId: string, by: number): void {
  db.prepare('UPDATE experiments SET rejected_exposures = rejected_exposures + ? WHERE id = ?').run(by, experimentId);
}

/** Running experiments in a layer, excluding one experiment. */
export function layerOccupancy(db: DB, layerKey: string, excludeId: string): [number, number][] {
  return (
    db
      .prepare("SELECT layer_start s, layer_end e FROM experiments WHERE layer_key = ? AND status = 'running' AND id != ? AND layer_start IS NOT NULL")
      .all(layerKey, excludeId) as { s: number; e: number }[]
  ).map((r) => [r.s, r.e]);
}

/* ---------------------------------------------------------------- SDK config */

export function buildSdkConfig(db: DB): SdkConfig {
  const rows = db.prepare("SELECT * FROM experiments WHERE status IN ('running', 'stopped') ORDER BY key").all() as ExperimentRow[];
  const experiments: SdkExperiment[] = rows.map(toExperiment).map((e) => ({
    key: e.key,
    seed: e.seed,
    status: e.status as 'running' | 'stopped',
    variants: e.variants.map((v) => ({ key: v.key, weight: v.weight })),
    coverage: e.coverage,
    targeting: e.targeting,
    layer: e.layerKey && e.layerRange ? { key: e.layerKey, start: e.layerRange[0], end: e.layerRange[1] } : null,
    rolloutVariant: e.rolloutVariant,
  }));
  const version = createHash('sha1').update(JSON.stringify(experiments)).digest('hex').slice(0, 12);
  return { version, generatedAt: Date.now(), experiments };
}

/* ----------------------------------------------------------------- snapshots */

export function saveSnapshot(db: DB, results: ExperimentResults): void {
  db.prepare('INSERT INTO snapshots (experiment_id, as_of, computed_at, results) VALUES (?, ?, ?, ?)').run(
    results.experimentId,
    results.asOf,
    results.computedAt,
    JSON.stringify(results),
  );
}

export function latestSnapshot(db: DB, experimentId: string): ExperimentResults | null {
  const row = db.prepare('SELECT results FROM snapshots WHERE experiment_id = ? ORDER BY computed_at DESC, id DESC LIMIT 1').get(experimentId) as
    | { results: string }
    | undefined;
  return row ? JSON.parse(row.results) : null;
}

export function listSnapshots(db: DB, experimentId: string): ExperimentResults[] {
  return (db.prepare('SELECT results FROM snapshots WHERE experiment_id = ? ORDER BY as_of ASC, id ASC').all(experimentId) as { results: string }[]).map(
    (r) => JSON.parse(r.results),
  );
}

export function deleteSnapshots(db: DB, experimentId: string): void {
  db.prepare('DELETE FROM snapshots WHERE experiment_id = ?').run(experimentId);
}

/* --------------------------------------------------------------------- audit */

export function audit(db: DB, experimentId: string, action: string, details: Record<string, unknown> = {}): void {
  db.prepare('INSERT INTO audit_log (experiment_id, action, details, at) VALUES (?, ?, ?, ?)').run(experimentId, action, JSON.stringify(details), Date.now());
}

export function listAudit(db: DB, experimentId: string): AuditEntry[] {
  return (
    db.prepare('SELECT id, experiment_id, action, details, at FROM audit_log WHERE experiment_id = ? ORDER BY at DESC, id DESC').all(experimentId) as {
      id: number;
      experiment_id: string;
      action: string;
      details: string;
      at: number;
    }[]
  ).map((r) => ({ id: r.id, experimentId: r.experiment_id, action: r.action, details: JSON.parse(r.details), at: r.at }));
}

/* -------------------------------------------------------------------- events */

export function eventNames(db: DB, sinceTs: number): { name: string; count: number; lastSeen: number }[] {
  return db
    .prepare('SELECT name, COUNT(*) AS count, MAX(ts) AS lastSeen FROM events WHERE ts >= ? GROUP BY name ORDER BY count DESC LIMIT 500')
    .all(sinceTs) as { name: string; count: number; lastSeen: number }[];
}
