/**
 * Sample Ratio Mismatch (SRM) check: a chi-square goodness-of-fit test of the
 * observed users per variant against the configured traffic weights.
 *
 * An SRM means the randomization or the exposure logging is broken (bots,
 * redirects that drop users, caching, SDK bugs, ...). When it fires, the
 * results cannot be trusted no matter how significant they look.
 */
import { chiSquareSf } from './distributions';

/** Conventional threshold: SRM is flagged when p < 0.001. */
export const SRM_THRESHOLD = 0.001;

export interface SrmResult {
  chiSquare: number;
  pValue: number;
  expected: number[];
  observedShare: number[];
  expectedShare: number[];
  mismatch: boolean;
}

export function srmTest(observed: number[], weights: number[], threshold = SRM_THRESHOLD): SrmResult | null {
  const total = observed.reduce((a, b) => a + b, 0);
  const wTotal = weights.reduce((a, b) => a + b, 0);
  if (total === 0 || wTotal <= 0 || observed.length !== weights.length || observed.length < 2) return null;
  const expectedShare = weights.map((w) => w / wTotal);
  const expected = expectedShare.map((s) => s * total);
  let chiSquare = 0;
  for (let i = 0; i < observed.length; i++) {
    if (expected[i] > 0) chiSquare += (observed[i] - expected[i]) ** 2 / expected[i];
  }
  const df = expected.filter((e) => e > 0).length - 1;
  const pValue = df > 0 ? chiSquareSf(chiSquare, df) : 1;
  return {
    chiSquare,
    pValue,
    expected,
    observedShare: observed.map((o) => o / total),
    expectedShare,
    mismatch: pValue < threshold,
  };
}
