/**
 * Experiment lifecycle and pre-registration rules.
 *
 * draft ──start──▶ running ──stop──▶ stopped ──archive──▶ archived
 *   │                                   ▲
 *   └──────────────archive──────────────┘ (drafts can also be deleted)
 *
 * Once an experiment is running, everything that defines the test (variants,
 * weights, primary metric, hypothesis, statistical settings, randomization) is
 * locked. Changing those mid-flight is how experiments silently go wrong.
 */
import type { DB } from './db';
import type { Experiment, ExperimentResults } from '../shared/models';
import { audit, createExperiment, getMetric, layerOccupancy, saveExperiment, saveSnapshot, type ExperimentInput } from './repo';
import type { z } from 'zod';
import type { stopSchema } from './validation';

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** Fields that cannot change after the experiment starts. */
const LOCKED_WHEN_RUNNING = ['key', 'hypothesis', 'variants', 'primaryMetricId', 'stats', 'layerKey'] as const;
/** Fields editable on stopped/archived experiments. */
const EDITABLE_WHEN_DONE = new Set(['name', 'description', 'owner']);

function assertMetricsExist(db: DB, input: ExperimentInput): void {
  const ids = [input.primaryMetricId, ...input.secondaryMetricIds, ...input.guardrailMetricIds];
  for (const id of ids) {
    if (!getMetric(db, id)) throw new HttpError(400, `Unknown metric: ${id}`);
  }
}

function normalizeMetricIds(db: DB, input: ExperimentInput): ExperimentInput {
  // Accept metric keys as well as ids; store ids.
  const toId = (idOrKey: string) => getMetric(db, idOrKey)?.id ?? idOrKey;
  const primary = toId(input.primaryMetricId);
  const dedupe = (ids: string[]) => [...new Set(ids.map(toId))].filter((id) => id !== primary);
  return { ...input, primaryMetricId: primary, secondaryMetricIds: dedupe(input.secondaryMetricIds), guardrailMetricIds: dedupe(input.guardrailMetricIds) };
}

export function createExperimentChecked(db: DB, raw: ExperimentInput): Experiment {
  const input = normalizeMetricIds(db, raw);
  assertMetricsExist(db, input);
  const exp = createExperiment(db, input);
  audit(db, exp.id, 'created', { key: exp.key });
  return exp;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function updateExperimentChecked(db: DB, existing: Experiment, raw: ExperimentInput): Experiment {
  const input = normalizeMetricIds(db, raw);
  assertMetricsExist(db, input);
  const changed = (Object.keys(input) as (keyof ExperimentInput)[]).filter((k) => !same(input[k], existing[k]));
  if (changed.length === 0) return existing;

  if (existing.status === 'running') {
    const locked = changed.filter((k) => (LOCKED_WHEN_RUNNING as readonly string[]).includes(k));
    if (locked.length) {
      throw new HttpError(
        409,
        `Cannot change ${locked.join(', ')} while the experiment is running: they are part of the pre-registered design. Stop the experiment and start a new one instead.`,
      );
    }
    if (changed.includes('coverage') && input.coverage < existing.coverage) {
      throw new HttpError(409, 'Coverage can only be increased while running: removing users mid-test switches their experience and biases results.');
    }
    if (changed.includes('coverage') && existing.layerKey) {
      throw new HttpError(409, 'Coverage of a layered experiment is fixed by its layer allocation while running.');
    }
  } else if (existing.status === 'stopped' || existing.status === 'archived') {
    const blocked = changed.filter((k) => !EDITABLE_WHEN_DONE.has(k));
    if (blocked.length) throw new HttpError(409, `Only name, description and owner can be edited after an experiment has stopped (tried: ${blocked.join(', ')}).`);
  }

  const updated = saveExperiment(db, { ...existing, ...input });
  const details: Record<string, unknown> = { fields: changed };
  if (existing.status === 'running') {
    if (changed.includes('secondaryMetricIds') || changed.includes('guardrailMetricIds')) details.note = 'Metrics added after start are exploratory.';
    if (changed.includes('targeting')) details.note = 'Targeting changed mid-test: the analysed population changed.';
  }
  audit(db, existing.id, 'updated', details);
  return updated;
}

/** First-fit allocation of a [start, end) slice of width `width` in [0, 1). */
export function allocateLayerRange(occupied: [number, number][], width: number): [number, number] | null {
  const eps = 1e-9;
  const sorted = [...occupied].sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [s, e] of sorted) {
    if (s - cursor >= width - eps) return [cursor, Math.min(1, cursor + width)];
    cursor = Math.max(cursor, e);
  }
  if (1 - cursor >= width - eps) return [cursor, Math.min(1, cursor + width)];
  return null;
}

export function startExperiment(db: DB, e: Experiment, now = Date.now()): Experiment {
  if (e.status !== 'draft') throw new HttpError(409, `Only draft experiments can be started (status: ${e.status}).`);
  if (!getMetric(db, e.primaryMetricId)) throw new HttpError(400, 'The primary metric no longer exists.');
  let layerRange: [number, number] | null = null;
  if (e.layerKey) {
    const occupied = layerOccupancy(db, e.layerKey, e.id);
    layerRange = allocateLayerRange(occupied, e.coverage);
    if (!layerRange) {
      const free = 1 - occupied.reduce((a, [s, en]) => a + (en - s), 0);
      throw new HttpError(409, `Layer "${e.layerKey}" does not have ${(e.coverage * 100).toFixed(0)}% of traffic free (about ${(free * 100).toFixed(0)}% left). Lower the coverage or stop another experiment in the layer.`);
    }
  }
  const started = saveExperiment(db, { ...e, status: 'running', startedAt: now, layerRange });
  audit(db, e.id, 'started', { layerRange, plannedUsersPerVariant: e.stats.plannedUsersPerVariant });
  return started;
}

export function stopExperiment(db: DB, e: Experiment, input: z.infer<typeof stopSchema>, finalResults: ExperimentResults | null, now = Date.now()): Experiment {
  if (e.status !== 'running') throw new HttpError(409, `Only running experiments can be stopped (status: ${e.status}).`);
  const control = e.variants[0].key;
  if (input.outcome === 'shipped') {
    if (!input.variantKey || !e.variants.some((v) => v.key === input.variantKey)) throw new HttpError(400, 'Choose which variant was shipped.');
  }
  const shipped = input.outcome === 'shipped' ? input.variantKey : null;
  const rolloutVariant = input.rollout && shipped && shipped !== control ? shipped : null;
  const stopped = saveExperiment(db, {
    ...e,
    status: 'stopped',
    stoppedAt: now,
    rolloutVariant,
    decision: { outcome: input.outcome, variantKey: shipped, rationale: input.rationale, decidedAt: now },
  });
  if (finalResults) saveSnapshot(db, finalResults);
  audit(db, e.id, 'stopped', { outcome: input.outcome, variantKey: shipped, rolloutVariant, recommendation: finalResults?.decision.verdict });
  return stopped;
}

export function archiveExperiment(db: DB, e: Experiment): Experiment {
  if (e.status === 'running') throw new HttpError(409, 'Stop the experiment before archiving it.');
  if (e.status === 'archived') return e;
  const archived = saveExperiment(db, { ...e, status: 'archived' });
  audit(db, e.id, 'archived');
  return archived;
}
