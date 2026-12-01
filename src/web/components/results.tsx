import { useMemo, useState } from 'react';
import type { BreakdownRow, Experiment, ExperimentResults, HealthCheck, MetricResult, MetricVariantResult } from '../../shared/models';
import type { Decision } from '../../stats';
import { useApi } from '../api';
import { fmtInt, fmtLevel, fmtMetric, fmtNumber, fmtP, fmtPct, fmtProb, fmtSignedPct, variantColor } from '../format';
import { IntervalAxis, IntervalMark, intervalDomain, type IntervalTone } from './charts';
import { Callout, Card, ErrorCallout, Icon, OutcomeBadge, type IconName, verdictMeta } from './ui';

/* ------------------------------------------------------------- decision */

export function DecisionBanner({ decision }: { decision: Decision }) {
  const meta = verdictMeta[decision.verdict];
  return (
    <section className={`decision ${meta.tone}`} aria-live="polite">
      <div className="icon-wrap">
        <Icon name={meta.icon} size={22} />
      </div>
      <div>
        <div className="section-title" style={{ marginBottom: 4 }}>
          Recommendation
        </div>
        <h2>{decision.headline}</h2>
        <ul>
          {decision.reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/* --------------------------------------------------------------- health */

const healthIcon: Record<HealthCheck['status'], { icon: IconName; cls: string; label: string }> = {
  ok: { icon: 'checkCircle', cls: 'icon-good', label: 'OK' },
  warn: { icon: 'alert', cls: 'icon-warn', label: 'Warning' },
  fail: { icon: 'xCircle', cls: 'icon-bad', label: 'Failed' },
  info: { icon: 'info', cls: 'icon-info', label: 'Info' },
};

export function HealthChecks({ checks }: { checks: HealthCheck[] }) {
  return (
    <div className="health">
      {checks.map((c) => {
        const m = healthIcon[c.status];
        return (
          <div key={c.id} className="health-item">
            <span className={m.cls} title={m.label}>
              <Icon name={m.icon} size={18} />
              <span className="sr-only">{m.label}</span>
            </span>
            <div>
              <div className="h-label">{c.label}</div>
              <div className="h-detail">{c.detail}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ---------------------------------------------------------- metric table */

const toneFor = (v: MetricVariantResult): IntervalTone => (v.outcome === 'winning' ? 'good' : v.outcome === 'losing' ? 'bad' : 'neutral');

const roleLabel: Record<MetricResult['role'], string> = { primary: 'Primary', secondary: 'Secondary', guardrail: 'Guardrail' };

export function MetricResultsCard({ metric, results, experiment }: { metric: MetricResult; results: ExperimentResults; experiment: Experiment }) {
  const useRelative = metric.variants.every((v) => !v.comparison || v.comparison.relative);
  const intervals = metric.variants
    .filter((v) => v.comparison)
    .map((v) => {
      const c = v.comparison!;
      const iv = useRelative && c.relative ? c.relative : c.absolute;
      return { lower: iv.lower, upper: iv.upper };
    });
  const domain = intervalDomain(intervals);
  const bayes = results.settings.engine === 'bayesian';
  const indexOf = (key: string) => experiment.variants.findIndex((v) => v.key === key);
  const notes: string[] = [];
  if (!metric.higherIsBetter) notes.push('lower is better');
  if (metric.cuped?.applied && metric.cuped.varianceReduction > 0.005) notes.push(`CUPED −${fmtPct(metric.cuped.varianceReduction, 0)} variance`);
  if (metric.capValue !== null) notes.push(`values capped at ${fmtNumber(metric.capValue, 2)}`);
  const ci = `${fmtLevel(results.settings.confidenceLevel)} ${results.settings.sequential && !bayes ? 'always-valid ' : ''}CI`;

  return (
    <Card
      title={
        <span className="row" style={{ gap: 10 }}>
          {metric.name}
          <span className={`badge ${metric.role === 'primary' ? 'accent' : metric.role === 'guardrail' ? 'warn' : ''}`}>{roleLabel[metric.role]}</span>
        </span>
      }
      sub={[metric.type === 'conversion' ? 'Conversion rate' : metric.type === 'mean' ? 'Mean per user' : 'Ratio', ...notes].join(' · ')}
      bodyClass="tight"
    >
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Variant</th>
              <th className="right">Users</th>
              <th className="right">{metric.type === 'conversion' ? 'Rate' : 'Value'}</th>
              <th className="right">{useRelative ? 'Lift' : 'Difference'}</th>
              <th>
                <div className="row spread" style={{ marginBottom: 2 }}>
                  <span>{ci}</span>
                </div>
                <IntervalAxis domain={domain} />
              </th>
              <th className="right">{bayes ? 'Chance to win' : 'p-value'}</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {metric.variants.map((v) => {
              const c = v.comparison;
              const iv = c ? (useRelative && c.relative ? c.relative : c.absolute) : null;
              const fmtIv = (x: number) => (useRelative ? fmtSignedPct(x) : `${x >= 0 ? '+' : '−'}${fmtMetric(Math.abs(x), metric.type)}`);
              return (
                <tr key={v.key}>
                  <td className="nowrap">
                    <span className="variant-key">
                      <span className="variant-swatch" style={{ background: variantColor(indexOf(v.key)) }} />
                      <span>{v.name}</span>
                    </span>
                  </td>
                  <td className="right num">{fmtInt(v.users)}</td>
                  <td className="right num">{fmtMetric(v.value, metric.type)}</td>
                  <td className="right num nowrap">
                    {iv ? (
                      <>
                        <strong>{fmtIv(iv.estimate)}</strong>
                        <div className="subtle small">
                          {Number.isFinite(iv.lower) ? `${fmtIv(iv.lower)} to ${fmtIv(iv.upper)}` : 'n/a'}
                        </div>
                      </>
                    ) : (
                      <span className="subtle">baseline</span>
                    )}
                  </td>
                  <td className="ci-cell">
                    {iv && c ? (
                      <IntervalMark
                        lower={iv.lower}
                        upper={iv.upper}
                        estimate={iv.estimate}
                        domain={domain}
                        tone={toneFor(v)}
                        label={`${v.name}: ${fmtIv(iv.estimate)}, interval ${fmtIv(iv.lower)} to ${fmtIv(iv.upper)}`}
                      />
                    ) : null}
                  </td>
                  <td className="right num">
                    {c ? (
                      bayes ? (
                        <>
                          <strong>{fmtProb(c.chanceToWin)}</strong>
                          <div className="subtle small" title="Expected relative loss if you ship this variant and it is actually worse">
                            risk {fmtPct(c.risk.chooseTreatment, 2)}
                          </div>
                        </>
                      ) : (
                        <strong>{fmtP(c.pValue)}</strong>
                      )
                    ) : (
                      '–'
                    )}
                  </td>
                  <td>
                    <OutcomeBadge outcome={v.outcome} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------ breakdown */

export function BreakdownCard({ experiment, metrics }: { experiment: Experiment; metrics: MetricResult[] }) {
  const dims = useApi<string[]>(`/api/experiments/${experiment.id}/dimensions`);
  const [dimension, setDimension] = useState<string>('');
  const [metricId, setMetricId] = useState<string>(experiment.primaryMetricId);
  const dim = dimension || dims.data?.[0] || '';
  const rows = useApi<BreakdownRow[]>(dim ? `/api/experiments/${experiment.id}/breakdown?dimension=${encodeURIComponent(dim)}&metric=${encodeURIComponent(metricId)}` : null);
  const metric = metrics.find((m) => m.metricId === metricId) ?? metrics[0];
  const domain = useMemo(
    () =>
      intervalDomain(
        (rows.data ?? []).flatMap((r) => r.variants.filter((v) => v.comparison?.relative).map((v) => ({ lower: v.comparison!.relative!.lower, upper: v.comparison!.relative!.upper }))),
      ),
    [rows.data],
  );
  const indexOf = (key: string) => experiment.variants.findIndex((v) => v.key === key);
  const level = rows.data?.flatMap((r) => r.variants).find((v) => v.comparison)?.comparison?.confidenceLevel ?? 1 - experiment.stats.alpha / Math.max(1, experiment.variants.length - 1);

  if (dims.data && dims.data.length === 0) {
    return (
      <Card title="Segments">
        <p className="muted">
          No dimensions recorded on exposures. Pass <code>dimensions: ['country', 'plan']</code> to the SDK (device and browser are captured automatically in browsers).
        </p>
      </Card>
    );
  }

  return (
    <Card
      title="Segments"
      sub="Exploratory: use to spot bugs (e.g. a broken variant on one browser), not to pick winners."
      actions={
        <>
          <select aria-label="Metric" value={metricId} onChange={(e) => setMetricId(e.target.value)} style={{ width: 'auto' }}>
            {metrics.map((m) => (
              <option key={m.metricId} value={m.metricId}>
                {m.name}
              </option>
            ))}
          </select>
          <select aria-label="Dimension" value={dim} onChange={(e) => setDimension(e.target.value)} style={{ width: 'auto' }}>
            {(dims.data ?? []).map((d) => (
              <option key={d} value={d}>
                by {d}
              </option>
            ))}
          </select>
        </>
      }
      bodyClass="tight"
    >
      {rows.error && (
        <div className="card-body">
          <ErrorCallout message={rows.error} />
        </div>
      )}
      {!rows.data && (rows.loading || dims.loading) && !rows.error && (
        <div className="empty">
          <div className="spinner" role="status" aria-label="Loading segments" />
        </div>
      )}
      <div className={`table-wrap ${rows.loading && rows.data ? 'refetching' : ''}`} hidden={!rows.data}>
        <table className="table">
          <thead>
            <tr>
              <th>Segment</th>
              <th>Variant</th>
              <th className="right">Users</th>
              <th className="right">Value</th>
              <th className="right">Lift</th>
              <th>
                <div>{fmtLevel(level)} CI, fixed horizon</div>
                <IntervalAxis domain={domain} />
              </th>
            </tr>
          </thead>
          <tbody>
            {(rows.data ?? []).flatMap((r) =>
              r.variants.map((v, i) => {
                const rel = v.comparison?.relative;
                return (
                  <tr key={`${r.segment}-${v.key}`}>
                    <td className="nowrap">{i === 0 ? <strong>{r.segment}</strong> : null}</td>
                    <td className="nowrap">
                      <span className="variant-key">
                        <span className="variant-swatch" style={{ background: variantColor(indexOf(v.key)) }} />
                        {v.name}
                      </span>
                    </td>
                    <td className="right num">{fmtInt(v.users)}</td>
                    <td className="right num">{metric ? fmtMetric(v.value, metric.type) : fmtNumber(v.value)}</td>
                    <td className="right num">{rel ? fmtSignedPct(rel.estimate) : v.comparison ? '–' : <span className="subtle">baseline</span>}</td>
                    <td className="ci-cell">
                      {rel && (
                        <IntervalMark
                          lower={rel.lower}
                          upper={rel.upper}
                          estimate={rel.estimate}
                          domain={domain}
                          tone={v.comparison!.significant ? (v.outcome === 'winning' ? 'good' : 'bad') : 'neutral'}
                          label={`${r.segment} ${v.name}: ${fmtSignedPct(rel.estimate)}`}
                        />
                      )}
                    </td>
                  </tr>
                );
              }),
            )}
          </tbody>
        </table>
      </div>
      {rows.data && rows.data.length > 0 && (
        <div className="card-body">
          <Callout>
            Segments are not corrected for the number of segments examined and do not use sequential testing, so with many segments some will look significant by
            chance. Treat segment differences as hypotheses for a follow-up test, not as reasons to ship.
          </Callout>
        </div>
      )}
    </Card>
  );
}
