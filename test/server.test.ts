import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppContext } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { openDatabase } from '../src/server/db';
import { assign } from '../src/shared/assign';
import type { Experiment, ExperimentResults, Metric } from '../src/shared/models';
import type { SdkConfig, SdkEvent } from '../src/shared/types';
import { allocateLayerRange } from '../src/server/lifecycle';
import { rng } from './helpers';

const ADMIN = 'test-admin-token';
const CLIENT = 'sdk_test_key';
let app: FastifyInstance;
let ctx: AppContext;

const auth = { authorization: `Bearer ${ADMIN}` };

async function api<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown, headers: Record<string, string> = auth) {
  const res = await app.inject({ method, url, payload: body as never, headers });
  return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : null) as T };
}

async function sendEvents(events: SdkEvent[]) {
  for (let i = 0; i < events.length; i += 500) {
    const r = await api('POST', '/api/sdk/events', { clientKey: CLIENT, sentAt: Date.now(), events: events.slice(i, i + 500) }, {});
    expect(r.status).toBe(200);
  }
}

beforeAll(async () => {
  const config = loadConfig({ adminToken: ADMIN, sdkClientKey: CLIENT, logLevel: 'silent', analysisIntervalMinutes: 0, webDir: '/nonexistent', sdkDir: '/nonexistent' });
  ({ app, ctx } = await buildApp(config, openDatabase(':memory:')));
});
afterAll(async () => {
  await app.close();
});

describe('auth', () => {
  it('protects the admin API but not the SDK API', async () => {
    expect((await api('GET', '/api/metrics', undefined, {})).status).toBe(401);
    expect((await api('GET', '/api/metrics', undefined, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await api('GET', '/api/metrics')).status).toBe(200);
    expect((await api('GET', `/api/sdk/config?clientKey=${CLIENT}`, undefined, {})).status).toBe(200);
    expect((await api('GET', '/api/sdk/config?clientKey=nope', undefined, {})).status).toBe(401);
  });
});

describe('full experiment lifecycle', () => {
  const metrics: Record<string, Metric> = {};
  let exp: Experiment;
  const N = 3000;
  const random = rng(7);

  it('creates metrics with validation', async () => {
    const bad = await api('POST', '/api/metrics', { key: 'Bad Key', name: 'x', type: 'conversion', eventName: 'e' });
    expect(bad.status).toBe(400);
    const defs = [
      { key: 'purchase', name: 'Purchase conversion', type: 'conversion', eventName: 'purchase' },
      { key: 'revenue', name: 'Revenue per user', type: 'mean', eventName: 'purchase', valueSource: 'value', capping: { type: 'percentile', value: 0.99 }, cuped: true },
      { key: 'aov', name: 'Average order value', type: 'ratio', eventName: 'purchase', valueSource: 'value', denominatorEvent: 'purchase', denominatorSource: 'count' },
      { key: 'errors', name: 'Checkout errors', type: 'conversion', eventName: 'checkout_error', higherIsBetter: false },
    ];
    for (const d of defs) {
      const r = await api<Metric>('POST', '/api/metrics', d);
      expect(r.status).toBe(201);
      metrics[d.key] = r.body;
    }
    const ratioWithoutDen = await api('POST', '/api/metrics', { key: 'r2', name: 'r', type: 'ratio', eventName: 'a' });
    expect(ratioWithoutDen.status).toBe(400);
  });

  it('creates and starts an experiment', async () => {
    const r = await api<Experiment>('POST', '/api/experiments', {
      key: 'checkout-button',
      name: 'Checkout button copy',
      hypothesis: 'A clearer CTA increases purchases.',
      variants: [
        { key: 'control', name: 'Control', weight: 1 },
        { key: 'treatment', name: 'Clear CTA', weight: 1 },
      ],
      primaryMetricId: 'purchase', // keys are accepted and normalised to ids
      secondaryMetricIds: ['revenue', 'aov'],
      guardrailMetricIds: ['errors'],
      stats: { engine: 'frequentist', alpha: 0.05, power: 0.8, mde: 0.3, sequential: false, winProbability: 0.95, minDays: 0, plannedUsersPerVariant: 2500 },
    });
    expect(r.status).toBe(201);
    exp = r.body;
    expect(exp.primaryMetricId).toBe(metrics.purchase.id);
    expect(exp.status).toBe('draft');
    expect((await api('GET', `/api/experiments/${exp.id}/results`)).status).toBe(409);
    const started = await api<Experiment>('POST', `/api/experiments/${exp.id}/start`);
    expect(started.status).toBe(200);
    expect(started.body.status).toBe('running');
    exp = started.body;
  });

  it('locks the pre-registered design while running', async () => {
    const body = { ...exp, variants: [exp.variants[0], { ...exp.variants[1], weight: 3 }] };
    const r = await api<{ error: string }>('PUT', `/api/experiments/${exp.id}`, body);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/variants/);
    const renamed = await api<Experiment>('PUT', `/api/experiments/${exp.id}`, { ...exp, name: 'Renamed' });
    expect(renamed.status).toBe(200);
  });

  it('ingests exposures and events, verifying assignments', async () => {
    const cfg = (await api<SdkConfig>('GET', `/api/sdk/config?clientKey=${CLIENT}`, undefined, {})).body;
    const sdkExp = cfg.experiments.find((e) => e.key === 'checkout-button');
    expect(sdkExp).toBeDefined();

    const events: SdkEvent[] = [];
    const now = Date.now();
    // A purchase that happened before exposure must not be attributed.
    events.push({ type: 'track', userId: 'early-buyer', name: 'purchase', value: 50, ts: now - 60_000 });
    for (let i = 0; i < N * 2; i++) {
      const userId = `u${i}`;
      const a = assign(sdkExp, 'checkout-button', userId, {});
      expect(a.inExperiment).toBe(true);
      const device = i % 3 === 0 ? 'mobile' : 'desktop';
      events.push({ type: 'exposure', userId, experiment: 'checkout-button', variant: a.variant, ts: now, dims: { device } });
      const p = a.variant === 'treatment' ? 0.14 : 0.1;
      if (random() < p) {
        const orders = random() < 0.2 ? 2 : 1;
        for (let k = 0; k < orders; k++) events.push({ type: 'track', userId, name: 'purchase', value: 20 + random() * 80, ts: now + 1 });
      }
      // Errors only in control, so the guardrail cannot regress by chance and make this test flaky.
      if (a.variant === 'control' && random() < 0.02) events.push({ type: 'track', userId, name: 'checkout_error', ts: now + 1 });
    }
    events.push({ type: 'exposure', userId: 'early-buyer', experiment: 'checkout-button', variant: assign(sdkExp, 'checkout-button', 'early-buyer', {}).variant, ts: now });
    await sendEvents(events);

    // Tampered exposure: wrong variant for this user.
    const real = assign(sdkExp, 'checkout-button', 'u1', {}).variant;
    const r = await api<{ rejected: number; reasons: Record<string, number> }>('POST', '/api/sdk/events', {
      clientKey: CLIENT,
      events: [{ type: 'exposure', userId: 'u1', experiment: 'checkout-button', variant: real === 'control' ? 'treatment' : 'control' }],
    }, {});
    expect(r.body.rejected).toBe(1);
    expect(r.body.reasons.variant_mismatch).toBe(1);
    // Duplicate exposures are deduplicated.
    await sendEvents([{ type: 'exposure', userId: 'u2', experiment: 'checkout-button', variant: assign(sdkExp, 'checkout-button', 'u2', {}).variant }]);
  });

  let results: ExperimentResults;
  it('analyses results correctly and recommends shipping the winner', async () => {
    const r = await api<ExperimentResults>('GET', `/api/experiments/${exp.id}/results?refresh=1`);
    expect(r.status).toBe(200);
    results = r.body;
    expect(results.totalUsers).toBe(N * 2 + 1);
    expect(results.rejectedExposures).toBe(1);
    expect(results.srm?.mismatch).toBe(false);

    const purchase = results.metrics.find((m) => m.key === 'purchase')!;
    expect(purchase.role).toBe('primary');
    const control = purchase.variants[0];
    const treatment = purchase.variants[1];
    expect(control.value).toBeGreaterThan(0.08);
    expect(control.value).toBeLessThan(0.12);
    expect(treatment.comparison!.relative!.estimate).toBeGreaterThan(0.15);
    expect(treatment.outcome).toBe('winning');
    expect(results.decision.verdict).toBe('ship');
    expect(results.decision.variantKey).toBe('treatment');

    const revenue = results.metrics.find((m) => m.key === 'revenue')!;
    expect(revenue.capValue).toBeGreaterThan(0);
    expect(revenue.cuped).not.toBeNull();
    const aov = results.metrics.find((m) => m.key === 'aov')!;
    expect(aov.variants[0].value).toBeGreaterThan(40);
    expect(aov.variants[0].value).toBeLessThan(80);
    const errors = results.metrics.find((m) => m.key === 'errors')!;
    expect(errors.role).toBe('guardrail');
  });

  it('does not attribute conversions that happened before exposure', async () => {
    // Compare with a direct count: all purchases by exposed users minus the early buyer's.
    const purchase = results.metrics.find((m) => m.key === 'purchase')!;
    const conversions = purchase.variants.reduce((a, v) => a + Math.round(v.value * v.users), 0);
    const row = ctx.db
      .prepare("SELECT COUNT(DISTINCT user_id) AS c FROM events WHERE name = 'purchase' AND user_id != 'early-buyer'")
      .get() as { c: number };
    expect(conversions).toBe(row.c);
  });

  it('serves segment breakdowns, dimensions, timeseries and audit trail', async () => {
    const dims = await api<string[]>('GET', `/api/experiments/${exp.id}/dimensions`);
    expect(dims.body).toContain('device');
    const bd = await api<{ segment: string }[]>('GET', `/api/experiments/${exp.id}/breakdown?dimension=device`);
    expect(bd.body.map((b) => b.segment).sort()).toEqual(['(not set)', 'desktop', 'mobile']);
    expect((await api('GET', `/api/experiments/${exp.id}/breakdown?dimension=${encodeURIComponent("x') OR 1=1 --")}`)).status).toBe(400);
    const ts = await api<unknown[]>('GET', `/api/experiments/${exp.id}/timeseries`);
    expect(ts.body.length).toBeGreaterThanOrEqual(1);
    const auditLog = await api<{ action: string }[]>('GET', `/api/experiments/${exp.id}/audit`);
    expect(auditLog.body.map((a) => a.action)).toEqual(expect.arrayContaining(['created', 'started', 'updated']));
  });

  it('pre-fills planning inputs from historical data', async () => {
    const b = await api<{ activeUsers: number; value: number }>('GET', `/api/metrics/${metrics.purchase.id}/baseline?days=7`);
    expect(b.body.activeUsers).toBeGreaterThan(N);
    expect(b.body.value).toBeGreaterThan(0.08);
  });

  it('stops with a decision and rolls the winner out through the SDK config', async () => {
    const bad = await api('POST', `/api/experiments/${exp.id}/stop`, { outcome: 'shipped' });
    expect(bad.status).toBe(400);
    const r = await api<Experiment>('POST', `/api/experiments/${exp.id}/stop`, { outcome: 'shipped', variantKey: 'treatment', rationale: 'Clear win', rollout: true });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('stopped');
    const assigned = await api<{ assignments: { variant: string; reason: string }[] }>(
      'POST',
      '/api/sdk/assign',
      { clientKey: CLIENT, userId: 'someone-new', experiments: ['checkout-button'] },
      {},
    );
    expect(assigned.body.assignments[0]).toMatchObject({ variant: 'treatment', reason: 'rollout' });
    // Exposures for stopped experiments are ignored.
    const late = await api<{ rejected: number }>('POST', '/api/sdk/events', { clientKey: CLIENT, events: [{ type: 'exposure', userId: 'x', experiment: 'checkout-button', variant: 'control' }] }, {});
    expect(late.body.rejected).toBe(1);
    expect((await api('DELETE', `/api/experiments/${exp.id}`)).status).toBe(409);
    expect((await api('POST', `/api/experiments/${exp.id}/archive`)).status).toBe(200);
  });
});

describe('layers (mutual exclusion)', () => {
  it('allocates disjoint slices and refuses to overfill a layer', async () => {
    const mk = (key: string, coverage: number) =>
      api<Experiment>('POST', '/api/experiments', {
        key,
        name: key,
        variants: [
          { key: 'control', name: 'Control', weight: 1 },
          { key: 'b', name: 'B', weight: 1 },
        ],
        coverage,
        layerKey: 'homepage',
        primaryMetricId: 'purchase',
      });
    const a = (await mk('layer-a', 0.6)).body;
    const b = (await mk('layer-b', 0.6)).body;
    const c = (await mk('layer-c', 0.4)).body;
    const sa = await api<Experiment>('POST', `/api/experiments/${a.id}/start`);
    expect(sa.body.layerRange).toEqual([0, 0.6]);
    const sb = await api<{ error: string }>('POST', `/api/experiments/${b.id}/start`);
    expect(sb.status).toBe(409);
    const sc = await api<Experiment>('POST', `/api/experiments/${c.id}/start`);
    expect(sc.body.layerRange![0]).toBeCloseTo(0.6);
    expect(sc.body.layerRange![1]).toBeCloseTo(1);
  });

  it('first-fit allocation reuses gaps', () => {
    expect(allocateLayerRange([[0.2, 0.5]], 0.2)).toEqual([0, 0.2]);
    expect(allocateLayerRange([[0, 0.5], [0.7, 1]], 0.2)).toEqual([0.5, 0.7]);
    expect(allocateLayerRange([[0, 0.5], [0.7, 1]], 0.3)).toBeNull();
  });
});

describe('clock-skew correction', () => {
  it('corrects clearly wrong client clocks but not transit-time jitter', async () => {
    const { ingestBatch } = await import('../src/server/ingest');
    const received = 1_800_000_000_000;
    const hourBehind = received - 3_600_000;
    ingestBatch(ctx.db, { sentAt: hourBehind, events: [{ type: 'track', userId: 'skew-1', name: 'skew_test', ts: hourBehind - 5000 }] }, undefined, received);
    ingestBatch(ctx.db, { sentAt: received - 800, events: [{ type: 'track', userId: 'skew-2', name: 'skew_test', ts: received - 2000 }] }, undefined, received);
    const rows = ctx.db.prepare("SELECT user_id, ts FROM events WHERE name = 'skew_test' ORDER BY user_id").all() as { user_id: string; ts: number }[];
    expect(rows[0].ts).toBe(received - 5000); // shifted by the 1h offset
    expect(rows[1].ts).toBe(received - 2000); // 800ms of transit left alone
  });
});

describe('sendBeacon support', () => {
  it('accepts text/plain JSON bodies', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sdk/events',
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
      payload: JSON.stringify({ clientKey: CLIENT, events: [{ type: 'track', userId: 'b1', name: 'page_view' }] }),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).accepted).toBe(1);
  });
});
