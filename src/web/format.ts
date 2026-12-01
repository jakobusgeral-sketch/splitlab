import type { MetricType } from '../shared/models';

const nf = (digits: number) => new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });

export function fmtInt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  return Math.round(n).toLocaleString('en-US');
}

export function fmtCompact(n: number): string {
  if (!Number.isFinite(n)) return '–';
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

export function fmtPct(x: number | null | undefined, digits = 1): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '–';
  return `${nf(digits).format(x * 100)}%`;
}

export function fmtSignedPct(x: number | null | undefined, digits = 1): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '–';
  const s = nf(digits).format(Math.abs(x) * 100);
  if (s === nf(digits).format(0)) return `${s}%`;
  return `${x >= 0 ? '+' : '−'}${s}%`;
}

/** Probability as a percentage that never claims certainty: "> 99.9%" / "< 0.1%". */
export function fmtProb(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return '–';
  if (p > 0.999) return '> 99.9%';
  if (p < 0.001) return '< 0.1%';
  return fmtPct(p, p > 0.99 || p < 0.01 ? 1 : 0);
}

/** Confidence level without misleading rounding: 95%, 97.5%, 98.33%. */
export function fmtLevel(level: number): string {
  const pct = level * 100;
  for (const d of [0, 1, 2]) if (Math.abs(+pct.toFixed(d) - pct) < 1e-9) return `${pct.toFixed(d)}%`;
  return `${pct.toFixed(2)}%`;
}

export function fmtNumber(x: number | null | undefined, digits = 2): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '–';
  return nf(digits).format(x);
}

/** Format a metric value according to its type. */
export function fmtMetric(x: number, type: MetricType): string {
  if (type === 'conversion') return fmtPct(x, 2);
  if (Math.abs(x) >= 1000) return fmtNumber(x, 0);
  return fmtNumber(x, 2);
}

export function fmtP(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return '–';
  if (p < 0.0001) return '<0.0001';
  if (p >= 0.9999) return '1.000';
  return p.toFixed(4);
}

export function fmtDate(ts: number | null | undefined, withTime = false): string {
  if (!ts) return '–';
  return new Date(ts).toLocaleString('en-GB', withTime ? { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

export function fmtAgo(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function fmtDays(d: number): string {
  if (!Number.isFinite(d)) return '–';
  return `${d.toFixed(d < 10 ? 1 : 0)} days`;
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** CSS color variable for a variant by its index (0 = control). */
export function variantColor(index: number): string {
  if (index === 0) return 'var(--series-control)';
  return `var(--series-${((index - 1) % 8) + 1})`;
}
