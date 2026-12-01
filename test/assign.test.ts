import { describe, expect, it } from 'vitest';
import { assign, matchesCondition, variantFor } from '../src/shared/assign';
import { murmur3 } from '../src/shared/hash';
import type { SdkExperiment } from '../src/shared/types';
import { srmTest, chiSquareSf } from '../src/stats';

describe('murmur3 (x86, 32-bit)', () => {
  // Reference vectors from the Python `mmh3` package (unsigned).
  const vectors: [string, number, number][] = [
    ['', 0, 0],
    ['', 1, 1364076727],
    ['', 4294967295, 2180083513],
    ['abc', 0, 3017643002],
    ['aaaa', 2538058380, 1519878282],
    ['Hello, world!', 2538058380, 612912314],
    ['The quick brown fox jumps over the lazy dog', 2538058380, 799549133],
    ['olá mundo ✓', 0, 3105813274],
    ['seed123|variant|user-42', 0, 838550235],
  ];
  it.each(vectors)('hash(%j, %d) = %d', (s, seed, expected) => {
    expect(murmur3(s, seed)).toBe(expected);
  });
});

const exp = (overrides: Partial<SdkExperiment> = {}): SdkExperiment => ({
  key: 'checkout-button',
  seed: 'f3a9c2',
  status: 'running',
  variants: [
    { key: 'control', weight: 1 },
    { key: 'treatment', weight: 1 },
  ],
  coverage: 1,
  targeting: [],
  layer: null,
  rolloutVariant: null,
  ...overrides,
});

const users = (n: number) => Array.from({ length: n }, (_, i) => `user-${i}`);

describe('assignment', () => {
  it('is deterministic', () => {
    const e = exp();
    for (const u of users(1000)) expect(assign(e, e.key, u, {}).variant).toBe(assign(e, e.key, u, {}).variant);
  });

  it('splits traffic according to weights (no sample ratio mismatch)', () => {
    const e = exp({ variants: [{ key: 'a', weight: 50 }, { key: 'b', weight: 25 }, { key: 'c', weight: 25 }] });
    const counts: Record<string, number> = { a: 0, b: 0, c: 0 };
    for (const u of users(200_000)) counts[variantFor(e.seed, e.variants, u)]++;
    const srm = srmTest([counts.a, counts.b, counts.c], [50, 25, 25])!;
    expect(srm.pValue).toBeGreaterThan(0.001);
    expect(counts.a / 200_000).toBeCloseTo(0.5, 2);
  });

  it('assigns independently across experiments (no carry-over)', () => {
    const a = exp({ seed: 'seed-a' });
    const b = exp({ seed: 'seed-b' });
    const table = [
      [0, 0],
      [0, 0],
    ];
    for (const u of users(100_000)) {
      const i = assign(a, a.key, u, {}).variant === 'control' ? 0 : 1;
      const j = assign(b, b.key, u, {}).variant === 'control' ? 0 : 1;
      table[i][j]++;
    }
    const n = 100_000;
    const rows = table.map((r) => r[0] + r[1]);
    const cols = [table[0][0] + table[1][0], table[0][1] + table[1][1]];
    let chi = 0;
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) chi += (table[i][j] - (rows[i] * cols[j]) / n) ** 2 / ((rows[i] * cols[j]) / n);
    expect(chiSquareSf(chi, 1)).toBeGreaterThan(0.001);
  });

  it('raising coverage only adds users and never changes existing assignments', () => {
    const low = exp({ coverage: 0.2 });
    const high = exp({ coverage: 0.5 });
    let enrolledLow = 0;
    for (const u of users(20_000)) {
      const l = assign(low, low.key, u, {});
      const h = assign(high, high.key, u, {});
      if (l.inExperiment) {
        enrolledLow++;
        expect(h.inExperiment).toBe(true);
        expect(h.variant).toBe(l.variant);
      }
    }
    expect(enrolledLow / 20_000).toBeCloseTo(0.2, 1);
  });

  it('keeps experiments in the same layer mutually exclusive', () => {
    const a = exp({ key: 'a', seed: 's1', layer: { key: 'checkout', start: 0, end: 0.5 } });
    const b = exp({ key: 'b', seed: 's2', layer: { key: 'checkout', start: 0.5, end: 1 } });
    let inA = 0;
    let inB = 0;
    for (const u of users(20_000)) {
      const x = assign(a, 'a', u, {}).inExperiment;
      const y = assign(b, 'b', u, {}).inExperiment;
      expect(x && y).toBe(false);
      if (x) inA++;
      if (y) inB++;
    }
    expect(inA + inB).toBe(20_000);
  });

  it('honours targeting, forced variants, rollouts and missing user ids', () => {
    const e = exp({ targeting: [{ attribute: 'country', operator: 'in', value: ['PT', 'ES'] }] });
    expect(assign(e, e.key, 'u1', { country: 'FR' })).toMatchObject({ variant: 'control', inExperiment: false, reason: 'not_targeted' });
    expect(assign(e, e.key, 'u1', { country: 'PT' }).inExperiment).toBe(true);
    expect(assign(e, e.key, 'u1', { country: 'PT' }, { forcedVariant: 'treatment' })).toMatchObject({ variant: 'treatment', inExperiment: false, reason: 'forced' });
    expect(assign(e, e.key, null, { country: 'PT' })).toMatchObject({ inExperiment: false, reason: 'no_user_id' });
    const stopped = exp({ status: 'stopped', rolloutVariant: 'treatment' });
    expect(assign(stopped, stopped.key, 'u1', {})).toMatchObject({ variant: 'treatment', inExperiment: false, reason: 'rollout' });
    expect(assign(undefined, 'missing', 'u1', {}, { fallbackVariant: 'off' })).toMatchObject({ variant: 'off', reason: 'not_found' });
  });
});

describe('targeting operators', () => {
  const attrs = { country: 'PT', age: 34, plan: 'pro', beta: true, email: 'a@example.com' };
  it.each([
    [{ attribute: 'country', operator: 'eq', value: 'PT' }, true],
    [{ attribute: 'country', operator: 'neq', value: 'PT' }, false],
    [{ attribute: 'age', operator: 'gte', value: 34 }, true],
    [{ attribute: 'age', operator: 'gt', value: '40' }, false],
    [{ attribute: 'age', operator: 'lt', value: 40 }, true],
    [{ attribute: 'plan', operator: 'nin', value: ['free', 'trial'] }, true],
    [{ attribute: 'beta', operator: 'eq', value: true }, true],
    [{ attribute: 'email', operator: 'contains', value: '@example.com' }, true],
    [{ attribute: 'missing', operator: 'exists' }, false],
    [{ attribute: 'missing', operator: 'not_exists' }, true],
    [{ attribute: 'missing', operator: 'gt', value: 1 }, false],
  ] as const)('%j → %s', (cond, expected) => {
    expect(matchesCondition(cond as never, attrs)).toBe(expected);
  });
});
