/**
 * Treatment-vs-control comparison: frequentist (fixed-horizon Welch t-test or
 * always-valid sequential test) plus a Bayesian read-out of the same data.
 */
import { normalCdf, normalInv, normalPdf, studentTInv, studentTSf } from './distributions';
import type { ArmEstimate } from './estimates';

export interface SequentialOptions {
  /**
   * Users per arm the test is tuned for (normally the planned sample size).
   * The confidence sequence is tightest around this sample size.
   */
  plannedUsersPerArm: number;
}

export interface CompareOptions {
  /** Two-sided significance level, e.g. 0.05. */
  alpha: number;
  /** Number of treatment-vs-control comparisons (Bonferroni correction). Default 1. */
  comparisons?: number;
  /** Whether an increase in the metric is good. Default true. */
  higherIsBetter?: boolean;
  /** Enable always-valid sequential inference (safe to peek at any time). */
  sequential?: SequentialOptions | null;
}

export interface Interval {
  estimate: number;
  lower: number;
  upper: number;
  /** Standard error of the estimate. */
  se: number;
}

export type Outcome = 'winning' | 'losing' | 'inconclusive';

export interface Comparison {
  /** Difference treatment − control in metric units. */
  absolute: Interval;
  /** Relative lift (treatment / control − 1), null when the control mean is 0. */
  relative: Interval | null;
  /** p-value after Bonferroni adjustment (compare against alpha). */
  pValue: number;
  /** p-value before multiple-comparison adjustment. */
  rawPValue: number;
  significant: boolean;
  /** Direction-aware outcome: "winning" means significantly better for the business. */
  outcome: Outcome;
  /** Bayesian probability (flat prior, Gaussian approximation) that treatment is better. */
  chanceToWin: number;
  /** Expected relative loss (as a fraction of the control mean) of each choice. */
  risk: { chooseTreatment: number; chooseControl: number };
  method: 'welch-t' | 'sequential';
  /** Confidence level the intervals are reported at (after correction). */
  confidenceLevel: number;
  degreesOfFreedom: number | null;
}

/** Tuning constant k so that τ² = k·V(N*) minimises the CS width at N* (Howard et al. 2021). */
export function sequentialTuning(alpha: number): number {
  const l = -2 * Math.log(alpha);
  return l + Math.log(l + 1);
}

/**
 * Half-width of the normal-mixture (mSPRT) always-valid confidence interval for
 * an estimate with variance V, mixing variance τ², at level α.
 */
export function mixtureRadius(V: number, tau2: number, alpha: number): number {
  return Math.sqrt(((2 * V * (V + tau2)) / tau2) * (Math.log(1 / alpha) + 0.5 * Math.log((V + tau2) / V)));
}

/** Always-valid p-value 1/Λ for H0: effect = 0 under the normal mixture. */
export function mixturePValue(estimate: number, V: number, tau2: number): number {
  const logLambda = 0.5 * Math.log(V / (V + tau2)) + (tau2 * estimate * estimate) / (2 * V * (V + tau2));
  return Math.min(1, Math.exp(-logLambda));
}

/** Expected loss E[max(0, −δ)] for δ ~ N(m, s²). */
function expectedShortfall(m: number, s: number): number {
  if (s <= 0) return Math.max(0, -m);
  const z = m / s;
  return s * normalPdf(z) - m * normalCdf(-z);
}

function emptyComparison(alpha: number, sequential: boolean): Comparison {
  return {
    absolute: { estimate: 0, lower: NaN, upper: NaN, se: NaN },
    relative: null,
    pValue: 1,
    rawPValue: 1,
    significant: false,
    outcome: 'inconclusive',
    chanceToWin: 0.5,
    risk: { chooseTreatment: NaN, chooseControl: NaN },
    method: sequential ? 'sequential' : 'welch-t',
    confidenceLevel: 1 - alpha,
    degreesOfFreedom: null,
  };
}

export function compareArms(control: ArmEstimate, treatment: ArmEstimate, opts: CompareOptions): Comparison {
  const m = Math.max(1, opts.comparisons ?? 1);
  const alphaAdj = opts.alpha / m;
  const higherIsBetter = opts.higherIsBetter ?? true;
  const sequential = opts.sequential ?? null;

  const V = control.variance + treatment.variance;
  if (control.n < 2 || treatment.n < 2 || !(V > 0) || !Number.isFinite(V)) {
    return emptyComparison(alphaAdj, !!sequential);
  }

  const diff = treatment.mean - control.mean;
  const se = Math.sqrt(V);

  let relVar: number | null = null;
  let rel: number | null = null;
  if (control.mean !== 0) {
    rel = treatment.mean / control.mean - 1;
    relVar = treatment.variance / control.mean ** 2 + (treatment.mean ** 2 * control.variance) / control.mean ** 4;
  }

  let rawPValue: number;
  let absHalfWidth: number;
  let relHalfWidth: number | null = null;
  let df: number | null = null;
  let method: Comparison['method'];

  if (sequential) {
    method = 'sequential';
    const k = sequentialTuning(alphaAdj);
    const nNow = (control.n + treatment.n) / 2;
    const scale = nNow / Math.max(1, sequential.plannedUsersPerArm);
    const tau2 = k * V * scale;
    rawPValue = mixturePValue(diff, V, tau2);
    absHalfWidth = mixtureRadius(V, tau2, alphaAdj);
    if (relVar !== null && relVar > 0) relHalfWidth = mixtureRadius(relVar, k * relVar * scale, alphaAdj);
    // Report the raw (per-comparison) p-value on the same scale as the fixed test.
    rawPValue = Math.min(1, rawPValue);
  } else {
    method = 'welch-t';
    const denom = (control.variance ** 2) / Math.max(1, control.n - 1) + (treatment.variance ** 2) / Math.max(1, treatment.n - 1);
    df = denom > 0 ? (V * V) / denom : Infinity;
    const t = diff / se;
    rawPValue = Math.min(1, 2 * studentTSf(Math.abs(t), df));
    const crit = studentTInv(1 - alphaAdj / 2, df);
    absHalfWidth = crit * se;
    if (relVar !== null) relHalfWidth = crit * Math.sqrt(relVar);
  }

  const pValue = Math.min(1, rawPValue * m);
  const significant = pValue < opts.alpha;
  const better = higherIsBetter ? diff > 0 : diff < 0;
  const outcome: Outcome = significant ? (better ? 'winning' : 'losing') : 'inconclusive';

  // Bayesian read-out (flat prior, Gaussian approximation).
  const sign = higherIsBetter ? 1 : -1;
  const chanceToWin = normalCdf((sign * diff) / se);
  const riskMean = rel !== null && relVar !== null && relVar > 0 ? sign * rel : (sign * diff) / (control.mean || 1);
  const riskSd = rel !== null && relVar !== null && relVar > 0 ? Math.sqrt(relVar) : se / Math.abs(control.mean || 1);
  const risk = {
    chooseTreatment: expectedShortfall(riskMean, riskSd),
    chooseControl: expectedShortfall(-riskMean, riskSd),
  };

  return {
    absolute: { estimate: diff, lower: diff - absHalfWidth, upper: diff + absHalfWidth, se },
    relative:
      rel !== null && relVar !== null
        ? { estimate: rel, lower: rel - (relHalfWidth ?? NaN), upper: rel + (relHalfWidth ?? NaN), se: Math.sqrt(relVar) }
        : null,
    pValue,
    rawPValue,
    significant,
    outcome,
    chanceToWin,
    risk,
    method,
    confidenceLevel: 1 - alphaAdj,
    degreesOfFreedom: df === null || !Number.isFinite(df) ? null : df,
  };
}

/** Two-sided normal critical value; exported for UI helpers. */
export function zCritical(alpha: number): number {
  return normalInv(1 - alpha / 2);
}
