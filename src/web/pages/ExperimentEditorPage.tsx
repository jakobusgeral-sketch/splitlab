import { useEffect, useMemo, useState } from 'react';
import type { Experiment, Metric, MetricBaseline, StatsSettings, Variant } from '../../shared/models';
import { TARGETING_OPERATORS, type TargetingCondition, type TargetingOperator } from '../../shared/types';
import { api, useApi } from '../api';
import { computePlan, NumberInput, PowerCalculator, type PlanInputs } from '../components/planner';
import { Callout, ErrorCallout, Field, Icon, Loading, Segmented, useToast } from '../components/ui';
import { fmtInt, fmtMetric, slugify, variantColor } from '../format';
import { navigate } from '../router';

interface FormState {
  key: string;
  name: string;
  hypothesis: string;
  description: string;
  owner: string;
  variants: Variant[];
  coverage: number;
  targeting: TargetingCondition[];
  layerKey: string;
  primaryMetricId: string;
  secondaryMetricIds: string[];
  guardrailMetricIds: string[];
  stats: StatsSettings;
  baseline: number | null;
  baselineStdDev: number | null;
  dailyUsers: number | null;
}

const defaults: FormState = {
  key: '',
  name: '',
  hypothesis: '',
  description: '',
  owner: '',
  variants: [
    { key: 'control', name: 'Control', description: '', weight: 50 },
    { key: 'treatment', name: 'Treatment', description: '', weight: 50 },
  ],
  coverage: 1,
  targeting: [],
  layerKey: '',
  primaryMetricId: '',
  secondaryMetricIds: [],
  guardrailMetricIds: [],
  stats: { engine: 'frequentist', alpha: 0.05, power: 0.8, mde: 0.05, sequential: true, winProbability: 0.95, minDays: 7, plannedUsersPerVariant: null },
  baseline: null,
  baselineStdDev: null,
  dailyUsers: null,
};

function fromExperiment(e: Experiment): FormState {
  return {
    key: e.key,
    name: e.name,
    hypothesis: e.hypothesis,
    description: e.description,
    owner: e.owner,
    variants: e.variants,
    coverage: e.coverage,
    targeting: e.targeting,
    layerKey: e.layerKey ?? '',
    primaryMetricId: e.primaryMetricId,
    secondaryMetricIds: e.secondaryMetricIds,
    guardrailMetricIds: e.guardrailMetricIds,
    stats: e.stats,
    baseline: e.planning.baseline,
    baselineStdDev: e.planning.baselineStdDev,
    dailyUsers: e.planning.dailyUsers,
  };
}

export function ExperimentEditorPage({ id }: { id: string | null }) {
  const existing = useApi<Experiment>(id ? `/api/experiments/${id}` : null);
  const metrics = useApi<Metric[]>('/api/metrics');
  const [form, setForm] = useState<FormState | null>(id ? null : defaults);
  const [keyEdited, setKeyEdited] = useState(!!id);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const toast = useToast();

  useEffect(() => {
    if (existing.data && !form) setForm(fromExperiment(existing.data));
  }, [existing.data, form]);

  const status = existing.data?.status ?? 'draft';
  const running = status === 'running';
  const done = status === 'stopped' || status === 'archived';
  const designLocked = running || done;
  const primary = metrics.data?.find((m) => m.id === form?.primaryMetricId) ?? null;

  const planInputs: PlanInputs | null = form
    ? {
        kind: primary && primary.type !== 'conversion' ? 'mean' : 'proportion',
        baseline: form.baseline,
        stdDev: form.baselineStdDev,
        dailyUsers: form.dailyUsers,
        coverage: form.coverage,
        variants: form.variants.length,
        alpha: form.stats.alpha,
        power: form.stats.power,
        mde: form.stats.mde,
        sequential: form.stats.engine === 'frequentist' && form.stats.sequential,
        minDays: form.stats.minDays,
      }
    : null;
  const planKey = planInputs ? JSON.stringify(planInputs) : '';
  const plan = useMemo(() => (planKey ? computePlan(JSON.parse(planKey) as PlanInputs) : null), [planKey]);

  if (existing.error) return <ErrorCallout message={existing.error} />;
  if (!form || !metrics.data) return <Loading />;

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm({ ...form, [k]: v });
  const setStats = <K extends keyof StatsSettings>(k: K, v: StatsSettings[K]) => setForm({ ...form, stats: { ...form.stats, [k]: v } });

  const save = async () => {
    setSaving(true);
    setError(null);
    const body = {
      key: form.key,
      name: form.name,
      hypothesis: form.hypothesis,
      description: form.description,
      owner: form.owner,
      variants: form.variants,
      coverage: form.coverage,
      targeting: form.targeting,
      layerKey: form.layerKey.trim() || null,
      primaryMetricId: form.primaryMetricId,
      secondaryMetricIds: form.secondaryMetricIds,
      guardrailMetricIds: form.guardrailMetricIds,
      // Keep the planned sample in sync with the power analysis while the design is editable.
      stats: designLocked ? form.stats : { ...form.stats, plannedUsersPerVariant: plan?.usersPerVariant ?? null },
      planning: { baseline: form.baseline, baselineStdDev: form.baselineStdDev, dailyUsers: form.dailyUsers },
    };
    try {
      const saved = id ? await api<Experiment>(`/api/experiments/${id}`, { method: 'PUT', body }) : await api<Experiment>('/api/experiments', { method: 'POST', body });
      toast(id ? 'Experiment saved' : 'Draft created');
      navigate(`/experiments/${saved.id}${id ? '' : '?tab=design'}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const loadBaseline = async (populationEvent: string) => {
    if (!form.primaryMetricId) return;
    try {
      const b = await api<MetricBaseline>(`/api/metrics/${form.primaryMetricId}/baseline?days=14${populationEvent ? `&populationEvent=${encodeURIComponent(populationEvent)}` : ''}`);
      setForm({ ...form, baseline: b.value, baselineStdDev: b.stdDev, dailyUsers: Math.round(b.usersPerDay) });
      toast(`Baseline from ${fmtInt(b.activeUsers)} users over the last 14 days`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const totalWeight = form.variants.reduce((a, v) => a + v.weight, 0) || 1;
  const metricsSorted = metrics.data;

  return (
    <div className="page">
      <div className="page-header">
        <div className="titles">
          <div className="breadcrumb">
            <a href="#/experiments">Experiments</a> /{' '}
            {id && existing.data && (
              <>
                <a href={`#/experiments/${id}`}>{existing.data.name}</a> /
              </>
            )}
          </div>
          <h1>{id ? 'Edit experiment' : 'New experiment'}</h1>
        </div>
        <div className="row">
          <a className="btn" href={id ? `#/experiments/${id}` : '#/experiments'}>
            Cancel
          </a>
          <button className="btn primary" onClick={save} disabled={saving || !form.name || !form.key || !form.primaryMetricId}>
            {id ? 'Save changes' : 'Create draft'}
          </button>
        </div>
      </div>

      {running && (
        <Callout tone="warn" icon="lock">
          This experiment is running. Its design (variants, weights, hypothesis, primary metric, statistics) is locked to keep the test valid. You can still rename it, add
          secondary or guardrail metrics (flagged as exploratory) and increase traffic.
        </Callout>
      )}
      {done && (
        <Callout tone="warn" icon="lock">
          This experiment has stopped. Only its name, description and owner can be edited.
        </Callout>
      )}
      {metricsSorted.length === 0 && (
        <Callout tone="warn" icon="alert">
          You need at least one metric before creating an experiment. <a href="#/metrics">Create a metric</a> first.
        </Callout>
      )}

      <div className="card">
        <div className="card-body" style={{ padding: '4px 22px' }}>
          {/* Basics */}
          <section className="form-section">
            <div className="form-section-intro">
              <h2>Hypothesis</h2>
              <p>Write down what you expect and why before you see any data. It keeps the analysis honest.</p>
            </div>
            <div className="stack" style={{ gap: 14 }}>
              <div className="grid-2">
                <Field label="Name" htmlFor="exp-name">
                  <input
                    id="exp-name"
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value, key: keyEdited ? form.key : slugify(e.target.value) })}
                    placeholder="One-page checkout"
                  />
                </Field>
                <Field label="Key" hint="Used in code. Lowercase, digits, - and _." htmlFor="exp-key">
                  <input
                    id="exp-key"
                    className="mono"
                    value={form.key}
                    disabled={designLocked}
                    onChange={(e) => {
                      setKeyEdited(true);
                      set('key', e.target.value);
                    }}
                    placeholder="one-page-checkout"
                  />
                </Field>
              </div>
              <Field label="Hypothesis" hint="We believe that [change] for [audience] will [increase/decrease] [metric] because [evidence].">
                <textarea
                  value={form.hypothesis}
                  disabled={designLocked}
                  onChange={(e) => set('hypothesis', e.target.value)}
                  placeholder="We believe that collapsing checkout into one page will increase checkout conversion for all shoppers, because funnel analytics show ~5% drop-off per step."
                />
              </Field>
              <div className="grid-2">
                <Field label="Description">
                  <textarea style={{ minHeight: 60 }} value={form.description} onChange={(e) => set('description', e.target.value)} />
                </Field>
                <Field label="Owner">
                  <input value={form.owner} onChange={(e) => set('owner', e.target.value)} placeholder="Team or person" />
                </Field>
              </div>
            </div>
          </section>

          {/* Variants */}
          <section className="form-section">
            <div className="form-section-intro">
              <h2>Variants</h2>
              <p>The first variant is the control. Keep the number of variants small: each extra one splits traffic and tightens the significance threshold.</p>
            </div>
            <div className="stack" style={{ gap: 10 }}>
              {form.variants.map((v, i) => (
                <div key={i} className="row" style={{ alignItems: 'flex-end', flexWrap: 'nowrap', gap: 10 }}>
                  <span className="variant-swatch" style={{ background: variantColor(i), marginBottom: 12 }} />
                  <div style={{ flex: 2 }}>
                    <Field label={i === 0 ? 'Name (control)' : 'Name'}>
                      <input
                        value={v.name}
                        disabled={designLocked}
                        onChange={(e) => set('variants', form.variants.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                      />
                    </Field>
                  </div>
                  <div style={{ flex: 1.4 }}>
                    <Field label="Key">
                      <input className="mono" value={v.key} disabled={designLocked} onChange={(e) => set('variants', form.variants.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} />
                    </Field>
                  </div>
                  <div style={{ width: 110 }}>
                    <Field label={`Weight (${Math.round((100 * v.weight) / totalWeight)}%)`}>
                      <NumberInput value={v.weight} disabled={designLocked} onChange={(w) => set('variants', form.variants.map((x, j) => (j === i ? { ...x, weight: Math.max(0.01, w ?? 1) } : x)))} />
                    </Field>
                  </div>
                  <button
                    type="button"
                    className="btn ghost icon-btn"
                    aria-label="Remove variant"
                    disabled={designLocked || form.variants.length <= 2}
                    onClick={() => set('variants', form.variants.filter((_, j) => j !== i))}
                  >
                    <Icon name="trash" />
                  </button>
                </div>
              ))}
              {!designLocked && (
                <div className="row">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={form.variants.length >= 10}
                    onClick={() => {
                      const n = form.variants.length;
                      set('variants', [...form.variants, { key: `variant-${String.fromCharCode(96 + n)}`, name: `Variant ${String.fromCharCode(64 + n)}`, description: '', weight: 50 }]);
                    }}
                  >
                    <Icon name="plus" size={13} /> Add variant
                  </button>
                  <button type="button" className="btn sm ghost" onClick={() => set('variants', form.variants.map((x) => ({ ...x, weight: 50 })))}>
                    Split evenly
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* Audience */}
          <section className="form-section">
            <div className="form-section-intro">
              <h2>Audience</h2>
              <p>Who can enter the experiment. Targeting is evaluated before enrollment; layers keep experiments on the same surface from overlapping.</p>
            </div>
            <div className="stack" style={{ gap: 14 }}>
              <div className="grid-2">
                <Field label="Traffic enrolled" hint={running ? 'Can only be increased while running.' : 'Share of targeted users who enter the experiment.'}>
                  <NumberInput value={form.coverage} scale={100} suffix="%" disabled={done || (running && !!form.layerKey)} onChange={(v) => set('coverage', Math.min(1, Math.max(0.01, v ?? 1)))} />
                </Field>
                <Field label="Mutual-exclusion layer (optional)" hint="Experiments in the same layer never share users.">
                  <input className="mono" value={form.layerKey} disabled={designLocked} onChange={(e) => set('layerKey', e.target.value)} placeholder="e.g. checkout-page" />
                </Field>
              </div>
              <TargetingEditor value={form.targeting} onChange={(t) => set('targeting', t)} disabled={done} />
              {running && <span className="locked-note">Changing targeting mid-test changes the analysed population and is recorded in the audit log.</span>}
            </div>
          </section>

          {/* Metrics */}
          <section className="form-section">
            <div className="form-section-intro">
              <h2>Metrics</h2>
              <p>
                One <strong>primary</strong> metric decides the test. <strong>Guardrails</strong> must not get worse. <strong>Secondary</strong> metrics help explain the result.
              </p>
            </div>
            <div className="stack" style={{ gap: 14 }}>
              <Field label="Primary metric">
                <select value={form.primaryMetricId} disabled={designLocked} onChange={(e) => set('primaryMetricId', e.target.value)}>
                  <option value="">Choose a metric…</option>
                  {metricsSorted.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="grid-2">
                <MetricChecklist label="Guardrail metrics" metrics={metricsSorted} exclude={form.primaryMetricId} value={form.guardrailMetricIds} onChange={(v) => set('guardrailMetricIds', v)} disabled={done} />
                <MetricChecklist label="Secondary metrics" metrics={metricsSorted} exclude={form.primaryMetricId} value={form.secondaryMetricIds} onChange={(v) => set('secondaryMetricIds', v)} disabled={done} />
              </div>
              <a href="#/metrics" className="small">
                Manage metrics →
              </a>
            </div>
          </section>

          {/* Statistics */}
          <section className="form-section">
            <div className="form-section-intro">
              <h2>Statistics &amp; sample size</h2>
              <p>Decide how the result will be judged and how much data you need before starting. The planned sample becomes the stopping rule.</p>
            </div>
            <div className="stack" style={{ gap: 18 }}>
              <div className="grid-3">
                <Field label="Engine">
                  <Segmented
                    value={form.stats.engine}
                    disabled={designLocked}
                    onChange={(v) => setStats('engine', v)}
                    options={[
                      { value: 'frequentist', label: 'Frequentist' },
                      { value: 'bayesian', label: 'Bayesian' },
                    ]}
                  />
                </Field>
                {form.stats.engine === 'frequentist' ? (
                  <Field label="Peeking" hint={form.stats.sequential ? 'Always-valid: safe to monitor and stop early.' : 'Only decide at the planned sample size.'}>
                    <Segmented
                      value={form.stats.sequential ? 'seq' : 'fixed'}
                      disabled={designLocked}
                      onChange={(v) => setStats('sequential', v === 'seq')}
                      options={[
                        { value: 'seq', label: 'Sequential' },
                        { value: 'fixed', label: 'Fixed horizon' },
                      ]}
                    />
                  </Field>
                ) : (
                  <Field label="Chance to win required" hint="A variant wins when P(better than control) exceeds this.">
                    <NumberInput value={form.stats.winProbability} scale={100} suffix="%" disabled={designLocked} onChange={(v) => setStats('winProbability', Math.min(0.999, Math.max(0.51, v ?? 0.95)))} />
                  </Field>
                )}
                <Field label="Minimum days" hint="Full weeks avoid day-of-week bias.">
                  <NumberInput value={form.stats.minDays} disabled={designLocked} onChange={(v) => setStats('minDays', Math.max(0, Math.round(v ?? 7)))} />
                </Field>
                <Field label="Significance level (α)">
                  <NumberInput value={form.stats.alpha} disabled={designLocked} step={0.01} onChange={(v) => setStats('alpha', Math.min(0.2, Math.max(0.001, v ?? 0.05)))} />
                </Field>
                <Field label="Power">
                  <NumberInput value={form.stats.power} scale={100} suffix="%" disabled={designLocked} onChange={(v) => setStats('power', Math.min(0.99, Math.max(0.5, v ?? 0.8)))} />
                </Field>
              </div>

              <div className="row spread">
                <h3>Power analysis{primary ? ` for “${primary.name}”` : ''}</h3>
                {!designLocked && primary && <BaselineButton onLoad={loadBaseline} />}
              </div>
              {!primary ? (
                <p className="muted">Choose a primary metric to size the experiment.</p>
              ) : (
                <>
                  {primary.type === 'ratio' && <Callout>Ratio metrics are sized like means using the delta-method standard deviation from your data.</Callout>}
                  {planInputs && (
                    <PowerCalculator
                      value={planInputs}
                      disabled={designLocked}
                      hide={{ kind: true, variants: true, coverage: true, statsSettings: true }}
                      onChange={(p) => setForm({ ...form, baseline: p.baseline, baselineStdDev: p.stdDev, dailyUsers: p.dailyUsers, stats: { ...form.stats, mde: p.mde } })}
                    />
                  )}
                  {designLocked && (
                    <p className="muted small">
                      Planned sample: <strong>{fmtInt(form.stats.plannedUsersPerVariant)}</strong> users per variant (locked){form.baseline !== null ? ` · baseline ${fmtMetric(form.baseline, primary.type)}` : ''}.
                    </p>
                  )}
                </>
              )}
            </div>
          </section>
        </div>
      </div>

      {error && <ErrorCallout message={error} />}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <a className="btn" href={id ? `#/experiments/${id}` : '#/experiments'}>
          Cancel
        </a>
        <button className="btn primary" onClick={save} disabled={saving || !form.name || !form.key || !form.primaryMetricId}>
          {id ? 'Save changes' : 'Create draft'}
        </button>
      </div>
    </div>
  );
}

function BaselineButton({ onLoad }: { onLoad: (populationEvent: string) => void }) {
  const names = useApi<{ name: string; count: number }[]>('/api/events/names?days=30');
  const [pop, setPop] = useState('');
  return (
    <div className="row">
      <select aria-label="Population" value={pop} onChange={(e) => setPop(e.target.value)} style={{ width: 'auto' }} title="Which users count as the population for the baseline">
        <option value="">Population: all active users</option>
        {(names.data ?? []).map((n) => (
          <option key={n.name} value={n.name}>
            Population: users with “{n.name}”
          </option>
        ))}
      </select>
      <button type="button" className="btn sm" onClick={() => onLoad(pop)}>
        <Icon name="refresh" size={13} /> Fill from last 14 days
      </button>
    </div>
  );
}

function MetricChecklist({ label, metrics, exclude, value, onChange, disabled }: { label: string; metrics: Metric[]; exclude: string; value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const options = metrics.filter((m) => m.id !== exclude);
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <div className="stack" style={{ gap: 6, maxHeight: 220, overflowY: 'auto', padding: '8px 10px', border: '1px solid var(--border-strong)', borderRadius: 6 }}>
        {options.length === 0 && <span className="subtle small">No other metrics.</span>}
        {options.map((m) => (
          <label key={m.id} className="checkbox small">
            <input type="checkbox" disabled={disabled} checked={value.includes(m.id)} onChange={(e) => onChange(e.target.checked ? [...value, m.id] : value.filter((x) => x !== m.id))} />
            <span>
              {m.name}
              {!m.higherIsBetter && <span className="subtle"> (lower is better)</span>}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

const opLabels: Record<TargetingOperator, string> = {
  eq: 'equals',
  neq: 'does not equal',
  in: 'is one of',
  nin: 'is not one of',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  contains: 'contains',
  exists: 'is set',
  not_exists: 'is not set',
};

function parseValue(op: TargetingOperator, raw: string): TargetingCondition['value'] {
  const scalar = (s: string): string | number => (s.trim() !== '' && Number.isFinite(Number(s)) ? Number(s) : s.trim());
  if (op === 'in' || op === 'nin') return raw.split(',').map((s) => scalar(s)).filter((s) => s !== '');
  if (op === 'exists' || op === 'not_exists') return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return scalar(raw);
}

const valueText = (v: TargetingCondition['value']) => (Array.isArray(v) ? v.join(', ') : v === undefined ? '' : String(v));

/** Keeps the raw text while typing (e.g. a trailing comma in a list) and reports parsed values. */
function ConditionValue({ condition: c, disabled, onChange }: { condition: TargetingCondition; disabled?: boolean; onChange: (v: TargetingCondition['value']) => void }) {
  const [text, setText] = useState(valueText(c.value));
  const [focused, setFocused] = useState(false);
  const noValue = c.operator === 'exists' || c.operator === 'not_exists';
  return (
    <input
      aria-label="Value"
      style={{ flex: 1.4 }}
      value={noValue ? '' : focused ? text : valueText(c.value)}
      disabled={disabled || noValue}
      placeholder={c.operator === 'in' || c.operator === 'nin' ? 'PT, ES, FR' : 'value'}
      onFocus={() => {
        setText(valueText(c.value));
        setFocused(true);
      }}
      onBlur={() => setFocused(false)}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseValue(c.operator, e.target.value));
      }}
    />
  );
}

function TargetingEditor({ value, onChange, disabled }: { value: TargetingCondition[]; onChange: (v: TargetingCondition[]) => void; disabled?: boolean }) {
  const update = (i: number, patch: Partial<TargetingCondition>) => onChange(value.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="field">
      <span className="field-label">Targeting conditions</span>
      {value.length === 0 && <span className="hint">Everyone is eligible. Add conditions on user attributes passed to the SDK (all must match).</span>}
      {value.map((c, i) => (
        <div key={i} className="row" style={{ flexWrap: 'nowrap' }}>
          <input aria-label="Attribute" className="mono" style={{ flex: 1 }} value={c.attribute} disabled={disabled} placeholder="country" onChange={(e) => update(i, { attribute: e.target.value })} />
          <select aria-label="Operator" style={{ flex: 1 }} value={c.operator} disabled={disabled} onChange={(e) => update(i, { operator: e.target.value as TargetingOperator, value: parseValue(e.target.value as TargetingOperator, valueText(c.value)) })}>
            {TARGETING_OPERATORS.map((op) => (
              <option key={op} value={op}>
                {opLabels[op]}
              </option>
            ))}
          </select>
          <ConditionValue condition={c} disabled={disabled} onChange={(v) => update(i, { value: v })} />
          <button type="button" className="btn ghost icon-btn" aria-label="Remove condition" disabled={disabled} onClick={() => onChange(value.filter((_, j) => j !== i))}>
            <Icon name="trash" />
          </button>
        </div>
      ))}
      {!disabled && (
        <div>
          <button type="button" className="btn sm" onClick={() => onChange([...value, { attribute: '', operator: 'eq', value: '' }])}>
            <Icon name="plus" size={13} /> Add condition
          </button>
        </div>
      )}
    </div>
  );
}
