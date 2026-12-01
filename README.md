# Splitlab

[![CI](https://github.com/jakobusgeral-sketch/splitlab/actions/workflows/ci.yml/badge.svg)](https://github.com/jakobusgeral-sketch/splitlab/actions/workflows/ci.yml)

A self-hosted A/B testing platform built to make experiments **trustworthy by default**: deterministic assignment, verified exposure logging, pre-registered designs, and a statistics engine that tells you when (and whether) you can act on a result.

![Experiment results](docs/images/results.png)

## Why another A/B testing tool?

Most failed experiments are not failures of the idea but of the process: tests stopped the first time p < 0.05 (peeking), broken randomization nobody noticed, a metric chosen after looking at the data, revenue results driven by three whales, or tests too small to detect anything. Splitlab builds the safeguards into the workflow instead of leaving them to discipline:

| Problem | What Splitlab does |
| --- | --- |
| Peeking inflates false positives | **Sequential testing** (always-valid p-values and confidence intervals) is the default. In 4,000 simulated A/A tests with 20 looks, naive peeking gave **24.7%** false positives; sequential testing gave **1.2%**. |
| Broken randomization / logging | **Sample ratio mismatch** check on every analysis; the recommendation is blocked when it fires. The server also **re-computes every exposure's variant** and rejects mismatches. |
| HARKing (choosing the metric afterwards) | **Pre-registration:** hypothesis, variants, weights, primary metric and statistical plan are locked once an experiment starts. Every change is in an **audit log**. |
| Underpowered tests | A **power analysis** in the design flow, pre-filled from your historical data, sets the planned sample and duration (rounded to full weeks). |
| Noisy metrics | **CUPED** variance reduction using pre-exposure behaviour, **outlier capping** (winsorization), and correct **ratio metrics** (delta method). |
| Shipping something that breaks something else | **Guardrail metrics**: a variant that wins on the primary metric but regresses a guardrail is never recommended. |
| Multiple variants | **Bonferroni correction** across treatment arms, applied consistently to p-values and intervals. |
| Ambiguous outcomes | A **decision engine** turns the numbers into a recommendation (ship / keep running / keep control / no difference / guardrail failure / invalid) with the reasons spelled out. |

## Features

- **Experiments:** multi-variant tests with weights, traffic coverage, attribute targeting, mutual-exclusion **layers**, QA overrides, lifecycle (draft → running → stopped → archived), decision records, and instant **rollout** of the winner through the SDK.
- **Metrics:** conversion, mean-per-user and ratio metrics defined on events, with attribution windows, direction (higher/lower is better), capping and CUPED.
- **Analysis:** frequentist (fixed horizon or sequential) or Bayesian engine, relative and absolute lift with intervals, chance to win and expected loss, health checks, lift-over-time trend, and exploratory **segment breakdowns** (device, browser, any attribute you choose).
- **SDK:** about 9 KB for browsers plus a Node.js build, with local deterministic assignment (no network call per decision), batched events, `sendBeacon` on page hide, clock-skew correction and retries. A REST API covers any other language.
- **Operations:** single Node.js service with SQLite, Docker image, admin token auth, live event debugger, automatic hourly result snapshots.

![Power analysis](docs/images/power-analysis.png)

## Quick start

Requirements: Node.js 22.12 or newer (tested on 22, 24 and 26).

```bash
npm install
```

```bash
npm run seed:demo
```

```bash
npm run build
```

```bash
ADMIN_TOKEN=change-me npm start
```

Open http://localhost:3000 and sign in with the admin token. The demo seed simulates 50,000 shoppers over 8 weeks and five experiments, each showing a different situation:

| Experiment | What it demonstrates |
| --- | --- |
| One-page checkout | A clear winner under sequential testing: ship it. |
| Free shipping threshold banner | A finished 3-variant test: the €30 variant converts best but is excluded by the average-order-value guardrail, so the €50 variant ships and is rolled out. |
| Search ranking model v2 | A **sample ratio mismatch** caused by a simulated logging bug on Safari: results are blocked. |
| Pricing page comparison table | A Bayesian test in a mutual-exclusion layer, 4 days in: keep running. |
| Wishlist price-drop reminder | A draft with targeting and a power analysis. |

For development with hot reload (API on :3000, dashboard on :5173):

```bash
npm run dev
```

### Docker

```bash
cp .env.example .env
```

Set `ADMIN_TOKEN` in `.env`, then:

```bash
docker compose up -d --build
```

Optional demo data inside the container:

```bash
docker compose exec splitlab node dist/scripts/seed-demo.js --reset
```

Data lives in the `splitlab-data` volume (`/data/splitlab.db`).

## How to run an experiment

1. **Track events.** Send the events your metrics need (`purchase` with a value, `add_to_cart`, `checkout_error`, and a `page_view` or `session` event so baselines have a population).
2. **Define metrics** (Metrics page). Prefer a small set of reusable, well-understood metrics.
3. **Design the experiment.** Write the hypothesis, choose **one** primary metric, add guardrails, then size the test with the built-in power analysis ("Fill from last 14 days" uses your real data).
4. **Integrate** (Integrate tab). Call `getVariant()` exactly where the variant is rendered: that logs the exposure that puts the user in the analysis. QA each variant with `?splitlab=<experiment>:<variant>` (never logged).
5. **Start.** The design is locked and the experiment goes live: browsers pick it up on their next page load, the Node SDK within 60 seconds.
6. **Monitor health, not p-values.** Check the sample ratio, exposure quality and data freshness. With sequential testing you may look as often as you like.
7. **Decide.** Follow the recommendation unless you have a documented reason not to, record the rationale, and optionally roll the winner out to everyone immediately. Remove the experiment from code, then archive it.

## SDK

### Browser

```html
<script src="https://ab.example.com/sdk/splitlab.js"></script>
<script>
  const client = new Splitlab.Client({ apiHost: 'https://ab.example.com', clientKey: 'sdk_...' });
  client.init().then(() => {
    const user = client.user(currentUserId, { country: 'PT', plan: 'pro' }); // omit id for an anonymous id
    if (user.getVariant('one-page-checkout') === 'one-page') renderOnePageCheckout();
    buyButton.onclick = () => user.track('purchase', order.total);
  });
</script>
```

### Node.js

```js
import { SplitlabClient } from './splitlab.mjs'; // dist/sdk/splitlab.mjs (types in dist/sdk/types)

const splitlab = new SplitlabClient({ apiHost: 'https://ab.example.com', clientKey: 'sdk_...' });
await splitlab.init(); // refreshes the config every 60 s

const user = splitlab.user(req.user.id, { country: req.user.country });
const variant = user.getVariant('one-page-checkout'); // local, deterministic, logs exposure
user.track('purchase', 49.9);
await splitlab.close(); // on shutdown: flush queued events
```

Options: `dimensions` (attributes attached to exposures for segment breakdowns), `forcedVariations`, `refreshInterval`, `timeout` (fallbacks are served if the config is unavailable), `flushInterval`, `flushAt`, `onExposure` (forward exposures to your analytics), `debug`.

| Method | Description |
| --- | --- |
| `client.init()` | Fetch the config (cached in `localStorage` in browsers). Resolves even on failure. |
| `client.user(id?, attributes?)` | User context. Without an id, browsers use a persistent anonymous id. |
| `user.getVariant(key, fallback = 'control')` | Variant to render. Logs an exposure if the user is enrolled. |
| `user.getAssignment(key)` | Variant plus `inExperiment` and `reason` (`assigned`, `not_targeted`, `not_in_coverage`, `rollout`, `forced`, ...). |
| `user.peek(key)` | Assignment without logging an exposure. |
| `user.track(name, value?, properties?)` | Track an event. |
| `client.flush()` / `client.close()` | Send queued events / flush and stop timers. |

### Other languages

Use the REST endpoints below, or reproduce assignment locally from `GET /api/sdk/config`:

```text
bucket(s) = murmur3_x86_32(utf8(s), seed = 0) / 2^32
enrolled  = layer ? layer.start <= bucket(layerKey + "|layer|" + userId) < layer.end
                  : bucket(seed + "|coverage|" + userId) < coverage
variant   = first variant whose cumulative weight > bucket(seed + "|variant|" + userId) * totalWeight
```

Test vector: `murmur3("seed123|variant|user-42") = 838550235`.

## API

SDK endpoints authenticate with the public client key (`clientKey` in the query/body, or the `X-Splitlab-Key` header). Admin endpoints require `Authorization: Bearer <ADMIN_TOKEN>`.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/sdk/config` | Running and rolled-out experiments for SDKs (ETag-cached). |
| `POST /api/sdk/events` | Batch of up to 500 `exposure` / `track` events. Accepts `text/plain` for `sendBeacon`. |
| `POST /api/sdk/assign` | Server-side assignment for any language; `logExposures: true` records exposures. |
| `GET /sdk/splitlab.js` | Browser SDK bundle. |
| `GET/POST /api/metrics`, `PUT/DELETE /api/metrics/:id` | Metric definitions. |
| `GET /api/metrics/:id/baseline?days=14&populationEvent=page_view` | Historical baseline, standard deviation and daily users for planning. |
| `GET/POST /api/experiments`, `GET/PUT/DELETE /api/experiments/:id` | Experiments (accepts metric keys or ids). |
| `POST /api/experiments/:id/start` / `stop` / `archive` | Lifecycle. `stop` takes `{ outcome, variantKey, rationale, rollout }`. |
| `GET /api/experiments/:id/results?refresh=1` | Full analysis (cached snapshot unless `refresh=1`). |
| `GET /api/experiments/:id/timeseries` | Primary-metric trajectory from snapshots. |
| `GET /api/experiments/:id/breakdown?dimension=device&metric=...` | Segment breakdown (exploratory). |
| `GET /api/experiments/:id/audit` | Audit trail. |
| `GET /api/events/live`, `GET /api/events/names` | Live debugger and event catalogue. |

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_TOKEN` | empty | Bearer token for the dashboard and admin API. **Required in production**; empty disables auth (a warning is logged). |
| `SDK_CLIENT_KEY` | generated | Public SDK key. Generated and stored in the database if unset. |
| `CORS_ORIGINS` | `*` | Origins allowed to call SDK endpoints from browsers (comma-separated). |
| `DATABASE_PATH` | `./data/splitlab.db` | SQLite file (WAL mode). |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Listen address. |
| `ANALYSIS_INTERVAL_MINUTES` | `60` | Automatic result snapshots for running experiments (`0` disables). |
| `LOG_LEVEL` | `info` | Pino log level. |

## Statistics

The full methodology, with formulas and references, is in [docs/STATISTICS.md](docs/STATISTICS.md). In short:

- **Unit of analysis:** the user. Only users who were actually exposed are analysed, and only events at or after their first exposure (optionally within an attribution window) count.
- **Fixed horizon:** Welch's t-test with Welch–Satterthwaite degrees of freedom; relative lift intervals via the delta method.
- **Sequential:** normal-mixture SPRT (mSPRT) giving always-valid p-values and confidence sequences, tuned to be tightest at the planned sample size.
- **Bayesian:** flat-prior Gaussian posterior on the difference; chance to beat control and expected loss.
- **Validated** against SciPy and statsmodels to within 1e-7. A/A simulations confirm the false-positive rate (4.7% at a single look with α = 0.05).

## Architecture

```text
 Browser / backend                 Splitlab (one Node.js process)                  SQLite (WAL)
+-----------------+  GET config  +-----------------------------------------+    +--------------------+
| SDK             |<------------>| Fastify API: SDK routes (client key)    |    | experiments        |
|  local assign   |  POST events |              admin routes (token)       |--->| metrics            |
|  batch + beacon |------------->| Ingestion: skew fix, exposure checks    |    | exposures (1/user) |
+-----------------+              | Analysis: SQL sufficient stats -> stats |<---| events             |
                                 |   engine -> decision -> snapshots       |    | snapshots, audit   |
 Dashboard (React) <-------------| Static dashboard + SDK bundle           |    +--------------------+
                                 +-----------------------------------------+
```

```text
src/
  stats/     Pure, dependency-free statistics engine (distributions, estimates, tests, power, SRM, decisions)
  shared/    Assignment (MurmurHash3, targeting, layers) and types shared by SDK, server and UI
  sdk/       Browser + Node SDK
  server/    Fastify app, SQLite schema/migrations, ingestion, analysis pipeline, lifecycle rules
  web/       React dashboard (hand-built SVG charts, light/dark themes)
scripts/     Demo seeder, build scripts
examples/    Demo storefront using the browser SDK
test/        Unit, integration, SDK and statistical-validity tests
```

### Scaling notes

SQLite in WAL mode comfortably handles a single product with up to a few million events per day: ingestion is batched in transactions, and analyses aggregate in SQL down to a handful of sufficient statistics per variant. Analyses run synchronously on the main thread, which is fine at that scale. Beyond it:

- Move `events` and `exposures` to a columnar store (ClickHouse, BigQuery, Snowflake). The analysis SQL is isolated in `src/server/analysis.ts` and only needs per-user aggregates.
- Run analyses in a worker or a separate job, and put ingestion behind a queue.
- The stats engine (`src/stats`) is pure and needs no changes.

## Testing

```bash
npm test
```

```bash
npm run typecheck
```

There are 75 tests:

- Distributions, Welch tests, CUPED, ratio metrics, SRM and sample sizes are checked against SciPy/statsmodels reference values (`test/fixtures`).
- MurmurHash3 is checked against the Python `mmh3` vectors.
- Assignment is tested for uniformity, independence across experiments, coverage monotonicity and layer exclusivity.
- An A/A simulation covers false-positive control under peeking.
- Decision rules are unit tested.
- A full HTTP lifecycle runs through the real routes (auth, pre-registration locks, verification, attribution, clock-skew correction, layers, rollout).
- The SDK runs against a live server.

CI (GitHub Actions, `.github/workflows/ci.yml`) runs on every push and pull request:

- On Node 22, 24 and 26 it runs the typecheck, the tests, a production build, and a smoke test that seeds the demo data, boots the built server and checks the dashboard, SDK bundle, auth, ingestion and every analysis.
- A second job builds the Docker image, starts a container, seeds it, and runs the same smoke checks against it.

To run the smoke test locally after a build:

```bash
npm run smoke -- --seed
```

## Security notes

- The SDK client key is public by design: it lets anyone fetch the experiment config (keys, weights, targeting rules) and post events. Do not put secrets in targeting values.
- Exposure verification stops forged exposures from contaminating results, but anyone holding the client key can still send `track` events. If that matters, send revenue events server-side only.
- Exposure `dimensions` are stored as sent. Only attach low-cardinality, non-personal attributes (device, country, plan).
- Always set `ADMIN_TOKEN` and serve over HTTPS behind a reverse proxy.

## Limitations and roadmap

- One user id per person: there is no identity stitching between anonymous and logged-in ids. Use a stable id on both sides.
- No bot filtering beyond what the SRM check catches.
- Single admin token; no per-user accounts or roles yet.
- Possible next steps: CUPED for ratio metrics, holdout groups, multi-armed bandits, a Python SDK, and SSO.

## License

MIT
