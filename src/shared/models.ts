/** Domain models exchanged between the server API and the dashboard. */
import type { Comparison, Decision, Outcome, SrmResult, StatsEngine } from '../stats';
import type { TargetingCondition } from './types';

export type MetricType = 'conversion' | 'mean' | 'ratio';
export type ValueSource = 'count' | 'value';
export type CappingType = 'none' | 'absolute' | 'percentile';

export interface Metric {
  id: string;
  key: string;
  name: string;
  description: string;
  type: MetricType;
  /** Event counted (conversion), aggregated (mean) or used as numerator (ratio). */
  eventName: string;
  /** mean/ratio numerator: count events or sum their `value`. */
  valueSource: ValueSource;
  /** ratio only. */
  denominatorEvent: string | null;
  denominatorSource: ValueSource;
  higherIsBetter: boolean;
  /** Only count events within this many hours of a user's first exposure (null = until analysis end). */
  windowHours: number | null;
  /** Winsorization of per-user values to tame outliers (mean/ratio metrics). */
  capping: { type: CappingType; value: number };
  /** CUPED variance reduction using the same metric in the pre-exposure period. */
  cuped: boolean;
  cupedLookbackDays: number;
  createdAt: number;
  updatedAt: number;
}

export type ExperimentStatus = 'draft' | 'running' | 'stopped' | 'archived';

export interface Variant {
  key: string;
  name: string;
  description: string;
  weight: number;
}

export interface StatsSettings {
  engine: StatsEngine;
  /** Two-sided significance level. */
  alpha: number;
  /** Desired power used for planning. */
  power: number;
  /** Planned minimum detectable effect (relative, e.g. 0.05 = 5%). */
  mde: number | null;
  /** Always-valid sequential testing (safe to monitor continuously). */
  sequential: boolean;
  /** Bayesian engine: chance-to-win required to call a winner. */
  winProbability: number;
  /** Minimum run time in days (at least one full week is recommended). */
  minDays: number;
  /** Planned users per variant from the power analysis. */
  plannedUsersPerVariant: number | null;
}

export interface PlanningInputs {
  /** Baseline value of the primary metric used for the power analysis. */
  baseline: number | null;
  baselineStdDev: number | null;
  /** Expected new eligible users per day. */
  dailyUsers: number | null;
}

export type DecisionOutcome = 'shipped' | 'kept_control' | 'inconclusive' | 'invalid';

export interface ExperimentDecision {
  outcome: DecisionOutcome;
  variantKey: string | null;
  rationale: string;
  decidedAt: number;
}

export interface Experiment {
  id: string;
  key: string;
  name: string;
  hypothesis: string;
  description: string;
  owner: string;
  status: ExperimentStatus;
  variants: Variant[];
  coverage: number;
  targeting: TargetingCondition[];
  layerKey: string | null;
  /** Allocated slice of the layer while running. */
  layerRange: [number, number] | null;
  seed: string;
  primaryMetricId: string;
  secondaryMetricIds: string[];
  guardrailMetricIds: string[];
  stats: StatsSettings;
  planning: PlanningInputs;
  startedAt: number | null;
  stoppedAt: number | null;
  decision: ExperimentDecision | null;
  rolloutVariant: string | null;
  rejectedExposures: number;
  createdAt: number;
  updatedAt: number;
}

export type MetricRole = 'primary' | 'secondary' | 'guardrail';

export interface MetricVariantResult {
  key: string;
  name: string;
  users: number;
  /** Unadjusted metric value (rate, mean per user, or ratio). */
  value: number;
  /** Value used for inference (CUPED-adjusted when enabled). */
  adjustedValue: number;
  stdError: number;
  /** Null for the control variant. */
  comparison: Comparison | null;
  /** Engine-aware outcome (frequentist or Bayesian thresholds). */
  outcome: Outcome | null;
}

export interface MetricResult {
  metricId: string;
  key: string;
  name: string;
  type: MetricType;
  role: MetricRole;
  higherIsBetter: boolean;
  variants: MetricVariantResult[];
  cuped: { applied: boolean; theta: number; varianceReduction: number } | null;
  /** Cap applied to per-user values, if any. */
  capValue: number | null;
}

export type HealthStatus = 'ok' | 'warn' | 'fail' | 'info';

export interface HealthCheck {
  id: string;
  label: string;
  status: HealthStatus;
  detail: string;
}

export interface VariantTraffic {
  key: string;
  name: string;
  users: number;
  expectedShare: number;
  observedShare: number;
}

export interface ExperimentResults {
  experimentId: string;
  computedAt: number;
  asOf: number;
  daysRunning: number;
  totalUsers: number;
  conflictingUsers: number;
  rejectedExposures: number;
  traffic: VariantTraffic[];
  srm: SrmResult | null;
  metrics: MetricResult[];
  decision: Decision;
  health: HealthCheck[];
  settings: {
    engine: StatsEngine;
    alpha: number;
    sequential: boolean;
    comparisons: number;
    confidenceLevel: number;
    plannedUsersPerVariant: number | null;
  };
}

export interface TimeseriesPoint {
  asOf: number;
  users: number;
  variants: { key: string; value: number; lift: number | null; lower: number | null; upper: number | null; pValue: number | null; chanceToWin: number | null }[];
}

export interface BreakdownRow {
  segment: string;
  variants: MetricVariantResult[];
}

export interface AuditEntry {
  id: number;
  experimentId: string;
  action: string;
  details: Record<string, unknown>;
  at: number;
}

export interface ExperimentSummary extends Experiment {
  latest: {
    computedAt: number;
    totalUsers: number;
    verdict: Decision['verdict'];
    headline: string;
    progress: number;
    primaryLift: { variant: string; lift: number | null; outcome: Outcome | null }[];
  } | null;
}

export interface MetricBaseline {
  days: number;
  activeUsers: number;
  usersPerDay: number;
  /** Conversion rate, mean per user, or ratio over the window. */
  value: number;
  stdDev: number | null;
  /** Users with at least one numerator event. */
  usersWithEvent: number;
}
