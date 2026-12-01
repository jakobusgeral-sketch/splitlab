import { useMemo, useState } from 'react';
import { estimateDuration, minimumDetectableEffect, sampleSizePerVariant, type PowerMetricKind } from '../../stats';
import { fmtInt, fmtPct } from '../format';
import { PowerCurve, type PowerPoint } from './charts';
import { Callout, Field, Segmented } from './ui';

export interface PlanInputs {
  kind: PowerMetricKind;
  /** Rate (0-1) for proportions, mean for means. */
  baseline: number | null;
  stdDev: number | null;
  dailyUsers: number | null;
  coverage: number;
  variants: number;
  alpha: number;
  power: number;
  mde: number | null;
  sequential: boolean;
  minDays: number;
}

export interface PlanOutputs {
  usersPerVariant: number | null;
  fixedUsersPerVariant: number | null;
  sequentialUsersPerVariant: number | null;
  totalUsers: number | null;
  days: number | null;
  recommendedDays: number | null;
  curve: PowerPoint[];
}

export function computePlan(p: PlanInputs): PlanOutputs {
  const ok = p.baseline !== null && p.mde !== null && p.mde > 0 && (p.kind === 'proportion' ? p.baseline > 0 && p.baseline < 1 : (p.stdDev ?? 0) > 0 && p.baseline !== 0);
  const base = { kind: p.kind, baseline: p.baseline ?? 0, stdDev: p.stdDev ?? undefined, alpha: p.alpha, power: p.power, variants: p.variants };
  const n = (sequential: boolean) => {
    if (!ok) return null;
    const v = sampleSizePerVariant({ ...base, mde: p.mde!, sequential });
    return Number.isFinite(v) ? v : null;
  };
  const usersPerVariant = n(p.sequential);
  const duration = usersPerVariant && p.dailyUsers ? estimateDuration({ usersPerVariant, variants: p.variants, dailyUsers: p.dailyUsers, coverage: p.coverage, minDays: p.minDays }) : null;
  const curve: PowerPoint[] = [];
  if (p.baseline !== null && p.dailyUsers && p.dailyUsers > 0) {
    const maxDays = Math.max(28, Math.min(120, (duration && Number.isFinite(duration.recommendedDays) ? duration.recommendedDays : 28) + 14));
    for (let d = 1; d <= maxDays; d++) {
      const usersPerVariantAtDay = Math.floor((p.dailyUsers * p.coverage * d) / p.variants);
      curve.push({ days: d, usersPerVariant: usersPerVariantAtDay, mde: minimumDetectableEffect({ ...base, sequential: p.sequential, usersPerVariant: usersPerVariantAtDay }) });
    }
  }
  return {
    usersPerVariant,
    fixedUsersPerVariant: n(false),
    sequentialUsersPerVariant: n(true),
    totalUsers: usersPerVariant ? usersPerVariant * p.variants : null,
    days: duration && Number.isFinite(duration.days) ? duration.days : null,
    recommendedDays: duration && Number.isFinite(duration.recommendedDays) ? duration.recommendedDays : null,
    curve,
  };
}

/** Number input that keeps the text the user types and reports parsed numbers (or null). */
export function NumberInput({ value, onChange, scale = 1, suffix, disabled, id, min, step }: { value: number | null; onChange: (v: number | null) => void; scale?: number; suffix?: string; disabled?: boolean; id?: string; min?: number; step?: number }) {
  const display = value === null ? '' : String(+(value * scale).toPrecision(6));
  const [text, setText] = useState(display);
  const [focused, setFocused] = useState(false);
  const shown = focused ? text : display;
  return (
    <div className={suffix ? 'input-suffix' : undefined}>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        value={shown}
        min={min}
        step={step ?? 'any'}
        disabled={disabled}
        onFocus={() => {
          setText(display);
          setFocused(true);
        }}
        onBlur={() => setFocused(false)}
        onChange={(e) => {
          setText(e.target.value);
          const n = e.target.value.trim() === '' ? null : Number(e.target.value);
          onChange(n === null || !Number.isFinite(n) ? null : n / scale);
        }}
      />
      {suffix && <span>{suffix}</span>}
    </div>
  );
}

interface Props {
  value: PlanInputs;
  onChange: (v: PlanInputs) => void;
  /** Hide inputs that are owned elsewhere (e.g. by the experiment editor). */
  hide?: { kind?: boolean; variants?: boolean; coverage?: boolean; statsSettings?: boolean };
  disabled?: boolean;
}

export function PowerCalculator({ value, onChange, hide = {}, disabled }: Props) {
  const plan = useMemo(() => computePlan(value), [value]);
  const set = <K extends keyof PlanInputs>(k: K, v: PlanInputs[K]) => onChange({ ...value, [k]: v });
  const prop = value.kind === 'proportion';
  const [showTable, setShowTable] = useState(false);

  return (
    <div className="stack" style={{ gap: 18 }}>
      {!hide.kind && (
        <Field label="Metric type">
          <Segmented
            value={value.kind}
            onChange={(k) => set('kind', k)}
            options={[
              { value: 'proportion', label: 'Conversion rate' },
              { value: 'mean', label: 'Average value' },
            ]}
            disabled={disabled}
          />
        </Field>
      )}
      <div className="grid-3">
        <Field label={prop ? 'Baseline conversion rate' : 'Baseline mean per user'} hint={prop ? 'Current rate of the primary metric.' : 'e.g. revenue per user today.'}>
          <NumberInput value={value.baseline} onChange={(v) => set('baseline', v)} scale={prop ? 100 : 1} suffix={prop ? '%' : undefined} disabled={disabled} />
        </Field>
        {!prop && (
          <Field label="Standard deviation per user" hint="From historical data (auto-filled from your events).">
            <NumberInput value={value.stdDev} onChange={(v) => set('stdDev', v)} disabled={disabled} />
          </Field>
        )}
        <Field label="Minimum detectable effect" hint="Smallest relative lift worth detecting.">
          <NumberInput value={value.mde} onChange={(v) => set('mde', v)} scale={100} suffix="%" disabled={disabled} />
        </Field>
        <Field label="Eligible users per day" hint="New users who would hit the experiment daily.">
          <NumberInput value={value.dailyUsers} onChange={(v) => set('dailyUsers', v)} disabled={disabled} />
        </Field>
        {!hide.variants && (
          <Field label="Variants (incl. control)">
            <NumberInput value={value.variants} onChange={(v) => set('variants', Math.max(2, Math.round(v ?? 2)))} disabled={disabled} min={2} step={1} />
          </Field>
        )}
        {!hide.coverage && (
          <Field label="Traffic in experiment">
            <NumberInput value={value.coverage} onChange={(v) => set('coverage', Math.min(1, Math.max(0.01, v ?? 1)))} scale={100} suffix="%" disabled={disabled} />
          </Field>
        )}
        {!hide.statsSettings && (
          <>
            <Field label="Significance level (α)" hint="False-positive rate you accept.">
              <NumberInput value={value.alpha} onChange={(v) => set('alpha', v ?? 0.05)} disabled={disabled} step={0.01} />
            </Field>
            <Field label="Power" hint="Chance of detecting a true MDE-sized effect.">
              <NumberInput value={value.power} onChange={(v) => set('power', v ?? 0.8)} scale={100} suffix="%" disabled={disabled} />
            </Field>
            <Field label="Analysis">
              <Segmented
                value={value.sequential ? 'seq' : 'fixed'}
                onChange={(v) => set('sequential', v === 'seq')}
                options={[
                  { value: 'seq', label: 'Sequential' },
                  { value: 'fixed', label: 'Fixed horizon' },
                ]}
                disabled={disabled}
              />
            </Field>
          </>
        )}
      </div>

      <div className="card" style={{ boxShadow: 'none', background: 'var(--surface-2)' }}>
        <div className="card-body">
          {plan.usersPerVariant ? (
            <div className="stack" style={{ gap: 14 }}>
              <div className="grid-3">
                <div>
                  <div className="muted small">Users per variant</div>
                  <div style={{ fontSize: 26, fontWeight: 650 }}>{fmtInt(plan.usersPerVariant)}</div>
                </div>
                <div>
                  <div className="muted small">Total users</div>
                  <div style={{ fontSize: 26, fontWeight: 650 }}>{fmtInt(plan.totalUsers)}</div>
                </div>
                <div>
                  <div className="muted small">Duration</div>
                  <div style={{ fontSize: 26, fontWeight: 650 }}>{plan.recommendedDays ? `${plan.recommendedDays} days` : '–'}</div>
                  {plan.days !== null && plan.recommendedDays !== null && (
                    <div className="subtle small">
                      {plan.days} days of traffic, rounded up to whole weeks{value.minDays > plan.days ? ` (minimum ${value.minDays})` : ''}
                    </div>
                  )}
                  {!value.dailyUsers && <div className="subtle small">Enter daily users to estimate</div>}
                </div>
              </div>
              {plan.fixedUsersPerVariant && plan.sequentialUsersPerVariant && (
                <p className="muted small">
                  {value.sequential
                    ? `Sequential testing needs ${fmtPct(plan.sequentialUsersPerVariant / plan.fixedUsersPerVariant - 1, 0)} more users than a fixed-horizon test (${fmtInt(plan.fixedUsersPerVariant)} per variant), but results are valid whenever you look and a larger true effect can be called early.`
                    : `A fixed-horizon test is the most efficient, but you must not act on results before reaching ${fmtInt(plan.fixedUsersPerVariant)} users per variant. Sequential testing would need ${fmtInt(plan.sequentialUsersPerVariant)} per variant and allow safe early stopping.`}
                  {value.variants > 2 && ` α is split across ${value.variants - 1} comparisons (Bonferroni).`}
                </p>
              )}
            </div>
          ) : (
            <p className="muted">Enter a baseline{prop ? '' : ', standard deviation'} and a minimum detectable effect to size the test.</p>
          )}
        </div>
      </div>

      {plan.curve.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          <div className="row spread">
            <div>
              <h3>Detectable effect by run time</h3>
              <div className="subtle small">Smallest relative lift detectable with {fmtPct(value.power, 0)} power if you stop after N days.</div>
            </div>
            <Segmented
              value={showTable ? 'table' : 'chart'}
              onChange={(v) => setShowTable(v === 'table')}
              options={[
                { value: 'chart', label: 'Chart' },
                { value: 'table', label: 'Table' },
              ]}
            />
          </div>
          {showTable ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Days</th>
                    <th className="right">Users per variant</th>
                    <th className="right">Detectable effect</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.curve
                    .filter((d) => d.days % 7 === 0 || d.days === plan.recommendedDays)
                    .map((d) => (
                      <tr key={d.days}>
                        <td className="num">{d.days}</td>
                        <td className="right num">{fmtInt(d.usersPerVariant)}</td>
                        <td className="right num">{Number.isFinite(d.mde) ? `±${fmtPct(d.mde, 1)}` : 'n/a'}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          ) : (
            <PowerCurve data={plan.curve} targetMde={value.mde} />
          )}
          <Callout>
            Assumes each day brings new users (returning users do not add sample), so real run times are usually a bit longer. Always run whole weeks.
          </Callout>
        </div>
      )}
    </div>
  );
}
