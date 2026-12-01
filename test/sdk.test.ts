import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppContext } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { openDatabase } from '../src/server/db';
import { SplitlabClient } from '../src/sdk';
import type { Experiment } from '../src/shared/models';

const CLIENT = 'sdk_sdk_test';
let app: FastifyInstance;
let ctx: AppContext;
let base: string;

beforeAll(async () => {
  const config = loadConfig({ adminToken: '', sdkClientKey: CLIENT, logLevel: 'silent', analysisIntervalMinutes: 0, webDir: '/nonexistent', sdkDir: '/nonexistent' });
  ({ app, ctx } = await buildApp(config, openDatabase(':memory:')));
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;

  const post = async (url: string, body?: unknown) => {
    const r = await fetch(base + url, { method: 'POST', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return r.json();
  };
  await post('/api/metrics', { key: 'signup', name: 'Signup', type: 'conversion', eventName: 'signup' });
  const exp = (await post('/api/experiments', {
    key: 'hero',
    name: 'Hero copy',
    variants: [
      { key: 'control', name: 'Control', weight: 1 },
      { key: 'bold', name: 'Bold', weight: 1 },
    ],
    targeting: [{ attribute: 'country', operator: 'eq', value: 'PT' }],
    primaryMetricId: 'signup',
  })) as Experiment;
  await post(`/api/experiments/${exp.id}/start`);
});

afterAll(async () => {
  await app.close();
});

describe('SDK against a live server', () => {
  it('assigns locally, logs deduplicated exposures and tracks events', async () => {
    const client = new SplitlabClient({ apiHost: base, clientKey: CLIENT, refreshInterval: 0, dimensions: ['plan'] });
    await client.init();
    expect(client.ready).toBe(true);

    const variants = new Map<string, string>();
    for (let i = 0; i < 50; i++) {
      const user = client.user(`sdk-user-${i}`, { country: 'PT', plan: i % 2 ? 'pro' : 'free' });
      const v = user.getVariant('hero');
      expect(['control', 'bold']).toContain(v);
      user.getVariant('hero'); // second call must not log a second exposure
      variants.set(user.userId, v);
      if (i % 5 === 0) user.track('signup');
    }
    // Not targeted: control, nothing logged.
    expect(client.user('outsider', { country: 'FR' }).getAssignment('hero')).toMatchObject({ variant: 'control', inExperiment: false });
    // Unknown experiment: fallback.
    expect(client.user('x', { country: 'PT' }).getVariant('does-not-exist', 'off')).toBe('off');
    await client.close();

    const rows = ctx.db.prepare("SELECT user_id, variant, exposure_count, dims FROM exposures").all() as { user_id: string; variant: string; exposure_count: number; dims: string }[];
    expect(rows).toHaveLength(50);
    for (const r of rows) {
      expect(r.variant).toBe(variants.get(r.user_id));
      expect(r.exposure_count).toBe(1);
      expect(JSON.parse(r.dims).plan).toMatch(/pro|free/);
    }
    const signups = ctx.db.prepare("SELECT COUNT(*) AS c FROM events WHERE name = 'signup'").get() as { c: number };
    expect(signups.c).toBe(10);
  });

  it('agrees with the server-side assignment API', async () => {
    const client = new SplitlabClient({ apiHost: base, clientKey: CLIENT, refreshInterval: 0 });
    await client.init();
    for (let i = 0; i < 20; i++) {
      const userId = `cmp-${i}`;
      const local = client.user(userId, { country: 'PT' }).peek('hero').variant;
      const res = await fetch(`${base}/api/sdk/assign`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientKey: CLIENT, userId, attributes: { country: 'PT' } }),
      });
      const body = (await res.json()) as { assignments: { experimentKey: string; variant: string }[] };
      expect(body.assignments.find((a) => a.experimentKey === 'hero')!.variant).toBe(local);
    }
    await client.close();
  });

  it('never logs forced (QA) assignments', async () => {
    const client = new SplitlabClient({ apiHost: base, clientKey: CLIENT, refreshInterval: 0, forcedVariations: { hero: 'bold' } });
    await client.init();
    const a = client.user('qa-user', { country: 'PT' }).getAssignment('hero');
    expect(a).toMatchObject({ variant: 'bold', inExperiment: false, reason: 'forced' });
    await client.close();
    expect(ctx.db.prepare("SELECT COUNT(*) AS c FROM exposures WHERE user_id = 'qa-user'").get()).toEqual({ c: 0 });
  });

  it('serves fallbacks quickly when the server is unreachable', async () => {
    const client = new SplitlabClient({ apiHost: 'http://127.0.0.1:9', clientKey: CLIENT, timeout: 500, refreshInterval: 0 });
    const t0 = Date.now();
    await client.init();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(client.ready).toBe(false);
    expect(client.user('u', {}).getVariant('hero')).toBe('control');
    await client.close();
  });
});
