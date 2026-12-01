import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { ZodError, type ZodType } from 'zod';
import type { ServerConfig } from './config';
import { openDatabase, type DB } from './db';
import * as repo from './repo';
import { analyzeExperiment, breakdown, listDimensions, metricBaseline, timeseries } from './analysis';
import { ingestBatch, LiveBuffer } from './ingest';
import { archiveExperiment, createExperimentChecked, HttpError, startExperiment, stopExperiment, updateExperimentChecked } from './lifecycle';
import { assignRequestSchema, eventBatchSchema, experimentSchema, formatZodError, metricSchema, stopSchema } from './validation';
import { assign } from '../shared/assign';
import type { Experiment, ExperimentResults, ExperimentSummary, Metric } from '../shared/models';
import type { EventBatch } from '../shared/types';

/** Results younger than this are served from the latest snapshot. */
const RESULTS_TTL_MS = 5 * 60_000;

export interface AppContext {
  db: DB;
  config: ServerConfig;
  live: LiveBuffer;
  clientKey: string;
}

function parse<T>(schema: ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, formatZodError(r.error));
  return r.data;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function resolveClientKey(db: DB, configured: string): string {
  if (configured) return configured;
  const stored = repo.getSetting(db, 'sdk_client_key');
  if (stored) return stored;
  const generated = `sdk_${randomBytes(12).toString('hex')}`;
  repo.setSetting(db, 'sdk_client_key', generated);
  return generated;
}

function metricsMap(db: DB): Map<string, Metric> {
  return new Map(repo.listMetrics(db).map((m) => [m.id, m]));
}

/** Compute fresh results, persist them as a snapshot and return them. */
export function refreshResults(ctx: AppContext, exp: Experiment, opts: { asOf?: number; now?: number } = {}): ExperimentResults {
  const results = analyzeExperiment(ctx.db, exp, metricsMap(ctx.db), opts);
  repo.saveSnapshot(ctx.db, results);
  return results;
}

function getResults(ctx: AppContext, exp: Experiment, forceRefresh: boolean): ExperimentResults {
  if (exp.status === 'draft') throw new HttpError(409, 'The experiment has not started yet.');
  const latest = repo.latestSnapshot(ctx.db, exp.id);
  const fresh = latest && (exp.status !== 'running' || Date.now() - latest.computedAt < RESULTS_TTL_MS);
  if (latest && fresh && !forceRefresh) return latest;
  if (exp.status !== 'running' && latest) return latest;
  return refreshResults(ctx, exp);
}

function summarize(db: DB, e: Experiment): ExperimentSummary {
  const snap = e.status === 'draft' ? null : repo.latestSnapshot(db, e.id);
  if (!snap) return { ...e, latest: null };
  const primary = snap.metrics.find((m) => m.role === 'primary');
  return {
    ...e,
    latest: {
      computedAt: snap.computedAt,
      totalUsers: snap.totalUsers,
      verdict: snap.decision.verdict,
      headline: snap.decision.headline,
      progress: snap.decision.progress,
      primaryLift: (primary?.variants ?? []).filter((v) => v.comparison).map((v) => ({ variant: v.name, lift: v.comparison?.relative?.estimate ?? null, outcome: v.outcome })),
    },
  };
}

export async function buildApp(config: ServerConfig, existingDb?: DB): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const db = existingDb ?? openDatabase(config.databasePath);
  const ctx: AppContext = { db, config, live: new LiveBuffer(), clientKey: resolveClientKey(db, config.sdkClientKey) };

  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });

  // navigator.sendBeacon posts text/plain to avoid a CORS preflight; treat it as JSON.
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  await app.register(cors, {
    delegator: (req, cb) => {
      const isSdk = (req.url ?? '').startsWith('/api/sdk/') || (req.url ?? '').startsWith('/sdk/');
      if (!isSdk) return cb(null, { origin: false });
      const origins = config.corsOrigins;
      cb(null, { origin: origins === '*' ? true : origins, methods: ['GET', 'POST', 'OPTIONS'], maxAge: 86400 });
    },
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.statusCode).send({ error: err.message });
    if (err instanceof ZodError) return reply.status(400).send({ error: formatZodError(err) });
    const e = err as { statusCode?: number; message?: string; code?: string };
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') return reply.status(409).send({ error: 'An item with this key already exists.' });
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: e.message });
    req.log.error(err);
    return reply.status(500).send({ error: 'Internal server error' });
  });

  // Admin authentication (everything under /api except SDK and health endpoints).
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const url = req.url;
    if (!url.startsWith('/api/') || url.startsWith('/api/sdk/') || url === '/api/health' || !config.adminToken) return;
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token || !safeEqual(token, config.adminToken)) {
      return reply.status(401).send({ error: 'Unauthorized: provide the admin token.' });
    }
  });

  const requireExperiment = (id: string) => {
    const e = repo.getExperiment(db, id);
    if (!e) throw new HttpError(404, 'Experiment not found');
    return e;
  };
  const requireMetric = (id: string) => {
    const m = repo.getMetric(db, id);
    if (!m) throw new HttpError(404, 'Metric not found');
    return m;
  };

  /* ------------------------------------------------------------- general */

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/settings', async () => ({
    clientKey: ctx.clientKey,
    authEnabled: !!config.adminToken,
    analysisIntervalMinutes: config.analysisIntervalMinutes,
  }));

  /* ------------------------------------------------------------- metrics */

  app.get('/api/metrics', async () => repo.listMetrics(db));
  app.get<{ Params: { id: string } }>('/api/metrics/:id', async (req) => requireMetric(req.params.id));
  app.post('/api/metrics', async (req, reply) => reply.status(201).send(repo.createMetric(db, parse(metricSchema, req.body))));
  app.put<{ Params: { id: string } }>('/api/metrics/:id', async (req) => {
    const m = requireMetric(req.params.id);
    const input = parse(metricSchema, req.body);
    const usage = repo.metricUsage(db, m.id).filter((x) => x.status === 'running');
    const definitionChanged = ['type', 'eventName', 'valueSource', 'denominatorEvent', 'denominatorSource', 'windowHours'].some(
      (k) => JSON.stringify(input[k as keyof typeof input]) !== JSON.stringify(m[k as keyof Metric]),
    );
    if (definitionChanged && usage.length) {
      throw new HttpError(409, `This metric is used by running experiment(s): ${usage.map((u) => u.name).join(', ')}. Create a new metric instead of changing its definition mid-test.`);
    }
    return repo.updateMetric(db, m.id, input);
  });
  app.delete<{ Params: { id: string } }>('/api/metrics/:id', async (req, reply) => {
    const m = requireMetric(req.params.id);
    const usage = repo.metricUsage(db, m.id);
    if (usage.length) throw new HttpError(409, `Metric is used by: ${usage.map((u) => u.name).join(', ')}`);
    repo.deleteMetric(db, m.id);
    return reply.status(204).send();
  });
  app.get<{ Params: { id: string }; Querystring: { days?: string; populationEvent?: string } }>('/api/metrics/:id/baseline', async (req) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days ?? 14) || 14));
    return metricBaseline(db, requireMetric(req.params.id), days, { populationEvent: req.query.populationEvent || null });
  });

  /* -------------------------------------------------------------- events */

  app.get<{ Querystring: { days?: string } }>('/api/events/names', async (req) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days ?? 30) || 30));
    return repo.eventNames(db, Date.now() - days * 86_400_000);
  });
  app.get<{ Querystring: { limit?: string } }>('/api/events/live', async (req) => ctx.live.recent(Math.min(300, Number(req.query.limit ?? 100) || 100)));

  /* --------------------------------------------------------- experiments */

  app.get<{ Querystring: { archived?: string } }>('/api/experiments', async (req) =>
    repo.listExperiments(db, { includeArchived: req.query.archived === '1' }).map((e) => summarize(db, e)),
  );
  app.post('/api/experiments', async (req, reply) => reply.status(201).send(createExperimentChecked(db, parse(experimentSchema, req.body))));
  app.get<{ Params: { id: string } }>('/api/experiments/:id', async (req) => requireExperiment(req.params.id));
  app.put<{ Params: { id: string } }>('/api/experiments/:id', async (req) =>
    updateExperimentChecked(db, requireExperiment(req.params.id), parse(experimentSchema, req.body)),
  );
  app.delete<{ Params: { id: string } }>('/api/experiments/:id', async (req, reply) => {
    const e = requireExperiment(req.params.id);
    if (e.status !== 'draft') throw new HttpError(409, 'Only drafts can be deleted; archive other experiments to keep their history.');
    repo.deleteExperiment(db, e.id);
    return reply.status(204).send();
  });
  app.post<{ Params: { id: string } }>('/api/experiments/:id/start', async (req) => startExperiment(db, requireExperiment(req.params.id)));
  app.post<{ Params: { id: string } }>('/api/experiments/:id/stop', async (req) => {
    const e = requireExperiment(req.params.id);
    const input = parse(stopSchema, req.body ?? {});
    const final = e.status === 'running' ? analyzeExperiment(db, e, metricsMap(db)) : null;
    return stopExperiment(db, e, input, final);
  });
  app.post<{ Params: { id: string } }>('/api/experiments/:id/archive', async (req) => archiveExperiment(db, requireExperiment(req.params.id)));

  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>('/api/experiments/:id/results', async (req) =>
    getResults(ctx, requireExperiment(req.params.id), req.query.refresh === '1'),
  );
  app.get<{ Params: { id: string } }>('/api/experiments/:id/timeseries', async (req) => {
    const e = requireExperiment(req.params.id);
    return timeseries(repo.listSnapshots(db, e.id), e.primaryMetricId);
  });
  app.get<{ Params: { id: string } }>('/api/experiments/:id/dimensions', async (req) => listDimensions(db, requireExperiment(req.params.id).id));
  app.get<{ Params: { id: string }; Querystring: { dimension: string; metric?: string } }>('/api/experiments/:id/breakdown', async (req) => {
    const e = requireExperiment(req.params.id);
    if (e.status === 'draft') throw new HttpError(409, 'The experiment has not started yet.');
    const metric = requireMetric(req.query.metric ?? e.primaryMetricId);
    if (!req.query.dimension) throw new HttpError(400, 'dimension is required');
    const end = Math.min(e.stoppedAt ?? Date.now(), Date.now());
    try {
      return breakdown(db, e, metric, req.query.dimension, end);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  });
  app.get<{ Params: { id: string } }>('/api/experiments/:id/audit', async (req) => repo.listAudit(db, requireExperiment(req.params.id).id));

  /* ----------------------------------------------------------------- SDK */

  const checkClientKey = (req: FastifyRequest) => {
    const q = (req.query as Record<string, string | undefined>) ?? {};
    const b = (req.body as Record<string, unknown> | undefined) ?? {};
    const provided = (req.headers['x-splitlab-key'] as string | undefined) ?? q.clientKey ?? (typeof b.clientKey === 'string' ? b.clientKey : undefined);
    if (!provided || !safeEqual(provided, ctx.clientKey)) throw new HttpError(401, 'Invalid SDK client key');
  };

  app.get('/api/sdk/config', async (req, reply) => {
    checkClientKey(req);
    const cfg = repo.buildSdkConfig(db);
    const etag = `"${cfg.version}"`;
    reply.header('ETag', etag).header('Cache-Control', 'no-cache');
    if (req.headers['if-none-match'] === etag) return reply.status(304).send();
    return cfg;
  });

  app.post('/api/sdk/events', async (req) => {
    checkClientKey(req);
    const batch = parse(eventBatchSchema, req.body) as EventBatch;
    return ingestBatch(db, batch, ctx.live);
  });

  app.post('/api/sdk/assign', async (req) => {
    checkClientKey(req);
    const input = parse(assignRequestSchema, req.body);
    const cfg = repo.buildSdkConfig(db);
    const wanted = input.experiments ? cfg.experiments.filter((e) => input.experiments!.includes(e.key)) : cfg.experiments.filter((e) => e.status === 'running');
    const assignments = wanted.map((e) => assign(e, e.key, input.userId, input.attributes));
    if (input.logExposures) {
      const events = assignments
        .filter((a) => a.inExperiment)
        .map((a) => ({ type: 'exposure' as const, userId: input.userId, experiment: a.experimentKey, variant: a.variant, dims: input.dims }));
      if (events.length) ingestBatch(db, { events }, ctx.live);
    }
    return { userId: input.userId, assignments };
  });

  /* -------------------------------------------------------------- static */

  const sdkFile = path.join(config.sdkDir, 'splitlab.js');
  app.get('/sdk/splitlab.js', async (_req, reply) => {
    if (!fs.existsSync(sdkFile)) throw new HttpError(404, 'SDK bundle not built. Run "npm run build:sdk".');
    reply.header('Content-Type', 'application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300');
    return reply.send(fs.createReadStream(sdkFile));
  });

  const hasWeb = fs.existsSync(path.join(config.webDir, 'index.html'));
  if (hasWeb) {
    // Wildcard serving reads from disk per request, so a rebuild without restart still works.
    // Hashed assets are immutable; index.html must always be revalidated.
    await app.register(fastifyStatic, {
      root: config.webDir,
      prefix: '/',
      setHeaders: (reply, filePath) => {
        reply.header('Cache-Control', filePath.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && hasWeb) return reply.sendFile('index.html');
    return reply.status(404).send({ error: 'Not found' });
  });

  return { app, ctx };
}

/** Periodically snapshot running experiments so results and trends are always fresh. */
export function startScheduler(ctx: AppContext, log: FastifyInstance['log']): () => void {
  if (ctx.config.analysisIntervalMinutes <= 0) return () => {};
  const run = () => {
    for (const e of repo.listExperiments(ctx.db)) {
      if (e.status !== 'running') continue;
      try {
        refreshResults(ctx, e);
      } catch (err) {
        log.error({ err, experiment: e.key }, 'scheduled analysis failed');
      }
    }
  };
  const timer = setInterval(run, ctx.config.analysisIntervalMinutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
