/** Types shared by the SDK, the server and the dashboard. */

export type AttributeValue = string | number | boolean | null | undefined;
export type Attributes = Record<string, AttributeValue>;

export const TARGETING_OPERATORS = ['eq', 'neq', 'in', 'nin', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists', 'not_exists'] as const;
export type TargetingOperator = (typeof TARGETING_OPERATORS)[number];

export interface TargetingCondition {
  attribute: string;
  operator: TargetingOperator;
  /** Scalar for most operators, list for in/nin, ignored for exists/not_exists. */
  value?: string | number | boolean | Array<string | number>;
}

export interface SdkVariant {
  key: string;
  weight: number;
}

/** What the SDK needs to assign users. Deliberately excludes hypotheses, metrics, etc. */
export interface SdkExperiment {
  key: string;
  seed: string;
  status: 'running' | 'stopped';
  variants: SdkVariant[];
  /** Share of eligible users enrolled (0..1). Ignored when the experiment is in a layer. */
  coverage: number;
  /** All conditions must match (AND). */
  targeting: TargetingCondition[];
  /** Mutual-exclusion layer: users whose layer bucket falls in [start, end) are enrolled. */
  layer: { key: string; start: number; end: number } | null;
  /** For stopped experiments: variant served to everyone (null = control). Not logged. */
  rolloutVariant: string | null;
}

export interface SdkConfig {
  /** Content hash; changes whenever any experiment changes. */
  version: string;
  generatedAt: number;
  experiments: SdkExperiment[];
}

export type AssignmentReason =
  | 'assigned'
  | 'not_found'
  | 'forced'
  | 'not_targeted'
  | 'rollout'
  | 'no_user_id'
  | 'not_in_layer'
  | 'not_in_coverage';

export interface Assignment {
  experimentKey: string;
  /** Variant the application should render. */
  variant: string;
  /** True when the user is part of the experiment population (an exposure should be logged). */
  inExperiment: boolean;
  reason: AssignmentReason;
}

/** Events sent by SDKs to POST /api/sdk/events. */
export interface ExposureEvent {
  type: 'exposure';
  userId: string;
  experiment: string;
  variant: string;
  ts?: number;
  /** Low-cardinality attributes for segment breakdowns (device, browser, country...). */
  dims?: Record<string, string | number | boolean>;
}

export interface TrackEvent {
  type: 'track';
  userId: string;
  name: string;
  value?: number;
  ts?: number;
  properties?: Record<string, unknown>;
}

export type SdkEvent = ExposureEvent | TrackEvent;

export interface EventBatch {
  clientKey?: string;
  /** Client clock when the batch was sent; used to correct clock skew. */
  sentAt?: number;
  events: SdkEvent[];
}
