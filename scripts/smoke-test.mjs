// End-to-end smoke test of the production build (used by CI, also handy locally).
//
//   npm run build && npm run smoke                 # boot dist/server on a temp database and check it
//   npm run smoke -- --seed                         # seed demo data first, then also check analyses
//   node scripts/smoke-test.mjs --url http://localhost:3000 [--expect-demo]
//                                                   # check an already running server (e.g. a Docker container)
//
// ADMIN_TOKEN must match the server's token when using --url.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);

const externalUrl = option('--url');
const seed = flag('--seed');
const expectDemo = seed || flag('--expect-demo');
const token = process.env.ADMIN_TOKEN || 'smoke-test-token';
const port = Number(process.env.SMOKE_PORT || 3999);
const base = externalUrl ?? `http://127.0.0.1:${port}`;

let server = null;
let tempDir = null;
let failures = 0;

function check(ok, label, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
  return ok;
}

async function http(pathname, { auth = true, method = 'GET', body } = {}) {
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, type: res.headers.get('content-type') ?? '', text, json };
}

async function waitForHealth(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function cleanup() {
  if (server && server.exitCode === null) server.kill('SIGTERM');
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
}

async function main() {
  if (!externalUrl) {
    tempDir = mkdtempSync(path.join(tmpdir(), 'splitlab-smoke-'));
    const env = {
      ...process.env,
      DATABASE_PATH: path.join(tempDir, 'smoke.db'),
      ADMIN_TOKEN: token,
      PORT: String(port),
      HOST: '127.0.0.1',
      LOG_LEVEL: 'warn',
      ANALYSIS_INTERVAL_MINUTES: '0',
    };
    if (seed) {
      const t0 = Date.now();
      const r = spawnSync(process.execPath, ['dist/scripts/seed-demo.js', '--reset'], { env, stdio: 'inherit' });
      if (!check(r.status === 0, 'seed demo data', `${((Date.now() - t0) / 1000).toFixed(1)}s`)) return;
    }
    server = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: 'inherit' });
  }

  if (!check(await waitForHealth(), 'server becomes healthy', base)) return;

  // Dashboard and its assets.
  const home = await http('/', { auth: false });
  check(home.status === 200 && home.text.includes('<div id="root">'), 'dashboard HTML is served');
  const asset = home.text.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  if (check(!!asset, 'dashboard references a script bundle')) {
    const js = await http(asset, { auth: false });
    check(js.status === 200 && js.type.includes('javascript'), 'dashboard bundle is served as JavaScript', js.type);
  }
  const spa = await http('/experiments/some-id', { auth: false });
  check(spa.status === 200 && spa.type.includes('text/html'), 'client-side routes fall back to the dashboard');

  // SDK bundle.
  const sdk = await http('/sdk/splitlab.js', { auth: false });
  check(sdk.status === 200 && sdk.text.includes('Splitlab'), 'browser SDK bundle is served');

  // Auth.
  check((await http('/api/experiments', { auth: false })).status === 401, 'admin API rejects missing token');
  const settings = await http('/api/settings');
  if (!check(settings.status === 200 && typeof settings.json?.clientKey === 'string', 'admin API accepts the token')) return;
  const clientKey = settings.json.clientKey;

  // SDK endpoints.
  const config = await http(`/api/sdk/config?clientKey=${encodeURIComponent(clientKey)}`, { auth: false });
  check(config.status === 200 && Array.isArray(config.json?.experiments), 'SDK config endpoint', `${config.json?.experiments?.length ?? 0} experiments`);
  check((await http('/api/sdk/config?clientKey=wrong', { auth: false })).status === 401, 'SDK config rejects a wrong client key');
  const events = await http('/api/sdk/events', {
    auth: false,
    method: 'POST',
    body: { clientKey, sentAt: Date.now(), events: [{ type: 'track', userId: 'smoke-user', name: 'smoke_event', value: 1 }] },
  });
  check(events.status === 200 && events.json?.accepted === 1, 'event ingestion writes to the database');

  if (!expectDemo) return;

  // Analyses on the demo data.
  const list = await http('/api/experiments');
  const experiments = list.json ?? [];
  check(experiments.length >= 5, 'demo experiments exist', `${experiments.length}`);
  check(experiments.some((e) => e.status === 'stopped' && e.decision), 'stopped experiment has a recorded decision');
  for (const e of experiments.filter((x) => x.status === 'running')) {
    const t0 = Date.now();
    const r = await http(`/api/experiments/${e.id}/results?refresh=1`);
    const res = r.json;
    check(
      r.status === 200 && res?.totalUsers > 0 && typeof res?.decision?.verdict === 'string' && res?.metrics?.length > 0,
      `analysis of "${e.key}"`,
      r.status === 200 ? `${res.totalUsers} users, ${res.metrics.length} metrics, verdict ${res.decision.verdict}, ${Date.now() - t0} ms` : `HTTP ${r.status}`,
    );
    const ts = await http(`/api/experiments/${e.id}/timeseries`);
    check(ts.status === 200 && Array.isArray(ts.json) && ts.json.length > 0, `trend for "${e.key}"`, `${ts.json?.length ?? 0} snapshots`);
  }
}

main()
  .catch((err) => {
    check(false, 'smoke test crashed', err?.stack ?? String(err));
  })
  .finally(() => {
    cleanup();
    console.log(failures ? `\n${failures} check(s) failed` : '\nAll smoke checks passed');
    process.exit(failures ? 1 : 0);
  });
