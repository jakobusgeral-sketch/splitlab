/**
 * Analysis pipeline: SQL computes per-user metric values and per-variant
 * sufficient statistics; the stats engine turns those into estimates,
 * comparisons, health checks and a decision.
 */
import type { DB } from './db';
import {
  compareArms,
  computeEstimates,
  decide,
  outcomeFor,
  srmTest,
  type SufficientStats,
} from '../stats';
import type {
  BreakdownRow,
  Experiment,
  ExperimentResults,
  HealthCheck,
  Metric,
  MetricBaseline,
  MetricResult,
  MetricRole,
  MetricVariantResult,
  TimeseriesPoint,
} from '../shared/models';

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Users per arm the sequential test is tuned for when no plan exists. */
const DEFAULT_SEQUENTIAL_HORIZON = 10_000;
/** Far-future upper bound used when a metric has no attribution window. */
const NO_WINDOW = 1e15;

type Source = 'conversion' | 'count' | 'value';

/** SQL expression aggregating a user's events of one name within [lower, upper]. */
function eventAgg(source: Source, eventParam: string, userCol: string, lower: string, upper: string, upperOp: '<=' | '<'): string {
  const where = `e.user_id = ${userCol} AND e.name = ${eventParam} AND e.ts >= ${lower} AND e.ts ${upperOp} ${upper}`;
  if (source === 'conversion') return `EXISTS (SELECT 1 FROM events e WHERE ${where})`;
  if (source === 'count') return `(SELECT COUNT(*) FROM events e WHERE ${where})`;
  return `(SELECT COALESCE(SUM(e.value), 0) FROM events e WHERE ${where})`;
}

function numeratorSource(m: Metric): Source {
  return m.type === 'conversion' ? 'conversion' : m.valueSource;
}

const DIMENSION_RE = /^[A-Za-z0-9_-]{1,64}$/;

function humanDuration(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 1) return 'less than a minute';
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'}`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`;
  return `${Math.round(h / 24)} days`;
}

/**
 * Fill the temp table `mv` with one row per exposed user:
 * y = post-exposure metric value, x = pre-exposure value (CUPED), d = ratio denominator.
 * Returns the cap applied to y (if any).
 */
function buildMetricValues(db: DB, experiment: Experiment, metric: Metric, endTs: number, dimension?: string): number | null {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS mv (variant TEXT, dim TEXT, y REAL, x REAL, d REAL)');
  db.exec('DELETE FROM mv');

  const useCuped = metric.cuped && metric.type !== 'ratio';
  const post = { lower: 'ex.first_exposed_at', upper: 'MIN(@end, ex.first_exposed_at + @window)' };
  const yExpr = eventAgg(numeratorSource(metric), '@yEvent', 'ex.user_id', post.lower, post.upper, '<=');
  const xExpr = useCuped ? eventAgg(numeratorSource(metric), '@yEvent', 'ex.user_id', 'ex.first_exposed_at - @lookback', 'ex.first_exposed_at', '<') : 'NULL';
  const dExpr = metric.type === 'ratio' ? eventAgg(metric.denominatorSource, '@dEvent', 'ex.user_id', post.lower, post.upper, '<=') : 'NULL';
  if (dimension !== undefined && !DIMENSION_RE.test(dimension)) throw new Error('Invalid dimension name');
  const dimExpr = dimension ? `json_extract(ex.dims, @dimPath)` : 'NULL';

  db.prepare(
    `INSERT INTO mv (variant, dim, y, x, d)
     SELECT ex.variant, ${dimExpr}, ${yExpr}, ${xExpr}, ${dExpr}
     FROM exposures ex
     WHERE ex.experiment_id = @expId AND ex.conflicting = 0 AND ex.first_exposed_at <= @end`,
  ).run({
    expId: experiment.id,
    end: endTs,
    window: metric.windowHours ? metric.windowHours * HOUR : NO_WINDOW,
    yEvent: metric.eventName,
    ...(useCuped ? { lookback: metric.cupedLookbackDays * DAY } : {}),
    ...(metric.type === 'ratio' ? { dEvent: metric.denominatorEvent ?? '' } : {}),
    ...(dimension ? { dimPath: `$."${dimension}"` } : {}),
  });

  if (metric.type === 'conversion' || metric.capping.type === 'none') return null;
  let cap: number | null = null;
  if (metric.capping.type === 'absolute') {
    cap = metric.capping.value;
  } else {
    // Percentile of the non-zero per-user values (most users are often 0).
    const { c } = db.prepare('SELECT COUNT(*) AS c FROM mv WHERE y > 0').get() as { c: number };
    if (c > 0) {
      const k = Math.floor(Math.min(1, Math.max(0, metric.capping.value)) * (c - 1));
      cap = (db.prepare('SELECT y FROM mv WHERE y > 0 ORDER BY y LIMIT 1 OFFSET ?').get(k) as { y: number }).y;
    }
  }
  if (cap !== null) db.prepare('UPDATE mv SET y = MIN(y, @cap), x = CASE WHEN x IS NULL THEN NULL ELSE MIN(x, @cap) END').run({ cap });
  return cap;
}

interface AggRow {
  variant: string;
  dim: string | number | null;
  n: number;
  sy: number;
  syy: number;
  sx: number | null;
  sxx: number | null;
  sxy: number | null;
  sd: number | null;
  sdd: number | null;
  syd: number | null;
}

function aggregate(db: DB, byDim: boolean): AggRow[] {
  return db
    .prepare(
      `SELECT variant, ${byDim ? 'dim' : 'NULL'} AS dim, COUNT(*) AS n,
         COALESCE(SUM(y), 0) AS sy, COALESCE(SUM(y * y), 0) AS syy,
         SUM(x) AS sx, SUM(x * x) AS sxx, SUM(x * y) AS sxy,
         SUM(d) AS sd, SUM(d * d) AS sdd, SUM(y * d) AS syd
       FROM mv GROUP BY variant${byDim ? ', dim' : ''}`,
    )
    .all() as AggRow[];
}

function toSufficient(row: AggRow | undefined, metric: Metric): SufficientStats {
  if (!row) return { n: 0, sum: 0, sumSq: 0, ...(metric.cuped && metric.type !== 'ratio' ? { covSum: 0, covSumSq: 0, covCrossSum: 0 } : {}), ...(metric.type === 'ratio' ? { denSum: 0, denSumSq: 0, crossSum: 0 } : {}) };
  const s: SufficientStats = { n: row.n, sum: row.sy, sumSq: row.syy };
  if (metric.cuped && metric.type !== 'ratio') {
    s.covSum = row.sx ?? 0;
    s.covSumSq = row.sxx ?? 0;
    s.covCrossSum = row.sxy ?? 0;
  }
  if (metric.type === 'ratio') {
    s.denSum = row.sd ?? 0;
    s.denSumSq = row.sdd ?? 0;
    s.crossSum = row.syd ?? 0;
  }
  return s;
}

function sequentialOptions(experiment: Experiment) {
  return experiment.stats.engine === 'frequentist' && experiment.stats.sequential
    ? { plannedUsersPerArm: experiment.stats.plannedUsersPerVariant ?? DEFAULT_SEQUENTIAL_HORIZON }
    : null;
}

/** Estimates + comparisons for one metric from per-variant sufficient stats. */
function evaluateMetric(experiment: Experiment, metric: Metric, stats: SufficientStats[], applySequential = true): Pick<MetricResult, 'variants' | 'cuped'> {
  const { arms, cuped } = computeEstimates(metric.type, stats, { cuped: metric.cuped });
  const control = arms[0];
  const comparisons = experiment.variants.length - 1;
  const variants: MetricVariantResult[] = experiment.variants.map((v, i) => {
    const arm = arms[i];
    const comparison =
      i === 0
        ? null
        : compareArms(control, arm, {
            alpha: experiment.stats.alpha,
            comparisons,
            higherIsBetter: metric.higherIsBetter,
            sequential: applySequential ? sequentialOptions(experiment) : null,
          });
    return {
      key: v.key,
      name: v.name,
      users: arm.n,
      value: arm.rawMean,
      adjustedValue: arm.mean,
      stdError: Math.sqrt(arm.variance),
      comparison,
      outcome: comparison ? outcomeFor(comparison, experiment.stats.engine, experiment.stats.winProbability) : null,
    };
  });
  return { variants, cuped };
}

export function analyzeMetric(db: DB, experiment: Experiment, metric: Metric, role: MetricRole, endTs: number): MetricResult {
  const capValue = buildMetricValues(db, experiment, metric, endTs);
  const rows = aggregate(db, false);
  const stats = experiment.variants.map((v) => toSufficient(rows.find((r) => r.variant === v.key), metric));
  return {
    metricId: metric.id,
    key: metric.key,
    name: metric.name,
    type: metric.type,
    role,
    higherIsBetter: metric.higherIsBetter,
    capValue,
    ...evaluateMetric(experiment, metric, stats),
  };
}

export interface AnalyzeOptions {
  /** Analyse data up to this time (default: now, or the stop time). */
  asOf?: number;
  now?: number;
}

export function analyzeExperiment(db: DB, experiment: Experiment, metrics: Map<string, Metric>, opts: AnalyzeOptions = {}): ExperimentResults {
  const now = opts.now ?? Date.now();
  const endTs = opts.asOf ?? Math.min(experiment.stoppedAt ?? now, now);
  const startedAt = experiment.startedAt ?? endTs;
  const daysRunning = Math.max(0, (endTs - startedAt) / DAY);
  const s = experiment.stats;

  // Traffic.
  const trafficRows = db
    .prepare(
      `SELECT variant, SUM(conflicting = 0) AS users, SUM(conflicting) AS conflicting, MAX(last_exposed_at) AS last
       FROM exposures WHERE experiment_id = ? AND first_exposed_at <= ? GROUP BY variant`,
    )
    .all(experiment.id, endTs) as { variant: string; users: number; conflicting: number; last: number }[];
  const usersPerVariant = experiment.variants.map((v) => trafficRows.find((r) => r.variant === v.key)?.users ?? 0);
  const totalUsers = usersPerVariant.reduce((a, b) => a + b, 0);
  const conflictingUsers = trafficRows.reduce((a, r) => a + r.conflicting, 0);
  const lastExposure = trafficRows.reduce((a, r) => Math.max(a, r.last ?? 0), 0);
  const weights = experiment.variants.map((v) => v.weight);
  const wTotal = weights.reduce((a, b) => a + b, 0) || 1;
  const srm = srmTest(usersPerVariant, weights);
  const traffic = experiment.variants.map((v, i) => ({
    key: v.key,
    name: v.name,
    users: usersPerVariant[i],
    expectedShare: v.weight / wTotal,
    observedShare: totalUsers ? usersPerVariant[i] / totalUsers : 0,
  }));

  // Metrics (each metric analysed once, in its most important role).
  const roles: [string, MetricRole][] = [
    [experiment.primaryMetricId, 'primary'],
    ...experiment.guardrailMetricIds.map((id) => [id, 'guardrail'] as [string, MetricRole]),
    ...experiment.secondaryMetricIds.map((id) => [id, 'secondary'] as [string, MetricRole]),
  ];
  const seen = new Set<string>();
  const metricResults: MetricResult[] = [];
  for (const [id, role] of roles) {
    const metric = metrics.get(id);
    if (!metric || seen.has(id)) continue;
    seen.add(id);
    metricResults.push(analyzeMetric(db, experiment, metric, role, endTs));
  }
  // Present in a stable order: primary, secondary, guardrails.
  const order: Record<MetricRole, number> = { primary: 0, secondary: 1, guardrail: 2 };
  metricResults.sort((a, b) => order[a.role] - order[b.role]);

  const primary = metricResults.find((m) => m.role === 'primary');
  const decision = decide({
    engine: s.engine,
    winProbability: s.winProbability,
    sequential: s.sequential,
    daysRunning,
    minDays: s.minDays,
    usersPerVariant,
    plannedUsersPerVariant: s.plannedUsersPerVariant,
    srm,
    primaryMetricName: primary?.name ?? 'primary metric',
    primary: (primary?.variants ?? [])
      .filter((v) => v.comparison)
      .map((v) => ({ variantKey: v.key, variantName: v.name, comparison: v.comparison! })),
    guardrails: metricResults
      .filter((m) => m.role === 'guardrail')
      .flatMap((m) => m.variants.filter((v) => v.comparison).map((v) => ({ metricName: m.name, variantKey: v.key, comparison: v.comparison! }))),
    mde: s.mde,
  });

  const health: HealthCheck[] = [];
  if (srm) {
    health.push({
      id: 'srm',
      label: 'Sample ratio',
      status: srm.mismatch ? 'fail' : 'ok',
      detail: srm.mismatch
        ? `Observed split deviates from the configured weights (p = ${srm.pValue.toExponential(2)}). Results are not trustworthy.`
        : `Traffic split matches the configured weights (p = ${srm.pValue.toFixed(3)}).`,
    });
  }
  if (s.plannedUsersPerVariant) {
    const minUsers = Math.min(...usersPerVariant);
    const pct = Math.min(100, (100 * minUsers) / s.plannedUsersPerVariant);
    health.push({
      id: 'sample',
      label: 'Sample size',
      status: pct >= 100 ? 'ok' : 'info',
      detail: `${minUsers.toLocaleString('en-US')} of ${s.plannedUsersPerVariant.toLocaleString('en-US')} planned users in the smallest variant (${pct.toFixed(0)}%).`,
    });
  } else {
    health.push({ id: 'sample', label: 'Sample size', status: 'warn', detail: 'No planned sample size. Run a power analysis so you know when to stop.' });
  }
  health.push({
    id: 'duration',
    label: 'Duration',
    status: daysRunning >= s.minDays ? 'ok' : 'info',
    detail: `${daysRunning.toFixed(1)} days of a minimum ${s.minDays} (full weekly cycles avoid day-of-week bias).`,
  });
  const badExposures = conflictingUsers + experiment.rejectedExposures;
  const badShare = totalUsers > 0 ? badExposures / (totalUsers + badExposures) : 0;
  health.push({
    id: 'exposures',
    label: 'Exposure quality',
    status: badShare > 0.005 ? 'warn' : 'ok',
    detail:
      badExposures === 0
        ? 'All exposures matched the expected assignment.'
        : `${experiment.rejectedExposures.toLocaleString('en-US')} rejected exposure(s) (variant did not match the deterministic assignment) and ${conflictingUsers.toLocaleString('en-US')} user(s) seen in more than one variant (excluded).`,
  });
  if (experiment.status === 'running') {
    const stale = totalUsers > 0 && now - lastExposure > DAY;
    health.push({
      id: 'freshness',
      label: 'Data freshness',
      status: totalUsers === 0 ? 'warn' : stale ? 'warn' : 'ok',
      detail: totalUsers === 0 ? 'No exposures received yet.' : stale ? 'No new exposures in the last 24 hours. Is the SDK still running?' : `Last exposure ${humanDuration(now - lastExposure)} ago.`,
    });
  }
  health.push(
    s.engine === 'bayesian'
      ? { id: 'method', label: 'Method', status: 'info', detail: `Bayesian: a variant wins when its chance to beat control reaches ${(s.winProbability * 100).toFixed(0)}% after the planned sample.` }
      : s.sequential
        ? { id: 'method', label: 'Method', status: 'ok', detail: 'Sequential testing: p-values and intervals stay valid no matter how often you look.' }
        : { id: 'method', label: 'Method', status: 'info', detail: 'Fixed-horizon test: only act once the planned sample is reached (no peeking).' },
  );
  for (const m of metricResults) {
    if (m.cuped?.applied && m.cuped.varianceReduction > 0.01) {
      health.push({ id: `cuped-${m.key}`, label: 'Variance reduction', status: 'info', detail: `CUPED reduced the variance of "${m.name}" by ${(m.cuped.varianceReduction * 100).toFixed(0)}%.` });
    }
  }

  const comparisons = Math.max(1, experiment.variants.length - 1);
  return {
    experimentId: experiment.id,
    computedAt: now,
    asOf: endTs,
    daysRunning,
    totalUsers,
    conflictingUsers,
    rejectedExposures: experiment.rejectedExposures,
    traffic,
    srm,
    metrics: metricResults,
    decision,
    health,
    settings: {
      engine: s.engine,
      alpha: s.alpha,
      sequential: s.sequential,
      comparisons,
      confidenceLevel: 1 - s.alpha / comparisons,
      plannedUsersPerVariant: s.plannedUsersPerVariant,
    },
  };
}

/** Segment breakdown for one metric. Exploratory: uses fixed-horizon tests and is not used for decisions. */
export function breakdown(db: DB, experiment: Experiment, metric: Metric, dimension: string, endTs: number, maxSegments = 20): BreakdownRow[] {
  buildMetricValues(db, experiment, metric, endTs, dimension);
  const rows = aggregate(db, true);
  const segments = new Map<string, AggRow[]>();
  for (const r of rows) {
    const seg = r.dim === null || r.dim === undefined ? '(not set)' : String(r.dim);
    if (!segments.has(seg)) segments.set(seg, []);
    segments.get(seg)!.push(r);
  }
  return [...segments.entries()]
    .map(([segment, segRows]) => ({ segment, users: segRows.reduce((a, r) => a + r.n, 0), segRows }))
    .sort((a, b) => b.users - a.users)
    .slice(0, maxSegments)
    .map(({ segment, segRows }) => ({
      segment,
      variants: evaluateMetric(experiment, metric, experiment.variants.map((v) => toSufficient(segRows.find((r) => r.variant === v.key), metric)), false).variants,
    }));
}

/** Dimension names present on exposures (sampled). */
export function listDimensions(db: DB, experimentId: string): string[] {
  const rows = db.prepare('SELECT dims FROM exposures WHERE experiment_id = ? AND dims IS NOT NULL LIMIT 2000').all(experimentId) as { dims: string }[];
  const keys = new Set<string>();
  for (const r of rows) {
    try {
      for (const k of Object.keys(JSON.parse(r.dims))) if (DIMENSION_RE.test(k)) keys.add(k);
    } catch {
      /* ignore malformed */
    }
  }
  return [...keys].sort();
}

/** Primary-metric trajectory across stored snapshots. */
export function timeseries(snapshots: ExperimentResults[], metricId: string): TimeseriesPoint[] {
  return snapshots
    .map((snap) => {
      const m = snap.metrics.find((x) => x.metricId === metricId);
      if (!m) return null;
      return {
        asOf: snap.asOf,
        users: snap.totalUsers,
        variants: m.variants.map((v) => ({
          key: v.key,
          value: v.value,
          lift: v.comparison?.relative?.estimate ?? null,
          lower: v.comparison?.relative?.lower ?? null,
          upper: v.comparison?.relative?.upper ?? null,
          pValue: v.comparison?.pValue ?? null,
          chanceToWin: v.comparison?.chanceToWin ?? null,
        })),
      };
    })
    .filter((p): p is TimeseriesPoint => p !== null);
}

/**
 * Historical baseline of a metric, to pre-fill the power analysis.
 * Population: users who fired `populationEvent` in the window (e.g. "page_view"),
 * or, by default, users with any tracked event or experiment exposure.
 */
export function metricBaseline(db: DB, metric: Metric, days: number, opts: { populationEvent?: string | null; now?: number } = {}): MetricBaseline {
  const now = opts.now ?? Date.now();
  const population = opts.populationEvent
    ? 'SELECT DISTINCT user_id FROM events WHERE name = @pop AND ts >= @from AND ts <= @to'
    : 'SELECT user_id FROM events WHERE ts >= @from AND ts <= @to UNION SELECT user_id FROM exposures WHERE first_exposed_at >= @from AND first_exposed_at <= @to';
  const from = now - days * DAY;
  const lower = '@from';
  const upper = '@to';
  const yExpr = eventAgg(numeratorSource(metric), '@yEvent', 'u.user_id', lower, upper, '<=');
  const dExpr = metric.type === 'ratio' ? eventAgg(metric.denominatorSource, '@dEvent', 'u.user_id', lower, upper, '<=') : '0';
  const row = db
    .prepare(
      `WITH u AS (${population})
       SELECT COUNT(*) AS n, COALESCE(SUM(y), 0) AS sy, COALESCE(SUM(y * y), 0) AS syy, COALESCE(SUM(y > 0), 0) AS withEvent,
              COALESCE(SUM(d), 0) AS sd, COALESCE(SUM(d * d), 0) AS sdd, COALESCE(SUM(y * d), 0) AS syd
       FROM (SELECT ${yExpr} AS y, ${dExpr} AS d FROM u)`,
    )
    .get({ from, to: now, yEvent: metric.eventName, ...(opts.populationEvent ? { pop: opts.populationEvent } : {}), ...(metric.type === 'ratio' ? { dEvent: metric.denominatorEvent ?? '' } : {}) }) as {
    n: number;
    sy: number;
    syy: number;
    withEvent: number;
    sd: number;
    sdd: number;
    syd: number;
  };
  const stats: SufficientStats = { n: row.n, sum: row.sy, sumSq: row.syy, denSum: row.sd, denSumSq: row.sdd, crossSum: row.syd };
  const arm = computeEstimates(metric.type, [stats]).arms[0];
  return {
    days,
    activeUsers: row.n,
    usersPerDay: row.n / days,
    value: arm.rawMean,
    stdDev: row.n > 1 ? Math.sqrt(arm.unitVariance) : null,
    usersWithEvent: row.withEvent,
  };
}
