import { describe, expect, it } from 'vitest';
import ref from './fixtures/scipy-reference.json';
import {
  achievedPower,
  betaInc,
  chiSquareSf,
  compareArms,
  computeEstimates,
  criticalValue,
  decide,
  estimateDuration,
  logGamma,
  minimumDetectableEffect,
  normalCdf,
  normalInv,
  sampleSizePerVariant,
  srmTest,
  studentTInv,
  studentTSf,
  type ArmEstimate,
  type SufficientStats,
} from '../src/stats';
import { close, rng } from './helpers';

/**
 * Reference values in fixtures/scipy-reference.json were produced with
 * SciPy 1.18 / statsmodels 0.15 (see docs/STATISTICS.md for the script).
 */

describe('distributions vs SciPy', () => {
  it('normal CDF (including extreme tails)', () => {
    for (const [x, p] of ref.normCdf) expect(close(normalCdf(x), p, 1e-12)).toBe(true);
  });
  it('normal quantile', () => {
    for (const [p, x] of ref.normPpf) expect(close(normalInv(p), x, 1e-9)).toBe(true);
  });
  it("Student's t survival function", () => {
    for (const [t, df, p] of ref.tSf) expect(close(studentTSf(t, df), p, 1e-9)).toBe(true);
  });
  it("Student's t quantile", () => {
    for (const [p, df, t] of ref.tPpf) expect(close(studentTInv(p, df), t, 1e-8)).toBe(true);
  });
  it('chi-square survival function', () => {
    for (const [x, df, p] of ref.chi2Sf) expect(close(chiSquareSf(x, df), p, 1e-9)).toBe(true);
  });
  it('regularized incomplete beta and log-gamma', () => {
    for (const [x, a, b, v] of ref.betaInc) expect(close(betaInc(x, a, b), v, 1e-10)).toBe(true);
    for (const [x, v] of ref.logGamma) expect(close(logGamma(x), v, 1e-10, 1e-12)).toBe(true);
  });
});

function arms(control: SufficientStats, treatment: SufficientStats, cuped = false): [ArmEstimate, ArmEstimate] {
  const { arms } = computeEstimates('mean', [control, treatment], { cuped });
  return [arms[0], arms[1]];
}

describe('Welch t-test vs scipy.stats.ttest_ind(equal_var=False)', () => {
  for (const name of ['welchSmall', 'welchConversion', 'welchBonferroni'] as const) {
    it(name, () => {
      const c = ref[name] as { control: SufficientStats; treatment: SufficientStats; alpha: number; comparisons?: number; expected: { p: number; df: number; lo: number; hi: number; diff: number } };
      const [a, b] = arms(c.control, c.treatment);
      const r = compareArms(a, b, { alpha: c.alpha, comparisons: c.comparisons });
      expect(close(r.absolute.estimate, c.expected.diff, 1e-9)).toBe(true);
      expect(close(r.rawPValue, c.expected.p, 1e-7)).toBe(true);
      expect(close(r.degreesOfFreedom!, c.expected.df, 1e-7)).toBe(true);
      expect(close(r.absolute.lower, c.expected.lo, 1e-7)).toBe(true);
      expect(close(r.absolute.upper, c.expected.hi, 1e-7)).toBe(true);
      // Bonferroni: adjusted p is raw p × comparisons, CI at alpha / comparisons.
      expect(close(r.pValue, Math.min(1, c.expected.p * (c.comparisons ?? 1)), 1e-7)).toBe(true);
    });
  }
});

describe('CUPED', () => {
  it('matches a Welch test on explicitly adjusted per-user values', () => {
    const c = ref.cuped;
    const { arms: est, cuped } = computeEstimates('mean', [c.control, c.treatment], { cuped: true });
    expect(cuped?.applied).toBe(true);
    expect(close(cuped!.theta, c.theta, 1e-9)).toBe(true);
    expect(close(est[0].mean, c.adjMeans[0], 1e-9)).toBe(true);
    expect(close(est[1].mean, c.adjMeans[1], 1e-9)).toBe(true);
    expect(close(cuped!.varianceReduction, c.varianceReduction, 1e-9)).toBe(true);
    const r = compareArms(est[0], est[1], { alpha: c.alpha });
    expect(close(r.rawPValue, c.expected.p, 1e-6)).toBe(true);
    expect(close(r.absolute.lower, c.expected.lo, 1e-7)).toBe(true);
    // Variance reduction is substantial for a strongly correlated covariate.
    expect(cuped!.varianceReduction).toBeGreaterThan(0.5);
  });

  it('falls back gracefully when the covariate has no variance', () => {
    const s: SufficientStats = { n: 100, sum: 10, sumSq: 10, covSum: 0, covSumSq: 0, covCrossSum: 0 };
    const { arms: est, cuped } = computeEstimates('conversion', [s, s], { cuped: true });
    expect(cuped?.applied).toBe(false);
    expect(est[0].mean).toBeCloseTo(0.1);
  });
});

describe('ratio metrics (delta method)', () => {
  it('matches the closed-form delta-method variance', () => {
    const { arms: est } = computeEstimates('ratio', [ref.ratio.stats]);
    expect(close(est[0].mean, ref.ratio.ratio, 1e-12)).toBe(true);
    expect(close(est[0].variance, ref.ratio.variance, 1e-9)).toBe(true);
  });
});

describe('relative lift and edge cases', () => {
  it('computes the relative lift with a delta-method interval', () => {
    const control: ArmEstimate = { n: 10000, mean: 0.1, rawMean: 0.1, variance: 0.09 / 10000, unitVariance: 0.09 };
    const treatment: ArmEstimate = { n: 10000, mean: 0.11, rawMean: 0.11, variance: 0.0979 / 10000, unitVariance: 0.0979 };
    const r = compareArms(control, treatment, { alpha: 0.05 });
    expect(r.relative!.estimate).toBeCloseTo(0.1, 10);
    const expectedSe = Math.sqrt(treatment.variance / 0.01 + (0.11 ** 2 * control.variance) / 0.1 ** 4);
    expect(r.relative!.se).toBeCloseTo(expectedSe, 12);
    expect(r.relative!.lower).toBeLessThan(0.1);
    expect(r.outcome).toBe('winning');
  });

  it('respects metric direction (lower is better)', () => {
    const control: ArmEstimate = { n: 10000, mean: 0.3, rawMean: 0.3, variance: 0.21 / 10000, unitVariance: 0.21 };
    const treatment: ArmEstimate = { n: 10000, mean: 0.28, rawMean: 0.28, variance: 0.2016 / 10000, unitVariance: 0.2016 };
    const r = compareArms(control, treatment, { alpha: 0.05, higherIsBetter: false });
    expect(r.outcome).toBe('winning');
    expect(r.chanceToWin).toBeGreaterThan(0.99);
  });

  it('returns an inconclusive result instead of NaNs when there is no variance', () => {
    const zero: ArmEstimate = { n: 500, mean: 0, rawMean: 0, variance: 0, unitVariance: 0 };
    const r = compareArms(zero, zero, { alpha: 0.05 });
    expect(r.pValue).toBe(1);
    expect(r.outcome).toBe('inconclusive');
    expect(r.relative).toBeNull();
  });

  it('Bayesian risk is consistent: the likely-better option carries less risk', () => {
    const control: ArmEstimate = { n: 5000, mean: 0.1, rawMean: 0.1, variance: 0.09 / 5000, unitVariance: 0.09 };
    const treatment: ArmEstimate = { n: 5000, mean: 0.104, rawMean: 0.104, variance: 0.0932 / 5000, unitVariance: 0.0932 };
    const r = compareArms(control, treatment, { alpha: 0.05 });
    expect(r.chanceToWin).toBeGreaterThan(0.5);
    expect(r.risk.chooseTreatment).toBeLessThan(r.risk.chooseControl);
  });
});

describe('sequential testing (always-valid inference)', () => {
  it('is more conservative than the fixed-horizon test at the planned sample size', () => {
    const control: ArmEstimate = { n: 10000, mean: 0.1, rawMean: 0.1, variance: 0.09 / 10000, unitVariance: 0.09 };
    const treatment: ArmEstimate = { n: 10000, mean: 0.108, rawMean: 0.108, variance: 0.0963 / 10000, unitVariance: 0.0963 };
    const fixed = compareArms(control, treatment, { alpha: 0.05 });
    const seq = compareArms(control, treatment, { alpha: 0.05, sequential: { plannedUsersPerArm: 10000 } });
    expect(seq.pValue).toBeGreaterThan(fixed.pValue);
    const fixedWidth = fixed.absolute.upper - fixed.absolute.lower;
    const seqWidth = seq.absolute.upper - seq.absolute.lower;
    // At N = N*, the width ratio equals criticalValue(seq)/criticalValue(fixed) ≈ 1.55 for α = 0.05.
    expect(seqWidth / fixedWidth).toBeCloseTo(criticalValue(0.05, true) / criticalValue(0.05, false), 2);
    // Significance and CI exclusion agree.
    expect(seq.significant).toBe(seq.absolute.lower > 0 || seq.absolute.upper < 0);
  });
});

describe('power and sample size', () => {
  it('matches the textbook (unpooled normal approximation) formula', () => {
    for (const c of ref.sampleSize) {
      expect(sampleSizePerVariant(c as Parameters<typeof sampleSizePerVariant>[0])).toBe(c.n);
    }
    // And is within 0.1% of statsmodels' arcsine (Cohen's h) solution.
    expect(Math.abs(ref.sampleSize[0].n / ref.statsmodelsCohensH_n - 1)).toBeLessThan(0.001);
  });

  it('MDE and power are consistent inverses of the sample size', () => {
    const base = { kind: 'proportion' as const, baseline: 0.1, alpha: 0.05, power: 0.8, variants: 2 };
    const n = sampleSizePerVariant({ ...base, mde: 0.1 });
    expect(minimumDetectableEffect({ ...base, usersPerVariant: n })).toBeCloseTo(0.1, 3);
    expect(achievedPower({ ...base, mde: 0.1, usersPerVariant: n })).toBeCloseTo(0.8, 2);
    const meanBase = { kind: 'mean' as const, baseline: 50, stdDev: 120, alpha: 0.05, power: 0.8, variants: 2 };
    const nm = sampleSizePerVariant({ ...meanBase, mde: 0.03 });
    expect(minimumDetectableEffect({ ...meanBase, usersPerVariant: nm })).toBeCloseTo(0.03, 4);
  });

  it('sequential plans need more users than fixed-horizon plans', () => {
    const base = { kind: 'proportion' as const, baseline: 0.1, mde: 0.1, alpha: 0.05, power: 0.8, variants: 2 };
    const fixed = sampleSizePerVariant(base);
    const seq = sampleSizePerVariant({ ...base, sequential: true });
    expect(seq / fixed).toBeGreaterThan(1.5);
    expect(seq / fixed).toBeLessThan(2.5);
  });

  it('rounds duration up to whole weeks', () => {
    const d = estimateDuration({ usersPerVariant: 14749, variants: 2, dailyUsers: 5000, coverage: 0.5 });
    expect(d.days).toBe(12);
    expect(d.recommendedDays).toBe(14);
  });
});

describe('sample ratio mismatch', () => {
  it('matches scipy.stats.chisquare', () => {
    for (const c of [ref.srm, ref.srm3]) {
      const r = srmTest(c.observed, c.weights)!;
      expect(close(r.chiSquare, c.chi2, 1e-12)).toBe(true);
      expect(close(r.pValue, c.p, 1e-9)).toBe(true);
    }
    expect(srmTest(ref.srm3.observed, ref.srm3.weights)!.mismatch).toBe(true);
  });
});

/**
 * Statistical validity under repeated looks. Simulates A/A tests (no true
 * effect) and checks the false positive rate:
 *  - a single look at the planned sample: ≈ α
 *  - naive peeking (stop at the first p < α across 20 looks): badly inflated
 *  - sequential testing with the same 20 looks: still ≤ α
 */
describe('A/A simulation: false positive control', () => {
  const sims = 1500;
  const looks = 20;
  const usersPerLook = 500;
  const p = 0.1;
  const random = rng(20261201);
  let fixedFp = 0;
  let naiveFp = 0;
  let seqFp = 0;
  for (let s = 0; s < sims; s++) {
    const st = [
      { n: 0, sum: 0 },
      { n: 0, sum: 0 },
    ];
    let naiveHit = false;
    let seqHit = false;
    let last: ReturnType<typeof compareArms> | null = null;
    for (let l = 0; l < looks; l++) {
      for (const arm of st) {
        for (let u = 0; u < usersPerLook; u++) if (random() < p) arm.sum++;
        arm.n += usersPerLook;
      }
      const est = computeEstimates(
        'conversion',
        st.map((a) => ({ n: a.n, sum: a.sum, sumSq: a.sum })),
      ).arms;
      const fixed = compareArms(est[0], est[1], { alpha: 0.05 });
      const seq = compareArms(est[0], est[1], { alpha: 0.05, sequential: { plannedUsersPerArm: looks * usersPerLook } });
      if (fixed.significant) naiveHit = true;
      if (seq.significant) seqHit = true;
      last = fixed;
    }
    if (last!.significant) fixedFp++;
    if (naiveHit) naiveFp++;
    if (seqHit) seqFp++;
  }

  it('single look at the planned sample keeps the false positive rate near 5%', () => {
    expect(fixedFp / sims).toBeGreaterThan(0.03);
    expect(fixedFp / sims).toBeLessThan(0.07);
  });
  it('naive peeking inflates false positives', () => {
    expect(naiveFp / sims).toBeGreaterThan(0.12);
  });
  it('sequential testing keeps false positives at or below 5% despite peeking', () => {
    expect(seqFp / sims).toBeLessThanOrEqual(0.05);
  });
});

describe('decision engine', () => {
  const strongWin = compareArms(
    { n: 20000, mean: 0.1, rawMean: 0.1, variance: 0.09 / 20000, unitVariance: 0.09 },
    { n: 20000, mean: 0.112, rawMean: 0.112, variance: 0.0995 / 20000, unitVariance: 0.0995 },
    { alpha: 0.05 },
  );
  const strongLoss = compareArms(
    { n: 20000, mean: 0.1, rawMean: 0.1, variance: 0.09 / 20000, unitVariance: 0.09 },
    { n: 20000, mean: 0.09, rawMean: 0.09, variance: 0.0819 / 20000, unitVariance: 0.0819 },
    { alpha: 0.05 },
  );
  const base = {
    engine: 'frequentist' as const,
    winProbability: 0.95,
    sequential: false,
    daysRunning: 14,
    minDays: 7,
    usersPerVariant: [20000, 20000],
    plannedUsersPerVariant: 15000,
    srm: null,
    primaryMetricName: 'Purchase',
    guardrails: [],
    mde: 0.1,
  };

  it('recommends shipping a significant, guardrail-safe winner', () => {
    const d = decide({ ...base, primary: [{ variantKey: 'b', variantName: 'B', comparison: strongWin }] });
    expect(d.verdict).toBe('ship');
    expect(d.variantKey).toBe('b');
  });

  it('blocks on sample ratio mismatch before anything else', () => {
    const d = decide({ ...base, srm: srmTest([21000, 19000], [1, 1]), primary: [{ variantKey: 'b', variantName: 'B', comparison: strongWin }] });
    expect(d.verdict).toBe('srm');
  });

  it('refuses to call a fixed-horizon test before the planned sample (anti-peeking)', () => {
    const d = decide({ ...base, plannedUsersPerVariant: 50000, primary: [{ variantKey: 'b', variantName: 'B', comparison: strongWin }] });
    expect(d.verdict).toBe('keep_running');
    expect(d.reasons.join(' ')).toMatch(/peeking/);
  });

  it('allows early stopping under sequential testing, after the minimum duration', () => {
    const seqWin = compareArms(
      { n: 20000, mean: 0.1, rawMean: 0.1, variance: 0.09 / 20000, unitVariance: 0.09 },
      { n: 20000, mean: 0.115, rawMean: 0.115, variance: 0.1018 / 20000, unitVariance: 0.1018 },
      { alpha: 0.05, sequential: { plannedUsersPerArm: 50000 } },
    );
    expect(seqWin.significant).toBe(true);
    const early = decide({ ...base, sequential: true, plannedUsersPerVariant: 50000, primary: [{ variantKey: 'b', variantName: 'B', comparison: seqWin }] });
    expect(early.verdict).toBe('ship');
    const tooSoon = decide({ ...base, daysRunning: 3, sequential: true, plannedUsersPerVariant: 50000, primary: [{ variantKey: 'b', variantName: 'B', comparison: seqWin }] });
    expect(tooSoon.verdict).toBe('keep_running');
  });

  it('flags guardrail regressions even when the primary metric wins', () => {
    const d = decide({
      ...base,
      primary: [{ variantKey: 'b', variantName: 'B', comparison: strongWin }],
      guardrails: [{ metricName: 'Checkout errors', variantKey: 'b', comparison: strongLoss }],
    });
    expect(d.verdict).toBe('guardrail_failure');
  });

  it('recommends keeping control when all variants lose, and reports flat results', () => {
    expect(decide({ ...base, primary: [{ variantKey: 'b', variantName: 'B', comparison: strongLoss }] }).verdict).toBe('keep_control');
    const flat = compareArms(
      { n: 20000, mean: 0.1, rawMean: 0.1, variance: 0.09 / 20000, unitVariance: 0.09 },
      { n: 20000, mean: 0.1005, rawMean: 0.1005, variance: 0.0904 / 20000, unitVariance: 0.0904 },
      { alpha: 0.05 },
    );
    expect(decide({ ...base, primary: [{ variantKey: 'b', variantName: 'B', comparison: flat }] }).verdict).toBe('no_difference');
  });
});
