/**
 * Decision engine: turns the statistics into a recommendation that follows
 * experimentation best practice (trust checks first, pre-registered primary
 * metric, guardrails, no peeking on fixed-horizon tests, full weekly cycles).
 */
import type { Comparison, Outcome } from './compare';
import type { SrmResult } from './srm';

export type StatsEngine = 'frequentist' | 'bayesian';

export type Verdict =
  | 'no_data'
  | 'srm'
  | 'keep_running'
  | 'ship'
  | 'keep_control'
  | 'no_difference'
  | 'guardrail_failure';

export interface DecisionInput {
  engine: StatsEngine;
  /** Bayesian engine: chance-to-win threshold, e.g. 0.95. */
  winProbability: number;
  sequential: boolean;
  daysRunning: number;
  minDays: number;
  /** Users per variant, control first. */
  usersPerVariant: number[];
  plannedUsersPerVariant: number | null;
  srm: SrmResult | null;
  primaryMetricName: string;
  /** One entry per treatment variant (control excluded). */
  primary: { variantKey: string; variantName: string; comparison: Comparison }[];
  guardrails: { metricName: string; variantKey: string; comparison: Comparison }[];
  /** Planned relative MDE, used for messaging. */
  mde: number | null;
}

export interface Decision {
  verdict: Verdict;
  headline: string;
  /** Variant recommended for shipping (verdict "ship"). */
  variantKey: string | null;
  reasons: string[];
  /** 0..1: how far along the test is (sample size and minimum duration). */
  progress: number;
  /** True once the result can be acted upon. */
  readyToDecide: boolean;
}

export function outcomeFor(c: Comparison, engine: StatsEngine, winProbability: number): Outcome {
  if (engine === 'bayesian') {
    if (c.chanceToWin >= winProbability) return 'winning';
    if (c.chanceToWin <= 1 - winProbability) return 'losing';
    return 'inconclusive';
  }
  return c.outcome;
}

const pct = (x: number, digits = 1) => `${(x * 100).toFixed(digits)}%`;
const signedPct = (x: number) => `${x >= 0 ? '+' : ''}${pct(x)}`;

function liftText(c: Comparison): string {
  if (c.relative) return `${signedPct(c.relative.estimate)} (CI ${signedPct(c.relative.lower)} to ${signedPct(c.relative.upper)})`;
  return `${c.absolute.estimate >= 0 ? '+' : ''}${c.absolute.estimate.toPrecision(3)} (absolute)`;
}

export function decide(input: DecisionInput): Decision {
  const reasons: string[] = [];
  const totalUsers = input.usersPerVariant.reduce((a, b) => a + b, 0);
  const minUsers = input.usersPerVariant.length ? Math.min(...input.usersPerVariant) : 0;
  const sampleProgress = input.plannedUsersPerVariant ? Math.min(1, minUsers / input.plannedUsersPerVariant) : 1;
  const timeProgress = input.minDays > 0 ? Math.min(1, input.daysRunning / input.minDays) : 1;
  const progress = Math.min(sampleProgress, timeProgress);
  const reachedSample = sampleProgress >= 1;
  const enoughTime = timeProgress >= 1;

  if (totalUsers === 0) {
    return {
      verdict: 'no_data',
      headline: 'No exposures recorded yet',
      variantKey: null,
      reasons: ['Check that the SDK is integrated, the experiment key matches, and users are being exposed (see Integration > Live events).'],
      progress: 0,
      readyToDecide: false,
    };
  }

  if (input.srm?.mismatch) {
    const shares = input.srm.observedShare.map((s, i) => `${pct(s)} vs ${pct(input.srm!.expectedShare[i])} expected`).join(', ');
    return {
      verdict: 'srm',
      headline: 'Sample ratio mismatch: results are not trustworthy',
      variantKey: null,
      reasons: [
        `Traffic split is ${shares} (chi-square p = ${input.srm.pValue.toExponential(2)}).`,
        'Something is filtering users unevenly between variants: redirects, bots, caching, a variant that crashes before logging, or targeting/weights changed mid-test.',
        'Fix the cause and restart the experiment; do not ship based on these numbers.',
      ],
      progress,
      readyToDecide: false,
    };
  }

  const evaluated = input.primary.map((p) => ({
    ...p,
    outcome: outcomeFor(p.comparison, input.engine, input.winProbability),
    guardrailFailures: input.guardrails
      .filter((g) => g.variantKey === p.variantKey && outcomeFor(g.comparison, input.engine, input.winProbability) === 'losing')
      .map((g) => g.metricName),
  }));
  const winners = evaluated.filter((e) => e.outcome === 'winning');
  const safeWinners = winners.filter((e) => e.guardrailFailures.length === 0);
  const losers = evaluated.filter((e) => e.outcome === 'losing');
  const allLosing = evaluated.length > 0 && losers.length === evaluated.length;
  const anySignal = winners.length > 0 || losers.length > 0;

  // Early-stopping rules.
  const canStopEarly = input.engine === 'frequentist' && input.sequential;
  const sampleOk = reachedSample || (canStopEarly && (safeWinners.length > 0 || allLosing));

  if (!enoughTime || !sampleOk) {
    if (!enoughTime) {
      reasons.push(
        `Running for ${input.daysRunning.toFixed(1)} of at least ${input.minDays} days. Keep going to cover a full weekly cycle (weekday/weekend behaviour, novelty effects).`,
      );
    }
    if (!sampleOk && input.plannedUsersPerVariant) {
      reasons.push(`Sample ${pct(sampleProgress, 0)} complete (${minUsers.toLocaleString('en-US')} of ${input.plannedUsersPerVariant.toLocaleString('en-US')} users in the smallest variant).`);
    }
    if (anySignal) {
      if (canStopEarly) {
        reasons.push('Early signal detected. Sequential testing keeps this valid, but wait for the minimum duration before acting.');
      } else {
        reasons.push(
          'Results look significant, but this is a fixed-horizon test: stopping as soon as p < α (peeking) inflates false positives several times over. Wait for the planned sample.',
        );
      }
    }
    for (const e of evaluated) {
      if (e.outcome !== 'inconclusive') reasons.push(`${e.variantName}: ${input.primaryMetricName} ${liftText(e.comparison)} so far.`);
    }
    return { verdict: 'keep_running', headline: 'Keep running: not enough data to decide yet', variantKey: null, reasons, progress, readyToDecide: false };
  }

  if (safeWinners.length > 0) {
    const best = [...safeWinners].sort((a, b) => (b.comparison.relative?.estimate ?? 0) * 1 - (a.comparison.relative?.estimate ?? 0) * 1)[0];
    reasons.push(`${best.variantName} improves ${input.primaryMetricName}: ${liftText(best.comparison)}.`);
    if (input.engine === 'bayesian') reasons.push(`Chance to beat control: ${pct(best.comparison.chanceToWin)}.`);
    else reasons.push(`p ${pText(best.comparison.pValue)}${input.sequential ? ' (always-valid sequential test)' : ''}.`);
    reasons.push(
      input.guardrails.length > 0
        ? `No guardrail metric regressed for ${best.variantName}.`
        : 'No guardrail metrics configured: consider adding some (errors, latency, order value).',
    );
    const others = safeWinners.filter((w) => w !== best);
    if (others.length) reasons.push(`Also significantly better: ${others.map((o) => o.variantName).join(', ')}.`);
    for (const w of winners.filter((x) => x.guardrailFailures.length > 0)) {
      reasons.push(`${w.variantName} also improved ${input.primaryMetricName} (${liftText(w.comparison)}) but is excluded: it regressed ${w.guardrailFailures.join(', ')}.`);
    }
    if (!reachedSample) reasons.push('Stopped early under sequential testing; the lift estimate may be slightly optimistic (winner\'s curse).');
    return { verdict: 'ship', headline: `Ship ${best.variantName}`, variantKey: best.variantKey, reasons, progress, readyToDecide: true };
  }

  if (winners.length > 0) {
    for (const w of winners) {
      reasons.push(`${w.variantName} improves ${input.primaryMetricName} (${liftText(w.comparison)}) but regresses guardrail(s): ${w.guardrailFailures.join(', ')}.`);
    }
    reasons.push('Do not ship as-is. Investigate the trade-off or iterate on the variant.');
    return { verdict: 'guardrail_failure', headline: 'Primary metric improved, but a guardrail regressed', variantKey: null, reasons, progress, readyToDecide: true };
  }

  if (allLosing) {
    for (const l of losers) reasons.push(`${l.variantName}: ${input.primaryMetricName} ${liftText(l.comparison)}.`);
    reasons.push('Every variant performs worse than control. Keep control and capture the learning.');
    return { verdict: 'keep_control', headline: 'Keep control: variants performed worse', variantKey: null, reasons, progress, readyToDecide: true };
  }

  for (const l of losers) reasons.push(`${l.variantName} is significantly worse: ${liftText(l.comparison)}.`);
  const mdeText = input.mde ? ` The test was powered for a ${pct(input.mde)} effect, so any true effect is likely smaller than that.` : '';
  reasons.push(`No variant shows a significant improvement on ${input.primaryMetricName}.${mdeText}`);
  reasons.push('Keep control unless the change has other benefits (cost, maintainability, strategy). An inconclusive result is still a result: record it.');
  return { verdict: 'no_difference', headline: 'No significant difference detected', variantKey: null, reasons, progress, readyToDecide: true };
}

/** "= 0.0123" or "< 0.0001", for use after "p". */
export function pText(p: number): string {
  const f = formatP(p);
  return f.startsWith('<') ? f : `= ${f}`;
}

export function formatP(p: number): string {
  if (!Number.isFinite(p)) return 'n/a';
  if (p < 0.0001) return '< 0.0001';
  return p.toFixed(4);
}
