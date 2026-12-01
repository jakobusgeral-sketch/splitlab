import { z } from 'zod';
import { TARGETING_OPERATORS } from '../shared/types';

const key = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Use lowercase letters, digits, "-" or "_" (e.g. "checkout-button")');

const eventName = z.string().trim().min(1).max(128);

export const metricSchema = z
  .object({
    key,
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).default(''),
    type: z.enum(['conversion', 'mean', 'ratio']),
    eventName,
    valueSource: z.enum(['count', 'value']).default('count'),
    denominatorEvent: eventName.nullable().default(null),
    denominatorSource: z.enum(['count', 'value']).default('count'),
    higherIsBetter: z.boolean().default(true),
    windowHours: z.number().positive().max(24 * 365).nullable().default(null),
    capping: z
      .object({ type: z.enum(['none', 'absolute', 'percentile']), value: z.number().default(0) })
      .default({ type: 'none', value: 0 }),
    cuped: z.boolean().default(false),
    cupedLookbackDays: z.number().int().min(1).max(90).default(14),
  })
  .superRefine((m, ctx) => {
    if (m.type === 'ratio' && !m.denominatorEvent) ctx.addIssue({ code: 'custom', path: ['denominatorEvent'], message: 'Ratio metrics need a denominator event' });
    if (m.capping.type === 'percentile' && !(m.capping.value >= 0.5 && m.capping.value < 1))
      ctx.addIssue({ code: 'custom', path: ['capping', 'value'], message: 'Percentile cap must be between 0.5 and 1 (e.g. 0.99)' });
    if (m.capping.type === 'absolute' && !(m.capping.value > 0)) ctx.addIssue({ code: 'custom', path: ['capping', 'value'], message: 'Absolute cap must be positive' });
  });

const variantSchema = z.object({
  key,
  name: z.string().trim().min(1).max(80),
  description: z.string().max(1000).default(''),
  weight: z.number().positive().max(1000),
});

const conditionSchema = z.object({
  attribute: z.string().trim().min(1).max(64),
  operator: z.enum(TARGETING_OPERATORS),
  value: z.union([z.string().max(500), z.number(), z.boolean(), z.array(z.union([z.string().max(200), z.number()])).max(500)]).optional(),
});

export const statsSchema = z.object({
  engine: z.enum(['frequentist', 'bayesian']).default('frequentist'),
  alpha: z.number().gt(0).lt(0.5).default(0.05),
  power: z.number().gt(0.5).lt(1).default(0.8),
  mde: z.number().positive().max(10).nullable().default(null),
  sequential: z.boolean().default(true),
  winProbability: z.number().gt(0.5).lt(1).default(0.95),
  minDays: z.number().min(0).max(365).default(7),
  plannedUsersPerVariant: z.number().int().positive().nullable().default(null),
});

export const planningSchema = z.object({
  baseline: z.number().nullable().default(null),
  baselineStdDev: z.number().nonnegative().nullable().default(null),
  dailyUsers: z.number().nonnegative().nullable().default(null),
});

export const experimentSchema = z
  .object({
    key,
    name: z.string().trim().min(1).max(120),
    hypothesis: z.string().max(4000).default(''),
    description: z.string().max(4000).default(''),
    owner: z.string().max(120).default(''),
    variants: z.array(variantSchema).min(2).max(10),
    coverage: z.number().gt(0).max(1).default(1),
    targeting: z.array(conditionSchema).max(20).default([]),
    layerKey: key.nullable().default(null),
    primaryMetricId: z.string().min(1),
    secondaryMetricIds: z.array(z.string()).max(30).default([]),
    guardrailMetricIds: z.array(z.string()).max(30).default([]),
    stats: statsSchema.default(statsSchema.parse({})),
    planning: planningSchema.default(planningSchema.parse({})),
  })
  .superRefine((e, ctx) => {
    const keys = new Set(e.variants.map((v) => v.key));
    if (keys.size !== e.variants.length) ctx.addIssue({ code: 'custom', path: ['variants'], message: 'Variant keys must be unique' });
  });

export const stopSchema = z.object({
  outcome: z.enum(['shipped', 'kept_control', 'inconclusive', 'invalid']),
  variantKey: z.string().nullable().default(null),
  rationale: z.string().max(4000).default(''),
  /** Serve this variant to everyone until the code is cleaned up (null = control). */
  rollout: z.boolean().default(true),
});

const dimValue = z.union([z.string().max(100), z.number(), z.boolean()]);

const exposureEvent = z.object({
  type: z.literal('exposure'),
  userId: z.string().min(1).max(256),
  experiment: z.string().min(1).max(64),
  variant: z.string().min(1).max(64),
  ts: z.number().finite().optional(),
  dims: z.record(z.string().max(64), dimValue).optional(),
});

const trackEvent = z.object({
  type: z.literal('track'),
  userId: z.string().min(1).max(256),
  name: eventName,
  value: z.number().finite().optional(),
  ts: z.number().finite().optional(),
  properties: z.record(z.string().max(64), z.unknown()).optional(),
});

export const eventBatchSchema = z.object({
  clientKey: z.string().max(128).optional(),
  sentAt: z.number().finite().optional(),
  events: z.array(z.discriminatedUnion('type', [exposureEvent, trackEvent])).min(1).max(500),
});

export const assignRequestSchema = z.object({
  clientKey: z.string().max(128).optional(),
  userId: z.string().min(1).max(256),
  attributes: z.record(z.string().max(64), z.union([z.string(), z.number(), z.boolean(), z.null()])).default({}),
  experiments: z.array(z.string()).max(200).optional(),
  /** Also record exposures for enrolled users (server-side integrations). */
  logExposures: z.boolean().default(false),
  dims: z.record(z.string().max(64), dimValue).optional(),
});

export function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
}
