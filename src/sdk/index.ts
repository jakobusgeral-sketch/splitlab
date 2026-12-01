/**
 * Splitlab JavaScript SDK (browser and Node.js).
 *
 *   const client = new SplitlabClient({ apiHost: 'https://ab.example.com', clientKey: 'sdk_...' });
 *   await client.init();
 *   const user = client.user('user-123', { country: 'PT', plan: 'pro' });
 *   if (user.getVariant('checkout-button') === 'treatment') { ... }
 *   user.track('purchase', 49.9);
 *
 * Assignment happens locally (no network round trip per decision) using the
 * same deterministic hashing as the server. Exposures are logged only when
 * the user is actually part of the experiment, and only when the application
 * asks for the variant: log exposures where the variant is rendered.
 */
import { assign } from '../shared/assign';
import type { Assignment, Attributes, SdkConfig, SdkEvent } from '../shared/types';

export type { Assignment, Attributes, SdkConfig } from '../shared/types';

export interface SplitlabOptions {
  /** Base URL of the Splitlab server, e.g. "https://ab.example.com" ("" = same origin). */
  apiHost: string;
  /** Public SDK client key (Integration page in the dashboard). */
  clientKey: string;
  /** Pre-fetched configuration (server-side rendering, tests). Skips the initial fetch. */
  config?: SdkConfig;
  /** Re-fetch the configuration every N ms. Default: 60s in Node, never in browsers. */
  refreshInterval?: number;
  /** Max time to wait for the configuration before serving fallbacks (ms). Default 3000. */
  timeout?: number;
  /** Send queued events after this many ms. Default 2000. */
  flushInterval?: number;
  /** ...or as soon as this many events are queued. Default 20. */
  flushAt?: number;
  /** User attribute names to attach to exposures as breakdown dimensions. */
  dimensions?: string[];
  /** Capture coarse `device` and `browser` dimensions automatically in browsers. Default true. */
  autoDimensions?: boolean;
  /** QA overrides { experimentKey: variantKey }. Browsers also read ?splitlab=exp:variant,exp2:variant. Never logged. */
  forcedVariations?: Record<string, string>;
  /** Called for every assignment that logs an exposure (e.g. forward to your analytics tool). */
  onExposure?: (assignment: Assignment, userId: string) => void;
  /** Custom fetch implementation. */
  fetch?: typeof fetch;
  debug?: boolean;
}

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
const MAX_QUEUE = 2000;
const ANON_KEY = 'splitlab_uid';

function storageGet(key: string): string | null {
  try {
    return isBrowser ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    if (isBrowser) window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable (private mode, quota) */
  }
}

function randomId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Stable anonymous id for browsers (localStorage + first-party cookie). */
export function anonymousId(): string {
  if (!isBrowser) return randomId();
  let id = storageGet(ANON_KEY);
  if (!id) {
    const m = document.cookie.match(new RegExp(`(?:^|; )${ANON_KEY}=([^;]+)`));
    id = m ? decodeURIComponent(m[1]) : randomId();
  }
  storageSet(ANON_KEY, id);
  try {
    document.cookie = `${ANON_KEY}=${encodeURIComponent(id)}; path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax`;
  } catch {
    /* ignore */
  }
  return id;
}

function browserDimensions(): Record<string, string> {
  if (!isBrowser || typeof navigator === 'undefined') return {};
  const ua = navigator.userAgent || '';
  const device = /iPad|Tablet/i.test(ua) ? 'tablet' : /Mobi|Android|iPhone/i.test(ua) ? 'mobile' : 'desktop';
  const browser = /Edg\//.test(ua) ? 'edge' : /Firefox\//.test(ua) ? 'firefox' : /Chrome\//.test(ua) ? 'chrome' : /Safari\//.test(ua) ? 'safari' : 'other';
  return { device, browser };
}

function urlOverrides(): Record<string, string> {
  if (!isBrowser) return {};
  try {
    const raw = new URLSearchParams(window.location.search).get('splitlab');
    if (!raw) return {};
    const out: Record<string, string> = {};
    for (const pair of raw.split(',')) {
      const [exp, variant] = pair.split(':');
      if (exp && variant) out[exp.trim()] = variant.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export class SplitlabClient {
  private opts: Required<Pick<SplitlabOptions, 'timeout' | 'flushInterval' | 'flushAt' | 'autoDimensions'>> & SplitlabOptions;
  private config: SdkConfig | null = null;
  private queue: SdkEvent[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private exposed = new Set<string>();
  private initPromise: Promise<void> | null = null;
  private forced: Record<string, string>;
  private autoDims: Record<string, string>;
  private sendChain: Promise<void> = Promise.resolve();
  private closed = false;
  private retryDelay = 1000;

  constructor(options: SplitlabOptions) {
    this.opts = { timeout: 3000, flushInterval: 2000, flushAt: 20, autoDimensions: true, ...options };
    this.opts.apiHost = (this.opts.apiHost ?? '').replace(/\/+$/, '');
    this.forced = { ...(options.forcedVariations ?? {}), ...urlOverrides() };
    this.autoDims = this.opts.autoDimensions ? browserDimensions() : {};
    if (options.config) this.config = options.config;
    if (isBrowser) {
      const onHide = () => this.flushBeacon();
      window.addEventListener('pagehide', onHide);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') onHide();
      });
    }
  }

  private log(...args: unknown[]) {
    if (this.opts.debug) console.log('[splitlab]', ...args);
  }

  private get fetchImpl(): typeof fetch {
    return this.opts.fetch ?? fetch.bind(globalThis);
  }

  private get cacheKey() {
    return `splitlab_config_${this.opts.clientKey}`;
  }

  /** True once a configuration (fresh or cached) is available. */
  get ready(): boolean {
    return this.config !== null;
  }

  /** Fetch the experiment configuration. Resolves even on failure (fallbacks are served). */
  init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    if (!this.config && isBrowser) {
      const cached = storageGet(this.cacheKey);
      if (cached) {
        try {
          this.config = JSON.parse(cached);
        } catch {
          /* ignore */
        }
      }
    }
    this.initPromise = this.opts.config ? Promise.resolve() : this.refresh();
    const interval = this.opts.refreshInterval ?? (isBrowser ? 0 : 60_000);
    if (interval > 0) {
      this.refreshTimer = setInterval(() => void this.refresh(), interval);
      (this.refreshTimer as { unref?: () => void }).unref?.();
    }
    return this.initPromise;
  }

  /** Re-fetch the configuration now. */
  async refresh(): Promise<void> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => controller?.abort(), this.opts.timeout);
    try {
      const res = await this.fetchImpl(`${this.opts.apiHost}/api/sdk/config?clientKey=${encodeURIComponent(this.opts.clientKey)}`, {
        signal: controller?.signal,
      });
      if (!res.ok) throw new Error(`config request failed: ${res.status}`);
      const cfg = (await res.json()) as SdkConfig;
      this.config = cfg;
      storageSet(this.cacheKey, JSON.stringify(cfg));
      this.log('config loaded', cfg.version, cfg.experiments.length, 'experiments');
    } catch (err) {
      this.log('config unavailable, serving fallbacks', err);
    } finally {
      clearTimeout(timer);
    }
  }

  getConfig(): SdkConfig | null {
    return this.config;
  }

  /** A user context. In browsers, omit the id to use a persistent anonymous id. */
  user(userId?: string | null, attributes: Attributes = {}): SplitlabUser {
    return new SplitlabUser(this, userId ?? anonymousId(), attributes);
  }

  /** @internal */
  assignFor(userId: string, attributes: Attributes, experimentKey: string, fallback: string): Assignment {
    const exp = this.config?.experiments.find((e) => e.key === experimentKey);
    return assign(exp, experimentKey, userId, attributes, { forcedVariant: this.forced[experimentKey] ?? null, fallbackVariant: fallback });
  }

  /** @internal */
  logExposure(a: Assignment, userId: string, attributes: Attributes): void {
    if (!a.inExperiment) return;
    const dedupeKey = `${userId}|${a.experimentKey}|${a.variant}`;
    if (this.exposed.has(dedupeKey)) return;
    this.exposed.add(dedupeKey);
    const dims: Record<string, string | number | boolean> = { ...this.autoDims };
    for (const name of this.opts.dimensions ?? []) {
      const v = attributes[name];
      if (v !== undefined && v !== null) dims[name] = v;
    }
    this.enqueue({ type: 'exposure', userId, experiment: a.experimentKey, variant: a.variant, ts: Date.now(), dims });
    this.opts.onExposure?.(a, userId);
  }

  /** Track an event for a user (conversion, revenue, error...). */
  track(userId: string, name: string, value?: number, properties?: Record<string, unknown>): void {
    this.enqueue({ type: 'track', userId, name, ts: Date.now(), ...(value !== undefined ? { value } : {}), ...(properties ? { properties } : {}) });
  }

  private enqueue(e: SdkEvent) {
    if (this.queue.length >= MAX_QUEUE) this.queue.shift();
    this.queue.push(e);
    if (this.queue.length >= this.opts.flushAt) void this.flush();
    else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, this.opts.flushInterval);
      (this.flushTimer as { unref?: () => void }).unref?.();
    }
  }

  /** Send queued events now. Sends are serialized; the promise settles when the queue is drained or a send fails. */
  flush(): Promise<void> {
    this.sendChain = this.sendChain.then(() => this.drain()).catch(() => {});
    return this.sendChain;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      if (!(await this.sendBatch())) return;
    }
  }

  /** Send one batch; returns false (and schedules a retry) on network/server errors. */
  private async sendBatch(): Promise<boolean> {
    const batch = this.queue.splice(0, 500);
    try {
      const res = await this.fetchImpl(`${this.opts.apiHost}/api/sdk/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey: this.opts.clientKey, sentAt: Date.now(), events: batch }),
        keepalive: isBrowser,
      });
      if (res.status >= 500) throw new Error(`events request failed: ${res.status}`);
      this.retryDelay = 1000;
      // 4xx: the batch is invalid and retrying would not help; drop it.
      if (!res.ok) this.log('events rejected', res.status, await res.text().catch(() => ''));
      return true;
    } catch (err) {
      this.queue.unshift(...batch.slice(0, Math.max(0, MAX_QUEUE - this.queue.length)));
      this.log('flush failed, will retry', err);
      if (!this.closed && !this.flushTimer) {
        const delay = this.retryDelay;
        this.retryDelay = Math.min(60_000, this.retryDelay * 2);
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          void this.flush();
        }, delay);
        (this.flushTimer as { unref?: () => void }).unref?.();
      }
      return false;
    }
  }

  /** Best-effort delivery when the page is being hidden or unloaded. */
  private flushBeacon() {
    if (!isBrowser || this.queue.length === 0 || typeof navigator.sendBeacon !== 'function') return;
    const batch = this.queue.splice(0, 500);
    const body = JSON.stringify({ clientKey: this.opts.clientKey, sentAt: Date.now(), events: batch });
    const ok = navigator.sendBeacon(`${this.opts.apiHost}/api/sdk/events`, new Blob([body], { type: 'text/plain' }));
    if (!ok) this.queue.unshift(...batch);
  }

  /** Flush remaining events and stop background timers (call on server shutdown). */
  async close(): Promise<void> {
    this.closed = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    await this.flush();
  }
}

export class SplitlabUser {
  constructor(
    private client: SplitlabClient,
    public readonly userId: string,
    private attributes: Attributes,
  ) {}

  setAttributes(attributes: Attributes): this {
    this.attributes = { ...this.attributes, ...attributes };
    return this;
  }

  /** Variant to render; logs an exposure when the user is in the experiment. */
  getVariant(experimentKey: string, fallback = 'control'): string {
    return this.getAssignment(experimentKey, fallback).variant;
  }

  /** Full assignment details; logs an exposure when the user is in the experiment. */
  getAssignment(experimentKey: string, fallback = 'control'): Assignment {
    const a = this.client.assignFor(this.userId, this.attributes, experimentKey, fallback);
    this.client.logExposure(a, this.userId, this.attributes);
    return a;
  }

  /** Assignment without logging an exposure (e.g. to prefetch assets). */
  peek(experimentKey: string, fallback = 'control'): Assignment {
    return this.client.assignFor(this.userId, this.attributes, experimentKey, fallback);
  }

  track(name: string, value?: number, properties?: Record<string, unknown>): void {
    this.client.track(this.userId, name, value, properties);
  }
}

export default SplitlabClient;
