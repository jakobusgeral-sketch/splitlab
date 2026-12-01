import { useState } from 'react';
import type { CappingType, Metric, MetricBaseline, MetricType, ValueSource } from '../../shared/models';
import { api, useApi } from '../api';
import { NumberInput } from '../components/planner';
import { Callout, Card, EmptyState, ErrorCallout, Field, Icon, Loading, Modal, Segmented, useToast } from '../components/ui';
import { fmtInt, fmtMetric, fmtNumber, slugify } from '../format';

type Draft = Omit<Metric, 'id' | 'createdAt' | 'updatedAt'>;

const empty: Draft = {
  key: '',
  name: '',
  description: '',
  type: 'conversion',
  eventName: '',
  valueSource: 'count',
  denominatorEvent: null,
  denominatorSource: 'count',
  higherIsBetter: true,
  windowHours: null,
  capping: { type: 'none', value: 0 },
  cuped: true,
  cupedLookbackDays: 14,
};

const typeInfo: Record<MetricType, string> = {
  conversion: 'Share of exposed users who fired the event at least once (e.g. purchase rate).',
  mean: 'Average per exposed user of an event count or summed value (e.g. revenue per user).',
  ratio: 'Sum of one quantity divided by another across users (e.g. revenue per order). Analysed with the delta method.',
};

function describe(m: Metric): string {
  const src = (s: ValueSource, e: string) => (s === 'value' ? `sum(${e}.value)` : `count(${e})`);
  if (m.type === 'conversion') return `users with ${m.eventName}`;
  if (m.type === 'mean') return `${src(m.valueSource, m.eventName)} per user`;
  return `${src(m.valueSource, m.eventName)} / ${src(m.denominatorSource, m.denominatorEvent ?? '?')}`;
}

export function MetricsPage() {
  const metrics = useApi<Metric[]>('/api/metrics');
  const [editing, setEditing] = useState<Metric | 'new' | null>(null);

  return (
    <div className="page">
      <div className="page-header">
        <div className="titles">
          <h1>Metrics</h1>
          <p className="muted">Reusable definitions computed from tracked events. Define them once; every experiment analyses them the same way.</p>
        </div>
        <button className="btn primary" onClick={() => setEditing('new')}>
          <Icon name="plus" /> New metric
        </button>
      </div>
      {metrics.error && <ErrorCallout message={metrics.error} />}
      {!metrics.data ? (
        <Loading />
      ) : (
        <Card bodyClass="tight">
          {metrics.data.length === 0 ? (
            <EmptyState title="No metrics yet" action={<button className="btn primary" onClick={() => setEditing('new')}>Create a metric</button>}>
              A metric turns events (like <code>purchase</code>) into something an experiment can be judged on (like purchase conversion rate).
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Metric</th>
                    <th>Type</th>
                    <th>Definition</th>
                    <th>Direction</th>
                    <th>Options</th>
                  </tr>
                </thead>
                <tbody>
                  {metrics.data.map((m) => (
                    <tr key={m.id} className="clickable" onClick={() => setEditing(m)}>
                      <td>
                        <strong>{m.name}</strong>
                        <div className="subtle mono small">{m.key}</div>
                      </td>
                      <td style={{ textTransform: 'capitalize' }}>{m.type}</td>
                      <td className="mono small">{describe(m)}</td>
                      <td>{m.higherIsBetter ? 'Higher is better' : 'Lower is better'}</td>
                      <td className="small muted">
                        {[
                          m.windowHours ? `${m.windowHours}h window` : null,
                          m.capping.type === 'percentile' ? `cap p${Math.round(m.capping.value * 100)}` : m.capping.type === 'absolute' ? `cap ${m.capping.value}` : null,
                          m.cuped && m.type !== 'ratio' ? 'CUPED' : null,
                        ]
                          .filter(Boolean)
                          .join(' · ') || '–'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {editing && (
        <MetricEditor
          metric={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void metrics.reload();
          }}
        />
      )}
    </div>
  );
}

function MetricEditor({ metric, onClose, onSaved }: { metric: Metric | null; onClose: () => void; onSaved: () => void }) {
  const [d, setD] = useState<Draft>(metric ? { ...metric } : empty);
  const [keyEdited, setKeyEdited] = useState(!!metric);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const names = useApi<{ name: string; count: number }[]>('/api/events/names?days=30');
  const baseline = useApi<MetricBaseline>(metric ? `/api/metrics/${metric.id}/baseline?days=14` : null);
  const toast = useToast();
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD({ ...d, [k]: v });

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (metric) await api(`/api/metrics/${metric.id}`, { method: 'PUT', body: d });
      else await api('/api/metrics', { method: 'POST', body: d });
      toast('Metric saved');
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!metric) return;
    setBusy(true);
    try {
      await api(`/api/metrics/${metric.id}`, { method: 'DELETE' });
      toast('Metric deleted');
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={metric ? 'Edit metric' : 'New metric'}
      onClose={onClose}
      footer={
        <>
          {metric && (
            <button className="btn danger" style={{ marginRight: 'auto' }} onClick={remove} disabled={busy}>
              <Icon name="trash" /> Delete
            </button>
          )}
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={busy || !d.name || !d.key || !d.eventName}>
            Save metric
          </button>
        </>
      }
    >
      <datalist id="event-names">
        {(names.data ?? []).map((n) => (
          <option key={n.name} value={n.name}>
            {fmtInt(n.count)} events
          </option>
        ))}
      </datalist>
      <div className="grid-2">
        <Field label="Name">
          <input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value, key: keyEdited ? d.key : slugify(e.target.value) })} placeholder="Purchase conversion" />
        </Field>
        <Field label="Key">
          <input
            className="mono"
            value={d.key}
            onChange={(e) => {
              setKeyEdited(true);
              set('key', e.target.value);
            }}
          />
        </Field>
      </div>
      <Field label="Type" hint={typeInfo[d.type]}>
        <Segmented<MetricType>
          value={d.type}
          onChange={(t) => setD({ ...d, type: t, cuped: t === 'ratio' ? false : d.cuped })}
          options={[
            { value: 'conversion', label: 'Conversion' },
            { value: 'mean', label: 'Mean' },
            { value: 'ratio', label: 'Ratio' },
          ]}
        />
      </Field>
      <div className="grid-2">
        <Field label={d.type === 'ratio' ? 'Numerator event' : 'Event'} hint="Name passed to track().">
          <input className="mono" list="event-names" value={d.eventName} onChange={(e) => set('eventName', e.target.value)} placeholder="purchase" />
        </Field>
        {d.type !== 'conversion' && (
          <Field label="Aggregate">
            <select value={d.valueSource} onChange={(e) => set('valueSource', e.target.value as ValueSource)}>
              <option value="count">Count of events</option>
              <option value="value">Sum of event value</option>
            </select>
          </Field>
        )}
      </div>
      {d.type === 'ratio' && (
        <div className="grid-2">
          <Field label="Denominator event">
            <input className="mono" list="event-names" value={d.denominatorEvent ?? ''} onChange={(e) => set('denominatorEvent', e.target.value || null)} placeholder="purchase" />
          </Field>
          <Field label="Aggregate">
            <select value={d.denominatorSource} onChange={(e) => set('denominatorSource', e.target.value as ValueSource)}>
              <option value="count">Count of events</option>
              <option value="value">Sum of event value</option>
            </select>
          </Field>
        </div>
      )}
      <div className="grid-2">
        <Field label="Direction">
          <select value={d.higherIsBetter ? 'up' : 'down'} onChange={(e) => set('higherIsBetter', e.target.value === 'up')}>
            <option value="up">Higher is better</option>
            <option value="down">Lower is better (errors, latency, churn)</option>
          </select>
        </Field>
        <Field label="Attribution window" hint="Count events within N hours of first exposure. Empty = until the end.">
          <NumberInput value={d.windowHours} suffix="h" onChange={(v) => set('windowHours', v && v > 0 ? v : null)} />
        </Field>
      </div>
      {d.type !== 'conversion' && (
        <div className="grid-2">
          <Field label="Outlier capping" hint="Winsorize per-user values so a few whales do not dominate the variance.">
            <select value={d.capping.type} onChange={(e) => set('capping', { type: e.target.value as CappingType, value: e.target.value === 'percentile' ? 0.99 : e.target.value === 'absolute' ? 1000 : 0 })}>
              <option value="none">No capping</option>
              <option value="percentile">Percentile of non-zero values</option>
              <option value="absolute">Absolute value</option>
            </select>
          </Field>
          {d.capping.type !== 'none' && (
            <Field label={d.capping.type === 'percentile' ? 'Percentile' : 'Cap'}>
              <NumberInput value={d.capping.value} scale={d.capping.type === 'percentile' ? 100 : 1} suffix={d.capping.type === 'percentile' ? '%' : undefined} onChange={(v) => set('capping', { ...d.capping, value: v ?? 0 })} />
            </Field>
          )}
        </div>
      )}
      {d.type !== 'ratio' && (
        <label className="checkbox">
          <input type="checkbox" checked={d.cuped} onChange={(e) => set('cuped', e.target.checked)} />
          <span>
            CUPED variance reduction
            <div className="subtle small">Uses each user&apos;s pre-exposure value of this metric ({d.cupedLookbackDays} days) to cut noise. Same answer, often with far fewer users.</div>
          </span>
        </label>
      )}
      <Field label="Description">
        <textarea style={{ minHeight: 56 }} value={d.description} onChange={(e) => set('description', e.target.value)} />
      </Field>
      {metric && baseline.data && (
        <Callout>
          Last 14 days: <strong>{fmtMetric(baseline.data.value, metric.type)}</strong> across {fmtInt(baseline.data.activeUsers)} active users
          {baseline.data.stdDev !== null && metric.type !== 'conversion' ? ` (std dev ${fmtNumber(baseline.data.stdDev)})` : ''}.
        </Callout>
      )}
      {error && <ErrorCallout message={error} />}
    </Modal>
  );
}
