/**
 * Experiment planning: sample size, minimum detectable effect, power and
 * duration. Used by the design wizard (client side) and the analysis pipeline.
 */
import { normalCdf, normalInv } from './distributions';
import { sequentialTuning } from './compare';

export type PowerMetricKind = 'proportion' | 'mean';

export interface PowerInputs {
  kind: PowerMetricKind;
  /** Baseline conversion rate (0-1) for proportions, or baseline mean for means. */
  baseline: number;
  /** Per-user standard deviation (means only). */
  stdDev?: number;
  /** Two-sided significance level, e.g. 0.05. */
  alpha: number;
  /** Desired power, e.g. 0.8. */
  power: number;
  /** Total number of variants, including control. */
  variants: number;
  /** Plan for the always-valid sequential test (needs more users, allows early stopping). */
  sequential?: boolean;
}

/** Bonferroni-adjusted alpha for (variants − 1) treatment comparisons. */
export function adjustedAlpha(alpha: number, variants: number): number {
  return alpha / Math.max(1, variants - 1);
}

/**
 * Critical value of the test statistic at the planned sample size.
 * For the sequential test this is the width of the confidence sequence at
 * N = N* in standard-error units, which is independent of N*.
 */
export function criticalValue(alpha: number, sequential = false): number {
  if (!sequential) return normalInv(1 - alpha / 2);
  const k = sequentialTuning(alpha);
  return Math.sqrt(((2 * (1 + k)) / k) * (Math.log(1 / alpha) + 0.5 * Math.log(1 + k)));
}

function zSum(i: PowerInputs): number {
  return criticalValue(adjustedAlpha(i.alpha, i.variants), i.sequential) + normalInv(i.power);
}

/** Users needed in each variant to detect a relative effect of `mde` (e.g. 0.05 = +5%). */
export function sampleSizePerVariant(i: PowerInputs & { mde: number }): number {
  const mde = Math.abs(i.mde);
  if (!(mde > 0) || !(i.baseline !== 0)) return Infinity;
  const z = zSum(i);
  if (i.kind === 'proportion') {
    const p1 = i.baseline;
    const p2 = p1 * (1 + mde);
    if (p1 <= 0 || p1 >= 1 || p2 >= 1) return Infinity;
    const n = (z * z * (p1 * (1 - p1) + p2 * (1 - p2))) / (p2 - p1) ** 2;
    return Math.ceil(n);
  }
  const sd = i.stdDev ?? 0;
  if (!(sd > 0)) return Infinity;
  const delta = Math.abs(i.baseline) * mde;
  return Math.ceil((2 * z * z * sd * sd) / (delta * delta));
}

/** Smallest relative effect detectable with `usersPerVariant` users per variant. */
export function minimumDetectableEffect(i: PowerInputs & { usersPerVariant: number }): number {
  const n = i.usersPerVariant;
  if (!(n > 1)) return Infinity;
  const z = zSum(i);
  if (i.kind === 'mean') {
    const sd = i.stdDev ?? 0;
    if (!(sd > 0) || i.baseline === 0) return Infinity;
    return (z * sd * Math.sqrt(2 / n)) / Math.abs(i.baseline);
  }
  const p1 = i.baseline;
  if (p1 <= 0 || p1 >= 1) return Infinity;
  // Solve n(mde) = n by bisection (variance depends on the treatment rate).
  let lo = 0;
  let hi = 1 / p1 - 1 - 1e-12;
  if (sampleSizePerVariant({ ...i, mde: hi }) > n) return Infinity;
  for (let k = 0; k < 200; k++) {
    const mid = (lo + hi) / 2;
    if (sampleSizePerVariant({ ...i, mde: mid }) > n) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-9) break;
  }
  return hi;
}

/** Power achieved for a relative effect `mde` with `usersPerVariant` users per variant. */
export function achievedPower(i: Omit<PowerInputs, 'power'> & { mde: number; usersPerVariant: number }): number {
  const n = i.usersPerVariant;
  const crit = criticalValue(adjustedAlpha(i.alpha, i.variants), i.sequential);
  let se: number;
  let delta: number;
  if (i.kind === 'proportion') {
    const p1 = i.baseline;
    const p2 = Math.min(1, p1 * (1 + i.mde));
    se = Math.sqrt((p1 * (1 - p1) + p2 * (1 - p2)) / n);
    delta = Math.abs(p2 - p1);
  } else {
    se = (i.stdDev ?? 0) * Math.sqrt(2 / n);
    delta = Math.abs(i.baseline * i.mde);
  }
  if (!(se > 0)) return 0;
  return normalCdf(delta / se - crit);
}

export interface DurationEstimate {
  /** Users needed across all variants. */
  totalUsers: number;
  /** Raw days needed given traffic. */
  days: number;
  /** Recommended days: at least `minDays`, rounded up to whole weeks. */
  recommendedDays: number;
}

/**
 * How long the test must run. `dailyUsers` is new eligible users per day
 * (users who would hit the experiment), `coverage` the share enrolled.
 */
export function estimateDuration(args: { usersPerVariant: number; variants: number; dailyUsers: number; coverage: number; minDays?: number }): DurationEstimate {
  const totalUsers = args.usersPerVariant * args.variants;
  const perDay = args.dailyUsers * Math.max(0, Math.min(1, args.coverage));
  const days = perDay > 0 ? Math.ceil(totalUsers / perDay) : Infinity;
  const minDays = args.minDays ?? 7;
  const recommendedDays = Number.isFinite(days) ? Math.ceil(Math.max(days, minDays) / 7) * 7 : Infinity;
  return { totalUsers, days, recommendedDays };
}
