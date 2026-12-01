/**
 * Turns per-variant sufficient statistics (sums that SQL can compute cheaply)
 * into point estimates and estimator variances, including:
 *  - conversion and mean metrics (mean of per-user values),
 *  - ratio metrics (sum of numerator / sum of denominator, delta method),
 *  - CUPED variance reduction using each user's pre-exposure value.
 */

export type MetricKind = 'conversion' | 'mean' | 'ratio';

/** Sufficient statistics for one variant of one metric. */
export interface SufficientStats {
  /** Analysis units (users) in the variant. */
  n: number;
  /** Σy: sum of per-user metric values (numerator for ratio metrics). */
  sum: number;
  /** Σy² */
  sumSq: number;
  /** Ratio metrics: Σd, Σd², Σy·d for the per-user denominator d. */
  denSum?: number;
  denSumSq?: number;
  crossSum?: number;
  /** CUPED: Σx, Σx², Σx·y for the per-user pre-exposure covariate x. */
  covSum?: number;
  covSumSq?: number;
  covCrossSum?: number;
}

export interface ArmEstimate {
  n: number;
  /** Point estimate used for inference (CUPED-adjusted when applied). */
  mean: number;
  /** Unadjusted point estimate (what users see as "the conversion rate"). */
  rawMean: number;
  /** Variance of the estimator `mean` (standard error squared). */
  variance: number;
  /** Per-unit variance of the metric before any adjustment (useful for planning). */
  unitVariance: number;
}

export interface EstimateResult {
  arms: ArmEstimate[];
  cuped: { applied: boolean; theta: number; varianceReduction: number } | null;
}

function sampleVariance(n: number, sum: number, sumSq: number): number {
  if (n < 2) return 0;
  const mean = sum / n;
  return Math.max(0, (sumSq - n * mean * mean) / (n - 1));
}

function sampleCovariance(n: number, sumA: number, sumB: number, sumAB: number): number {
  if (n < 2) return 0;
  return (sumAB - (sumA * sumB) / n) / (n - 1);
}

function meanEstimate(s: SufficientStats): ArmEstimate {
  const mean = s.n > 0 ? s.sum / s.n : 0;
  const unitVariance = sampleVariance(s.n, s.sum, s.sumSq);
  return { n: s.n, mean, rawMean: mean, variance: s.n > 0 ? unitVariance / s.n : 0, unitVariance };
}

function ratioEstimate(s: SufficientStats): ArmEstimate {
  const n = s.n;
  const denSum = s.denSum ?? 0;
  if (n < 1 || denSum === 0) {
    return { n, mean: 0, rawMean: 0, variance: 0, unitVariance: 0 };
  }
  const muN = s.sum / n;
  const muD = denSum / n;
  const ratio = s.sum / denSum;
  const varN = sampleVariance(n, s.sum, s.sumSq);
  const varD = sampleVariance(n, denSum, s.denSumSq ?? 0);
  const cov = sampleCovariance(n, s.sum, denSum, s.crossSum ?? 0);
  // Delta method: Var(N̄/D̄) ≈ (σN²/μD² − 2μN·σND/μD³ + μN²·σD²/μD⁴) / n
  const unitVariance = Math.max(0, varN / muD ** 2 - (2 * muN * cov) / muD ** 3 + (muN ** 2 * varD) / muD ** 4);
  return { n, mean: ratio, rawMean: ratio, variance: unitVariance / n, unitVariance };
}

/**
 * Compute per-arm estimates. When `cuped` is true and covariate sums are
 * present (conversion/mean metrics only), applies CUPED:
 *   y_adj = y − θ(x − x̄),  θ = Cov(x, y) / Var(x)  (pooled over all arms)
 * which keeps estimates unbiased (randomization makes x independent of the
 * treatment) while removing the variance explained by pre-exposure behaviour.
 */
export function computeEstimates(kind: MetricKind, stats: SufficientStats[], opts: { cuped?: boolean } = {}): EstimateResult {
  if (kind === 'ratio') {
    return { arms: stats.map(ratioEstimate), cuped: null };
  }
  const raw = stats.map(meanEstimate);
  const hasCovariate = stats.every((s) => s.covSum !== undefined && s.covSumSq !== undefined && s.covCrossSum !== undefined);
  if (!opts.cuped || !hasCovariate) {
    return { arms: raw, cuped: opts.cuped ? { applied: false, theta: 0, varianceReduction: 0 } : null };
  }

  const N = stats.reduce((a, s) => a + s.n, 0);
  const sumX = stats.reduce((a, s) => a + (s.covSum ?? 0), 0);
  const sumXX = stats.reduce((a, s) => a + (s.covSumSq ?? 0), 0);
  const sumY = stats.reduce((a, s) => a + s.sum, 0);
  const sumXY = stats.reduce((a, s) => a + (s.covCrossSum ?? 0), 0);
  const varX = sampleVariance(N, sumX, sumXX);
  if (N < 3 || varX <= 0) {
    return { arms: raw, cuped: { applied: false, theta: 0, varianceReduction: 0 } };
  }
  const theta = sampleCovariance(N, sumX, sumY, sumXY) / varX;
  const meanXAll = sumX / N;

  let rawVarTotal = 0;
  let adjVarTotal = 0;
  const arms = stats.map((s, i) => {
    const base = raw[i];
    if (s.n < 2) return base;
    const meanX = (s.covSum ?? 0) / s.n;
    const vX = sampleVariance(s.n, s.covSum ?? 0, s.covSumSq ?? 0);
    const cXY = sampleCovariance(s.n, s.covSum ?? 0, s.sum, s.covCrossSum ?? 0);
    const adjUnitVar = Math.max(0, base.unitVariance + theta * theta * vX - 2 * theta * cXY);
    rawVarTotal += base.variance;
    adjVarTotal += adjUnitVar / s.n;
    return {
      ...base,
      mean: base.mean - theta * (meanX - meanXAll),
      variance: adjUnitVar / s.n,
    };
  });
  const varianceReduction = rawVarTotal > 0 ? 1 - adjVarTotal / rawVarTotal : 0;
  return { arms, cuped: { applied: true, theta, varianceReduction } };
}
