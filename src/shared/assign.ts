/**
 * Assignment logic shared by the SDK (client-side assignment) and the server
 * (server-side assignment API and exposure verification).
 *
 * Design choices that keep experiments valid:
 *  - Independent hashes for coverage and variant: raising coverage only adds
 *    users; nobody who was already enrolled changes variant.
 *  - Each experiment has its own random seed, so assignments are
 *    uncorrelated across experiments (no carry-over bias).
 *  - Layers give mutually exclusive experiments disjoint slices of traffic.
 *  - Forced (QA) and rollout assignments are never logged as exposures.
 */
import { bucket } from './hash';
import type { Assignment, Attributes, SdkExperiment, SdkVariant, TargetingCondition } from './types';

export function coverageBucket(seed: string, userId: string): number {
  return bucket(`${seed}|coverage|${userId}`);
}

export function variantBucket(seed: string, userId: string): number {
  return bucket(`${seed}|variant|${userId}`);
}

export function layerBucket(layerKey: string, userId: string): number {
  return bucket(`${layerKey}|layer|${userId}`);
}

/** Pick a variant by weight using the user's variant bucket. */
export function variantFor(seed: string, variants: SdkVariant[], userId: string): string {
  const total = variants.reduce((a, v) => a + Math.max(0, v.weight), 0);
  if (total <= 0 || variants.length === 0) return variants[0]?.key ?? 'control';
  const target = variantBucket(seed, userId) * total;
  let cumulative = 0;
  for (const v of variants) {
    cumulative += Math.max(0, v.weight);
    if (target < cumulative) return v.key;
  }
  return variants[variants.length - 1].key;
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function looselyEqual(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return a === b;
  const na = asNumber(a);
  const nb = asNumber(b);
  if (na !== null && nb !== null) return na === nb;
  return String(a) === String(b);
}

export function matchesCondition(c: TargetingCondition, attributes: Attributes): boolean {
  const actual = attributes[c.attribute];
  const present = actual !== undefined && actual !== null && actual !== '';
  switch (c.operator) {
    case 'exists':
      return present;
    case 'not_exists':
      return !present;
    case 'eq':
      return looselyEqual(actual, c.value);
    case 'neq':
      return !looselyEqual(actual, c.value);
    case 'in':
      return Array.isArray(c.value) && c.value.some((v) => looselyEqual(actual, v));
    case 'nin':
      return !Array.isArray(c.value) || !c.value.some((v) => looselyEqual(actual, v));
    case 'contains':
      return present && String(actual).includes(String(c.value ?? ''));
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = asNumber(actual);
      const b = asNumber(c.value);
      if (a === null || b === null) return false;
      if (c.operator === 'gt') return a > b;
      if (c.operator === 'gte') return a >= b;
      if (c.operator === 'lt') return a < b;
      return a <= b;
    }
    default:
      return false;
  }
}

export function matchesTargeting(conditions: TargetingCondition[], attributes: Attributes): boolean {
  return conditions.every((c) => matchesCondition(c, attributes));
}

export interface AssignOptions {
  /** Variant forced for QA (e.g. from a URL parameter). Never logged. */
  forcedVariant?: string | null;
  /** Variant returned when the experiment is unknown. Default "control". */
  fallbackVariant?: string;
}

export function assign(experiment: SdkExperiment | undefined, experimentKey: string, userId: string | null | undefined, attributes: Attributes, opts: AssignOptions = {}): Assignment {
  if (!experiment || experiment.variants.length === 0) {
    return { experimentKey, variant: opts.fallbackVariant ?? 'control', inExperiment: false, reason: 'not_found' };
  }
  const control = experiment.variants[0].key;
  const result = (variant: string, inExperiment: boolean, reason: Assignment['reason']): Assignment => ({ experimentKey, variant, inExperiment, reason });

  if (opts.forcedVariant && experiment.variants.some((v) => v.key === opts.forcedVariant)) {
    return result(opts.forcedVariant, false, 'forced');
  }
  if (!matchesTargeting(experiment.targeting, attributes)) return result(control, false, 'not_targeted');
  if (experiment.status === 'stopped') {
    const rollout = experiment.rolloutVariant && experiment.variants.some((v) => v.key === experiment.rolloutVariant) ? experiment.rolloutVariant : control;
    return result(rollout, false, 'rollout');
  }
  if (!userId) return result(control, false, 'no_user_id');

  if (experiment.layer) {
    const b = layerBucket(experiment.layer.key, userId);
    if (b < experiment.layer.start || b >= experiment.layer.end) return result(control, false, 'not_in_layer');
  } else if (coverageBucket(experiment.seed, userId) >= experiment.coverage) {
    return result(control, false, 'not_in_coverage');
  }

  return result(variantFor(experiment.seed, experiment.variants, userId), true, 'assigned');
}
