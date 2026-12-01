/**
 * Charts: hand-built SVG following the dataviz method (thin marks, hairline
 * recessive axes, crosshair + tooltip, legends for ≥2 series, direct labels,
 * a table twin for every chart, colors by role from CSS tokens).
 */
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { TimeseriesPoint } from '../../shared/models';
import { fmtDate, fmtInt, fmtPct, fmtSignedPct } from '../format';

/* --------------------------------------------------------------- helpers */

export function useWidth<T extends HTMLElement>(fallback = 600): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth || fallback);
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(120, Math.floor(entry.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fallback]);
  return [ref, width];
}

/** "Nice" round tick values covering [min, max]. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) {
    const d = Math.abs(min) || 1;
    min -= d / 2;
    max += d / 2;
  }
  const span = max - min;
  const step0 = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(step0));
  const norm = step0 / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
  const start = Math.ceil(min / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = start; v <= max + step * 1e-9; v += step) ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return ticks;
}

function niceDomain(min: number, max: number, count = 5): [number, number] {
  const t = niceTicks(min, max, count);
  if (t.length < 2) return [min, max];
  const step = t[1] - t[0];
  return [Math.min(t[0], Math.floor(min / step) * step), Math.max(t[t.length - 1], Math.ceil(max / step) * step)];
}

const linear = (d0: number, d1: number, r0: number, r1: number) => (v: number) => (d1 === d0 ? (r0 + r1) / 2 : r0 + ((v - d0) / (d1 - d0)) * (r1 - r0));

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/* ------------------------------------------------------ CI interval mark */

export type IntervalTone = 'good' | 'bad' | 'neutral';
const toneColor: Record<IntervalTone, string> = { good: 'var(--good)', bad: 'var(--bad)', neutral: 'var(--neutral-mark)' };

/** Shared domain for a column of intervals (always includes 0). */
export function intervalDomain(intervals: { lower: number; upper: number }[]): [number, number] {
  const vals = intervals.flatMap((i) => [i.lower, i.upper]).filter(Number.isFinite);
  if (!vals.length) return [-0.1, 0.1];
  const lo = Math.min(0, ...vals);
  const hi = Math.max(0, ...vals);
  const pad = (hi - lo) * 0.08 || 0.05;
  return [lo - pad, hi + pad];
}

/** Axis shown in a table header above a column of interval marks. */
export function IntervalAxis({ domain }: { domain: [number, number] }) {
  const [ref, width] = useWidth<HTMLDivElement>(220);
  const x = linear(domain[0], domain[1], 6, width - 6);
  const ticks = niceTicks(domain[0], domain[1], width < 260 ? 3 : 4).filter((t) => t >= domain[0] && t <= domain[1]);
  return (
    <div ref={ref} className="chart" style={{ height: 16 }}>
      <svg width={width} height={16} role="presentation">
        {ticks.map((t) => (
          <text key={t} x={x(t)} y={12} textAnchor="middle" className="tick-label" style={{ fontWeight: t === 0 ? 650 : 400 }}>
            {t === 0 ? '0' : fmtSignedPct(t, Math.abs(t) < 0.1 ? 1 : 0)}
          </text>
        ))}
      </svg>
    </div>
  );
}

/** Confidence interval as a thin rounded bar with the point estimate dot, on a shared domain. */
export function IntervalMark({ lower, upper, estimate, domain, tone, label }: { lower: number; upper: number; estimate: number; domain: [number, number]; tone: IntervalTone; label: string }) {
  const [ref, width] = useWidth<HTMLDivElement>(220);
  const h = 26;
  const x = linear(domain[0], domain[1], 6, width - 6);
  const valid = Number.isFinite(lower) && Number.isFinite(upper);
  const x0 = clamp(x(lower), 2, width - 2);
  const x1 = clamp(x(upper), 2, width - 2);
  const color = toneColor[tone];
  return (
    <div ref={ref} className="chart" style={{ height: h }} role="img" aria-label={label}>
      <svg width={width} height={h}>
        <title>{label}</title>
        <line x1={x(0)} x2={x(0)} y1={1} y2={h - 1} stroke="var(--axis)" strokeWidth={1} />
        {valid ? (
          <>
            <rect x={Math.min(x0, x1)} y={h / 2 - 3} width={Math.max(2, Math.abs(x1 - x0))} height={6} rx={3} fill={color} opacity={tone === 'neutral' ? 0.55 : 0.8} />
            <circle cx={clamp(x(estimate), 4, width - 4)} cy={h / 2} r={5} fill={color} stroke="var(--surface)" strokeWidth={2} />
          </>
        ) : (
          <text x={x(0) + 6} y={h / 2 + 4}>
            not enough data
          </text>
        )}
      </svg>
    </div>
  );
}

/* ------------------------------------------------------------- tooltip */

interface TooltipRow {
  color: string;
  value: string;
  name: string;
  detail?: string;
}

function ChartTooltip({ x, y, containerWidth, title, rows }: { x: number; y: number; containerWidth: number; title: string; rows: TooltipRow[] }) {
  const tw = 250;
  const left = x + 14 + tw > containerWidth ? Math.max(0, x - 14 - tw) : x + 14;
  return (
    <div className="tooltip" style={{ left, top: Math.max(0, y - 10), width: tw }}>
      <div className="tt-title">{title}</div>
      {rows.map((r, i) => (
        <div key={i}>
          <div className="tt-row">
            <span className="tt-key" style={{ background: r.color }} />
            <span className="tt-value">{r.value}</span>
            <span className="tt-name">{r.name}</span>
          </div>
          {r.detail && (
            <div className="subtle" style={{ paddingLeft: 19, fontSize: 11.5 }}>
              {r.detail}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/* --------------------------------------------------------- trend chart */

export interface TrendSeries {
  key: string;
  name: string;
  color: string;
}

/**
 * Cumulative relative lift vs control over time, one line per treatment with
 * its confidence band (10% wash), a zero baseline, crosshair and tooltip.
 */
export function TrendChart({ points, series, height = 260 }: { points: TimeseriesPoint[]; series: TrendSeries[]; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>(700);
  const [hover, setHover] = useState<number | null>(null);
  const margin = { top: 14, right: series.length <= 4 && width > 520 ? 170 : 16, bottom: 28, left: 52 };
  const w = Math.max(10, width - margin.left - margin.right);
  const h = height - margin.top - margin.bottom;

  const model = useMemo(() => {
    const t0 = points[0]?.asOf ?? 0;
    const t1 = points[points.length - 1]?.asOf ?? 1;
    // y-domain: all estimates, plus bands from the later 60% (early sequential bands are very wide and get clipped).
    const later = points.slice(Math.floor(points.length * 0.4));
    const vals: number[] = [0];
    for (const p of points) for (const v of p.variants) if (v.lift !== null && Number.isFinite(v.lift)) vals.push(v.lift);
    for (const p of later)
      for (const v of p.variants) {
        if (v.lower !== null && Number.isFinite(v.lower)) vals.push(v.lower);
        if (v.upper !== null && Number.isFinite(v.upper)) vals.push(v.upper);
      }
    const [y0, y1] = niceDomain(Math.min(...vals), Math.max(...vals), 5);
    return { t0, t1, y0, y1 };
  }, [points]);

  const x = linear(model.t0, model.t1, 0, w);
  const y = linear(model.y0, model.y1, h, 0);
  const yTicks = niceTicks(model.y0, model.y1, 5);
  const xTickIdx = useMemo(() => {
    const n = points.length;
    const want = Math.max(2, Math.min(n, Math.floor(w / 110)));
    const idx = new Set<number>();
    for (let i = 0; i < want; i++) idx.add(Math.round((i * (n - 1)) / Math.max(1, want - 1)));
    return [...idx];
  }, [points.length, w]);

  const lineFor = (key: string) => {
    let d = '';
    points.forEach((p, i) => {
      const v = p.variants.find((vv) => vv.key === key);
      if (!v || v.lift === null || !Number.isFinite(v.lift)) return;
      d += `${d ? 'L' : 'M'}${x(p.asOf).toFixed(1)},${y(v.lift).toFixed(1)}`;
      void i;
    });
    return d;
  };
  const bandFor = (key: string) => {
    const upper: string[] = [];
    const lower: string[] = [];
    for (const p of points) {
      const v = p.variants.find((vv) => vv.key === key);
      if (!v || v.lower === null || v.upper === null || !Number.isFinite(v.lower) || !Number.isFinite(v.upper)) continue;
      upper.push(`${x(p.asOf).toFixed(1)},${y(v.upper).toFixed(1)}`);
      lower.unshift(`${x(p.asOf).toFixed(1)},${y(v.lower).toFixed(1)}`);
    }
    return upper.length > 1 ? `M${upper.join('L')}L${lower.join('L')}Z` : '';
  };

  const last = points[points.length - 1];
  const endLabels = series
    .map((s) => {
      const v = last?.variants.find((vv) => vv.key === s.key);
      return v && v.lift !== null ? { ...s, y: y(v.lift), lift: v.lift } : null;
    })
    .filter((l): l is NonNullable<typeof l> => l !== null)
    .sort((a, b) => a.y - b.y);
  const labelsCollide = endLabels.some((l, i) => i > 0 && l.y - endLabels[i - 1].y < 16);
  const showEndLabels = margin.right > 20 && !labelsCollide;

  const onMove = (e: PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    let best = 0;
    let bestD = Infinity;
    points.forEach((p, i) => {
      const d = Math.abs(x(p.asOf) - px);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    setHover(best);
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (e.key === 'ArrowRight') setHover((h0) => Math.min(points.length - 1, (h0 ?? -1) + 1));
    else if (e.key === 'ArrowLeft') setHover((h0) => Math.max(0, (h0 ?? points.length) - 1));
    else if (e.key === 'Escape') setHover(null);
  };

  const hp = hover !== null ? points[hover] : null;
  const clipId = useMemo(() => `clip-${Math.random().toString(36).slice(2)}`, []);

  return (
    <div className="stack" style={{ gap: 10 }}>
      {series.length >= 2 && (
        <div className="legend" aria-hidden="true">
          {series.map((s) => (
            <span key={s.key} className="legend-item">
              <span className="legend-line" style={{ background: s.color }} />
              {s.name}
            </span>
          ))}
        </div>
      )}
      <div ref={ref} className="chart" style={{ height }}>
        <svg
          width={width}
          height={height}
          tabIndex={0}
          role="img"
          aria-label={`Cumulative lift over time for ${series.map((s) => s.name).join(', ')}. Use arrow keys to inspect points.`}
          onKeyDown={onKey}
          onBlur={() => setHover(null)}
        >
          <defs>
            <clipPath id={clipId}>
              <rect x={0} y={0} width={w} height={h} />
            </clipPath>
          </defs>
          <g transform={`translate(${margin.left},${margin.top})`}>
            {yTicks.map((t) => (
              <g key={t}>
                <line x1={0} x2={w} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'var(--axis)' : 'var(--grid)'} strokeWidth={1} />
                <text x={-8} y={y(t) + 4} textAnchor="end" className="tick-label">
                  {t === 0 ? '0%' : fmtSignedPct(t, Math.abs(model.y1 - model.y0) < 0.2 ? 1 : 0)}
                </text>
              </g>
            ))}
            {xTickIdx.map((i) => (
              <text key={i} x={x(points[i].asOf)} y={h + 19} textAnchor={i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'} className="tick-label">
                {new Date(points[i].asOf).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
              </text>
            ))}
            <g clipPath={`url(#${clipId})`}>
              {series.map((s) => (
                <path key={`band-${s.key}`} d={bandFor(s.key)} fill={s.color} opacity={0.1} />
              ))}
              {series.map((s) => (
                <path key={`line-${s.key}`} d={lineFor(s.key)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              ))}
            </g>
            {endLabels.map((l) => (
              <circle key={`end-${l.key}`} cx={w} cy={l.y} r={4} fill={l.color} stroke="var(--surface)" strokeWidth={2} />
            ))}
            {showEndLabels &&
              endLabels.map((l) => (
                <text key={`lbl-${l.key}`} x={w + 10} y={l.y + 4} style={{ fill: 'var(--text)' }}>
                  <tspan style={{ fontWeight: 650 }}>{fmtSignedPct(l.lift)}</tspan>
                  <tspan dx={6} style={{ fill: 'var(--text-2)' }}>
                    {l.name.length > 18 ? `${l.name.slice(0, 17)}…` : l.name}
                  </tspan>
                </text>
              ))}
            {hp && (
              <g pointerEvents="none">
                <line x1={x(hp.asOf)} x2={x(hp.asOf)} y1={0} y2={h} stroke="var(--text-3)" strokeWidth={1} />
                {series.map((s) => {
                  const v = hp.variants.find((vv) => vv.key === s.key);
                  return v && v.lift !== null ? <circle key={s.key} cx={x(hp.asOf)} cy={clamp(y(v.lift), 0, h)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth={2} /> : null;
                })}
              </g>
            )}
            <rect x={0} y={0} width={w} height={h} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
          </g>
        </svg>
        {hp && (
          <ChartTooltip
            x={margin.left + x(hp.asOf)}
            y={margin.top}
            containerWidth={width}
            title={`${fmtDate(hp.asOf, true)} · ${fmtInt(hp.users)} users`}
            rows={series.map((s) => {
              const v = hp.variants.find((vv) => vv.key === s.key);
              return {
                color: s.color,
                value: fmtSignedPct(v?.lift ?? null),
                name: s.name,
                detail: v && v.lower !== null && v.upper !== null ? `CI ${fmtSignedPct(v.lower)} to ${fmtSignedPct(v.upper)}` : undefined,
              };
            })}
          />
        )}
      </div>
    </div>
  );
}

/* --------------------------------------------------------- power curve */

export interface PowerPoint {
  days: number;
  mde: number;
  usersPerVariant: number;
}

/** Detectable effect (relative MDE) as a function of run time. Single series. */
export function PowerCurve({ data, targetMde, height = 220 }: { data: PowerPoint[]; targetMde: number | null; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>(600);
  const [hover, setHover] = useState<number | null>(null);
  const margin = { top: 12, right: 16, bottom: 30, left: 52 };
  const w = Math.max(10, width - margin.left - margin.right);
  const h = height - margin.top - margin.bottom;
  const finite = data.filter((d) => Number.isFinite(d.mde));
  const dMax = data.length ? data[data.length - 1].days : 1;
  const cap = Math.max((targetMde ?? 0) * 3, finite.length ? finite[Math.min(finite.length - 1, Math.floor(finite.length / 4))].mde : 0.2);
  const [, y1] = niceDomain(0, cap, 4);
  const x = linear(1, dMax, 0, w);
  const y = linear(0, y1, h, 0);
  const yTicks = niceTicks(0, y1, 4);
  const xTicks = niceTicks(1, dMax, Math.max(2, Math.floor(w / 80))).filter((t) => t >= 1 && Number.isInteger(t));
  const path = finite.map((d, i) => `${i ? 'L' : 'M'}${x(d.days).toFixed(1)},${y(Math.min(d.mde, y1 * 1.5)).toFixed(1)}`).join('');
  const crossing = targetMde ? data.find((d) => d.mde <= targetMde) : undefined;
  const clipId = useMemo(() => `pclip-${Math.random().toString(36).slice(2)}`, []);
  const hp = hover !== null ? data[hover] : null;

  const onMove = (e: PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const day = Math.round(1 + ((e.clientX - rect.left) / w) * (dMax - 1));
    setHover(clamp(day - 1, 0, data.length - 1));
  };

  return (
    <div ref={ref} className="chart" style={{ height }}>
      <svg width={width} height={height} role="img" aria-label="Detectable effect by number of days the test runs">
        <defs>
          <clipPath id={clipId}>
            <rect x={0} y={0} width={w} height={h} />
          </clipPath>
        </defs>
        <g transform={`translate(${margin.left},${margin.top})`}>
          {yTicks.map((t) => (
            <g key={t}>
              <line x1={0} x2={w} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'var(--axis)' : 'var(--grid)'} />
              <text x={-8} y={y(t) + 4} textAnchor="end" className="tick-label">
                {fmtPct(t, y1 < 0.1 ? 1 : 0)}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t} x={x(t)} y={h + 19} textAnchor="middle" className="tick-label">
              {t}d
            </text>
          ))}
          {targetMde !== null && targetMde <= y1 && (
            <g>
              <line x1={0} x2={w} y1={y(targetMde)} y2={y(targetMde)} stroke="var(--text-3)" strokeWidth={1} />
              <text x={w - 4} y={y(targetMde) - 6} textAnchor="end">
                Target MDE {fmtPct(targetMde, 1)}
              </text>
            </g>
          )}
          <g clipPath={`url(#${clipId})`}>
            <path d={path} fill="none" stroke="var(--series-1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          </g>
          {crossing && (
            <g>
              <circle cx={x(crossing.days)} cy={y(crossing.mde)} r={4.5} fill="var(--series-1)" stroke="var(--surface)" strokeWidth={2} />
              <text x={x(crossing.days) + 8} y={y(crossing.mde) + 16} style={{ fill: 'var(--text)', fontWeight: 600 }}>
                {crossing.days} days
              </text>
            </g>
          )}
          {hp && Number.isFinite(hp.mde) && (
            <g pointerEvents="none">
              <line x1={x(hp.days)} x2={x(hp.days)} y1={0} y2={h} stroke="var(--text-3)" />
              <circle cx={x(hp.days)} cy={clamp(y(hp.mde), 0, h)} r={4} fill="var(--series-1)" stroke="var(--surface)" strokeWidth={2} />
            </g>
          )}
          <rect x={0} y={0} width={w} height={h} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
        </g>
      </svg>
      {hp && (
        <ChartTooltip
          x={margin.left + x(hp.days)}
          y={margin.top}
          containerWidth={width}
          title={`After ${hp.days} day${hp.days === 1 ? '' : 's'}`}
          rows={[{ color: 'var(--series-1)', value: Number.isFinite(hp.mde) ? `±${fmtPct(hp.mde, 1)}` : 'n/a', name: 'detectable effect', detail: `${fmtInt(hp.usersPerVariant)} users per variant` }]}
        />
      )}
    </div>
  );
}

/* --------------------------------------------------------------- meters */

export function Meter({ value, label }: { value: number; label: string }) {
  const pct = clamp(value, 0, 1) * 100;
  return (
    <div className="meter" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
      <div style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Observed vs expected traffic share per variant (meter list with an expected-share marker). */
export function TrafficSplit({ rows }: { rows: { key: string; name: string; color: string; users: number; observed: number; expected: number }[] }) {
  const max = Math.max(0.0001, ...rows.flatMap((r) => [r.observed, r.expected])) * 1.15;
  return (
    <div>
      {rows.map((r) => (
        <div key={r.key} className="traffic-row">
          <span className="variant-key">
            <span className="variant-swatch" style={{ background: r.color }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
          </span>
          <div className="traffic-bar" role="img" aria-label={`${r.name}: ${fmtPct(r.observed)} observed, ${fmtPct(r.expected)} expected`}>
            <div className="fill" style={{ width: `${(r.observed / max) * 100}%`, background: r.color }} />
            <div className="expected" style={{ left: `${(r.expected / max) * 100}%` }} title={`Expected ${fmtPct(r.expected)}`} />
          </div>
          <span className="num small" style={{ textAlign: 'right' }}>
            <strong>{fmtPct(r.observed)}</strong> <span className="subtle">/ {fmtPct(r.expected, 0)} exp.</span>
            <br />
            <span className="subtle">{fmtInt(r.users)} users</span>
          </span>
        </div>
      ))}
    </div>
  );
}
