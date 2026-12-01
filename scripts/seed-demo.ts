/**
 * Seeds a realistic demo dataset: ~45 days of traffic for an online shop and
 * five experiments in different states, so every part of the dashboard has
 * something meaningful to show.
 *
 *   npm run seed:demo            # refuses if the database already has experiments
 *   npm run seed:demo -- --reset # wipes the database first
 *
 * Users have a persistent purchase propensity, so pre-experiment behaviour
 * predicts post-exposure behaviour (that is what CUPED exploits).
 */
import fs from 'node:fs';
import { loadConfig } from '../src/server/config';
import { openDatabase } from '../src/server/db';
import * as repo from '../src/server/repo';
import { ingestBatch } from '../src/server/ingest';
import { analyzeExperiment, metricBaseline } from '../src/server/analysis';
import { startExperiment, stopExperiment } from '../src/server/lifecycle';
import { assign } from '../src/shared/assign';
import { sampleSizePerVariant } from '../src/stats';
import type { Experiment, Metric } from '../src/shared/models';
import type { SdkEvent, SdkExperiment } from '../src/shared/types';
import type { MetricInput, ExperimentInput } from '../src/server/repo';

const DAY = 86_400_000;
const config = loadConfig();
const reset = process.argv.includes('--reset');

if (reset) {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(config.databasePath + suffix, { force: true });
}
const db = openDatabase(config.databasePath);
if (repo.listExperiments(db, { includeArchived: true }).length > 0) {
  console.error(`Database ${config.databasePath} already has experiments. Re-run with --reset to wipe it.`);
  process.exit(1);
}

/* ------------------------------------------------------------------ random */
let seed = 20261201;
function rand(): number {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function normal(): number {
  return Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
}
function gamma(shape: number, scale: number): number {
  // Marsaglia-Tsang (with boost for shape < 1).
  if (shape < 1) return gamma(shape + 1, scale) * Math.pow(rand(), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = normal();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rand();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v * scale;
  }
}
const pick = <T>(items: [T, number][]): T => {
  let r = rand() * items.reduce((a, [, w]) => a + w, 0);
  for (const [item, w] of items) if ((r -= w) < 0) return item;
  return items[items.length - 1][0];
};

/* ----------------------------------------------------------------- metrics */
const metricDefs: MetricInput[] = [
  { key: 'checkout-conversion', name: 'Checkout conversion', description: 'Share of exposed users who complete a purchase.', type: 'conversion', eventName: 'purchase', valueSource: 'count', denominatorEvent: null, denominatorSource: 'count', higherIsBetter: true, windowHours: null, capping: { type: 'none', value: 0 }, cuped: true, cupedLookbackDays: 14 },
  { key: 'revenue-per-user', name: 'Revenue per user', description: 'Purchase value per exposed user, capped at the 99th percentile of buyers.', type: 'mean', eventName: 'purchase', valueSource: 'value', denominatorEvent: null, denominatorSource: 'count', higherIsBetter: true, windowHours: null, capping: { type: 'percentile', value: 0.99 }, cuped: true, cupedLookbackDays: 14 },
  { key: 'average-order-value', name: 'Average order value', description: 'Revenue divided by number of orders (ratio metric, delta method).', type: 'ratio', eventName: 'purchase', valueSource: 'value', denominatorEvent: 'purchase', denominatorSource: 'count', higherIsBetter: true, windowHours: null, capping: { type: 'none', value: 0 }, cuped: false, cupedLookbackDays: 14 },
  { key: 'add-to-cart', name: 'Add-to-cart rate', description: 'Share of users who add at least one item to the cart.', type: 'conversion', eventName: 'add_to_cart', valueSource: 'count', denominatorEvent: null, denominatorSource: 'count', higherIsBetter: true, windowHours: null, capping: { type: 'none', value: 0 }, cuped: false, cupedLookbackDays: 14 },
  { key: 'checkout-errors', name: 'Checkout error rate', description: 'Share of users who hit a checkout error. Guardrail: must not increase.', type: 'conversion', eventName: 'checkout_error', valueSource: 'count', denominatorEvent: null, denominatorSource: 'count', higherIsBetter: false, windowHours: null, capping: { type: 'none', value: 0 }, cuped: false, cupedLookbackDays: 14 },
  { key: 'page-load-time', name: 'Page load time (ms)', description: 'Average page load time per measured page load. Guardrail: must not increase.', type: 'ratio', eventName: 'page_load', valueSource: 'value', denominatorEvent: 'page_load', denominatorSource: 'count', higherIsBetter: false, windowHours: null, capping: { type: 'none', value: 0 }, cuped: false, cupedLookbackDays: 14 },
  { key: 'pages-per-user', name: 'Pages viewed per user', description: 'Engagement: pages viewed per exposed user (sum of session page counts).', type: 'mean', eventName: 'session', valueSource: 'value', denominatorEvent: null, denominatorSource: 'count', higherIsBetter: true, windowHours: null, capping: { type: 'percentile', value: 0.99 }, cuped: true, cupedLookbackDays: 14 },
];
const metrics: Record<string, Metric> = {};
for (const m of metricDefs) metrics[m.key] = repo.createMetric(db, m);
const id = (k: string) => metrics[k].id;

/* ------------------------------------------------------------- experiments */
const now = Date.now();
const today = Math.floor(now / DAY) * DAY;
const SIM_DAYS = 56;
const SIM_START = today - SIM_DAYS * DAY;

const defaults = { engine: 'frequentist' as const, alpha: 0.05, power: 0.8, sequential: true, winProbability: 0.95, minDays: 7 };
function create(input: Omit<ExperimentInput, 'stats' | 'planning' | 'description' | 'owner' | 'targeting' | 'layerKey' | 'coverage'> & Partial<ExperimentInput>): Experiment {
  return repo.createExperiment(db, {
    description: '',
    owner: 'Growth team',
    targeting: [],
    layerKey: null,
    coverage: 1,
    planning: { baseline: null, baselineStdDev: null, dailyUsers: null },
    stats: { ...defaults, mde: 0.08, plannedUsersPerVariant: null },
    ...input,
  });
}

const plan = {
  checkout: { start: today - 17 * DAY + 9 * 3600e3, stop: null as number | null },
  shipping: { start: today - 41 * DAY + 10 * 3600e3, stop: today - 22 * DAY + 15 * 3600e3 },
  pricing: { start: today - 4 * DAY + 8 * 3600e3, stop: null },
  search: { start: today - 11 * DAY + 11 * 3600e3, stop: null },
};

const checkout = create({
  key: 'one-page-checkout',
  name: 'One-page checkout',
  hypothesis: 'We believe that collapsing the 3-step checkout into a single page will increase checkout conversion for all shoppers, because each extra step loses ~5% of users in our funnel analytics.',
  description: 'Replaces the shipping / payment / review steps with a single scrolling page.',
  variants: [
    { key: 'control', name: 'Three-step checkout', description: 'Current flow', weight: 1 },
    { key: 'one-page', name: 'One-page checkout', description: 'All steps on one page', weight: 1 },
  ],
  primaryMetricId: id('checkout-conversion'),
  secondaryMetricIds: [id('revenue-per-user'), id('average-order-value'), id('add-to-cart')],
  guardrailMetricIds: [id('checkout-errors'), id('page-load-time')],
});
const shipping = create({
  key: 'free-shipping-banner',
  name: 'Free shipping threshold banner',
  hypothesis: 'Showing a free-shipping threshold banner will increase checkout conversion because shipping cost is the #1 abandonment reason in exit surveys. A lower threshold may convert more but must not reduce average order value.',
  variants: [
    { key: 'control', name: 'No banner', description: '', weight: 1 },
    { key: 'over-50', name: 'Free shipping over €50', description: '', weight: 1 },
    { key: 'over-30', name: 'Free shipping over €30', description: '', weight: 1 },
  ],
  primaryMetricId: id('checkout-conversion'),
  secondaryMetricIds: [id('revenue-per-user'), id('add-to-cart')],
  guardrailMetricIds: [id('average-order-value'), id('checkout-errors')],
  stats: { ...defaults, sequential: false, mde: 0.12, plannedUsersPerVariant: null },
});
const pricing = create({
  key: 'pricing-page-layout',
  name: 'Pricing page comparison table',
  hypothesis: 'A side-by-side comparison table on product pages will increase add-to-cart because shoppers currently open several tabs to compare.',
  variants: [
    { key: 'control', name: 'Current layout', description: '', weight: 1 },
    { key: 'table', name: 'Comparison table', description: '', weight: 1 },
  ],
  primaryMetricId: id('add-to-cart'),
  secondaryMetricIds: [id('checkout-conversion')],
  guardrailMetricIds: [id('page-load-time')],
  layerKey: 'product-page',
  coverage: 0.5,
  stats: { ...defaults, engine: 'bayesian', sequential: false, mde: 0.05, plannedUsersPerVariant: null },
});
const search = create({
  key: 'search-ranking-v2',
  name: 'Search ranking model v2',
  hypothesis: 'The new ranking model surfaces in-stock, high-margin items first and will increase revenue per user.',
  variants: [
    { key: 'control', name: 'Current ranking', description: '', weight: 1 },
    { key: 'model-v2', name: 'Model v2', description: '', weight: 1 },
  ],
  primaryMetricId: id('revenue-per-user'),
  secondaryMetricIds: [id('checkout-conversion'), id('pages-per-user')],
  guardrailMetricIds: [id('page-load-time')],
});
const draft = create({
  key: 'wishlist-reminder',
  name: 'Wishlist price-drop reminder',
  hypothesis: 'Notifying users when a wishlisted item drops in price will increase purchases among users with a wishlist.',
  variants: [
    { key: 'control', name: 'No reminder', description: '', weight: 1 },
    { key: 'reminder', name: 'Price-drop reminder', description: '', weight: 1 },
  ],
  targeting: [{ attribute: 'hasWishlist', operator: 'eq', value: true }],
  primaryMetricId: id('checkout-conversion'),
  secondaryMetricIds: [id('revenue-per-user')],
  guardrailMetricIds: [],
});

// Start experiments at their historical start times (allocates layer ranges).
const started: Record<string, Experiment> = {
  checkout: startExperiment(db, checkout, plan.checkout.start),
  shipping: startExperiment(db, shipping, plan.shipping.start),
  pricing: startExperiment(db, pricing, plan.pricing.start),
  search: startExperiment(db, search, plan.search.start),
};
const sdk = (e: Experiment): SdkExperiment => ({
  key: e.key,
  seed: e.seed,
  status: 'running',
  variants: e.variants.map((v) => ({ key: v.key, weight: v.weight })),
  coverage: e.coverage,
  targeting: e.targeting,
  layer: e.layerKey && e.layerRange ? { key: e.layerKey, start: e.layerRange[0], end: e.layerRange[1] } : null,
  rolloutVariant: null,
});

/* ------------------------------------------------------------------- users */
interface User {
  id: string;
  visitRate: number;
  buyPropensity: number;
  basketSize: number;
  device: string;
  browser: string;
  country: string;
}
const USERS = 50_000;
const users: User[] = Array.from({ length: USERS }, (_, i) => {
  const device = pick([['mobile', 56], ['desktop', 38], ['tablet', 6]]);
  return {
    id: `demo-${i.toString(36)}-${Math.floor(rand() * 1e6).toString(36)}`,
    visitRate: Math.min(0.9, gamma(1.2, 0.09)),
    buyPropensity: Math.min(0.6, gamma(0.6, 0.075)),
    basketSize: Math.exp(3.6 + 0.55 * normal()),
    device,
    browser: device === 'desktop' ? pick([['chrome', 62], ['safari', 14], ['edge', 14], ['firefox', 10]]) : pick([['safari', 52], ['chrome', 44], ['other', 4]]),
    country: pick([['PT', 34], ['ES', 24], ['FR', 16], ['DE', 14], ['UK', 12]]),
  };
});
// 75% of users already exist when the simulation starts; the rest arrive over time.
const firstDay = users.map(() => (rand() < 0.75 ? 0 : Math.floor(rand() * SIM_DAYS)));

/* -------------------------------------------------------------- simulation */
const active = (p: { start: number; stop: number | null }, ts: number) => ts >= p.start && (p.stop === null || ts < p.stop) && ts < now;
let buffer: SdkEvent[] = [];
let totalEvents = 0;
const flush = () => {
  if (!buffer.length) return;
  buffer.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  const res = ingestBatch(db, { events: buffer }, undefined, now);
  totalEvents += res.accepted;
  buffer = [];
};

console.log(`Simulating ${USERS.toLocaleString()} users over ${SIM_DAYS} days...`);
for (let day = 0; day <= SIM_DAYS; day++) {
  const dayStart = SIM_START + day * DAY;
  const weekend = [0, 6].includes(new Date(dayStart).getUTCDay());
  for (let u = 0; u < USERS; u++) {
    const user = users[u];
    if (day < firstDay[u]) continue;
    const visits = rand() < user.visitRate * (weekend ? 1.25 : 1) ? (rand() < 0.25 ? 2 : 1) : 0;
    for (let v = 0; v < visits; v++) {
      const ts = dayStart + Math.floor(rand() * DAY);
      if (ts >= now) continue;
      const dims = { device: user.device, browser: user.browser, country: user.country };
      let convLift = 1;
      let aovLift = 1;
      let cartLift = 1;
      let loadMs = user.device === 'mobile' ? 1450 : 900;
      let pageMult = 1;

      // Checkout redesign: +18% per-visit purchase probability (diluted on 'ever purchased'), slightly faster.
      if (active(plan.checkout, ts)) {
        const a = assign(sdk(started.checkout), 'one-page-checkout', user.id, {});
        buffer.push({ type: 'exposure', userId: user.id, experiment: a.experimentKey, variant: a.variant, ts, dims });
        if (a.variant === 'one-page') {
          convLift *= 1.18;
          loadMs *= 0.98;
        }
      }
      // Free shipping (3 arms): €50 lifts conversion, €30 lifts more but shrinks baskets.
      if (active(plan.shipping, ts)) {
        const a = assign(sdk(started.shipping), 'free-shipping-banner', user.id, {});
        buffer.push({ type: 'exposure', userId: user.id, experiment: a.experimentKey, variant: a.variant, ts, dims });
        if (a.variant === 'over-50') {
          convLift *= 1.2;
          aovLift *= 1.03;
        } else if (a.variant === 'over-30') {
          convLift *= 1.24;
          aovLift *= 0.84;
        }
      }
      // Pricing table (layer, 50% coverage, Bayesian): small add-to-cart lift.
      if (active(plan.pricing, ts)) {
        const a = assign(sdk(started.pricing), 'pricing-page-layout', user.id, {});
        if (a.inExperiment) {
          buffer.push({ type: 'exposure', userId: user.id, experiment: a.experimentKey, variant: a.variant, ts, dims });
          if (a.variant === 'table') {
            cartLift *= 1.04;
            loadMs *= 1.03;
          }
        }
      }
      // Search ranking: an instrumentation bug drops exposures for Safari users in model-v2 (causes SRM).
      if (active(plan.search, ts)) {
        const a = assign(sdk(started.search), 'search-ranking-v2', user.id, {});
        const lost = a.variant === 'model-v2' && user.browser === 'safari' && rand() < 0.35;
        if (!lost) buffer.push({ type: 'exposure', userId: user.id, experiment: a.experimentKey, variant: a.variant, ts, dims });
        if (a.variant === 'model-v2') {
          convLift *= 1.03;
          pageMult = 1.15;
        }
      }

      const pages = 1 + Math.floor(gamma(1.5, 2) * pageMult);
      buffer.push({ type: 'track', userId: user.id, name: 'session', value: pages, ts });
      buffer.push({ type: 'track', userId: user.id, name: 'page_load', value: Math.round(loadMs * Math.exp(0.35 * normal())), ts });
      const t2 = Math.min(now - 1, ts + pages * 45_000);
      if (rand() < Math.min(0.95, user.buyPropensity * 3.2 * cartLift)) {
        buffer.push({ type: 'track', userId: user.id, name: 'add_to_cart', ts: t2 });
        if (rand() < Math.min(0.95, 0.42 * convLift)) {
          const value = Math.round(user.basketSize * aovLift * Math.exp(0.4 * normal()) * 100) / 100;
          buffer.push({ type: 'track', userId: user.id, name: 'purchase', value, ts: Math.min(now - 1, t2 + 120_000) });
        } else if (rand() < 0.08) {
          buffer.push({ type: 'track', userId: user.id, name: 'checkout_error', ts: Math.min(now - 1, t2 + 60_000) });
        }
      }
    }
  }
  if (buffer.length > 20_000) flush();
}
flush();
console.log(`Ingested ${totalEvents.toLocaleString()} events and exposures.`);

/* ----------------------------------------------------- power analysis plans */
function setPlan(e: Experiment, metricKey: string, mde: number) {
  const m = metrics[metricKey];
  const b = metricBaseline(db, m, 14, { now: e.startedAt! });
  const kind = m.type === 'conversion' ? 'proportion' : 'mean';
  const n = sampleSizePerVariant({ kind, baseline: b.value, stdDev: b.stdDev ?? undefined, mde, alpha: e.stats.alpha, power: e.stats.power, variants: e.variants.length, sequential: e.stats.engine === 'frequentist' && e.stats.sequential });
  const fresh = repo.getExperiment(db, e.id)!;
  return repo.saveExperiment(db, {
    ...fresh,
    stats: { ...fresh.stats, mde, plannedUsersPerVariant: Number.isFinite(n) ? n : null },
    planning: { baseline: b.value, baselineStdDev: b.stdDev, dailyUsers: Math.round(b.usersPerDay) },
  });
}
started.checkout = setPlan(started.checkout, 'checkout-conversion', 0.1);
started.shipping = setPlan(started.shipping, 'checkout-conversion', 0.12);
started.pricing = setPlan(started.pricing, 'add-to-cart', 0.05);
started.search = setPlan(started.search, 'revenue-per-user', 0.06);
setPlan(draft, 'checkout-conversion', 0.1);

/* --------------------------------------------- snapshots (trend over time) */
const metricMap = new Map(repo.listMetrics(db).map((m) => [m.id, m]));
function backfill(e: Experiment, until: number) {
  for (let t = e.startedAt! + DAY; t < until; t += DAY) repo.saveSnapshot(db, analyzeExperiment(db, e, metricMap, { asOf: t, now: t }));
}
console.log('Computing daily result snapshots...');
backfill(started.checkout, now);
backfill(started.pricing, now);
backfill(started.search, now);
for (const e of [started.checkout, started.pricing, started.search]) repo.saveSnapshot(db, analyzeExperiment(db, repo.getExperiment(db, e.id)!, metricMap, { now }));

// The shipping test finished: record the decision the team took.
backfill(started.shipping, plan.shipping.stop);
const shippingExp = repo.getExperiment(db, started.shipping.id)!;
const final = analyzeExperiment(db, shippingExp, metricMap, { asOf: plan.shipping.stop, now: plan.shipping.stop });
const shipVariant = final.decision.verdict === 'ship' ? final.decision.variantKey : null;
console.log(`free-shipping-banner final recommendation: ${final.decision.headline}`);
stopExperiment(
  db,
  shippingExp,
  {
    outcome: shipVariant ? 'shipped' : 'kept_control',
    variantKey: shipVariant,
    rationale: shipVariant
      ? 'Shipped the €50 threshold: it lifted checkout conversion with no guardrail regressions. The €30 threshold converted slightly more users but cut average order value, so it was excluded by the guardrail.'
      : 'No variant improved revenue per user enough to justify the shipping cost.',
    rollout: true,
  },
  final,
  plan.shipping.stop,
);

repo.setSetting(db, 'demo_seeded_at', String(now));
db.close();
console.log(`Done. Demo data written to ${config.databasePath}`);
