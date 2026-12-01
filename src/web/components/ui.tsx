import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { ExperimentStatus } from '../../shared/models';
import type { Outcome, Verdict } from '../../stats';

/* ------------------------------------------------------------------- icons */

const paths = {
  flask: 'M9 3h6M10 3v6l-5.5 9.5A1.5 1.5 0 0 0 5.8 21h12.4a1.5 1.5 0 0 0 1.3-2.5L14 9V3M7.5 15h9',
  gauge: 'M4 19a9 9 0 1 1 16 0M12 13l4-4M12 13a1.5 1.5 0 1 0 0 .01',
  calculator: 'M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM8 7h8M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01',
  plug: 'M9 7V3M15 7V3M6 7h12v4a6 6 0 0 1-12 0zM12 17v4',
  plus: 'M12 5v14M5 12h14',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  checkCircle: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8 12.5l2.7 2.7L16 10',
  x: 'M6 6l12 12M18 6L6 18',
  xCircle: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9 9l6 6M15 9l-6 6',
  alert: 'M12 4l9 16H3zM12 10v4M12 17h.01',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  minus: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8 12h8',
  refresh: 'M20 11a8 8 0 0 0-14.8-4M4 4v4h4M4 13a8 8 0 0 0 14.8 4M20 20v-4h-4',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v10H6z',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  play: 'M8 5v14l11-7z',
  stop: 'M7 7h10v10H7z',
  archive: 'M4 5h16v4H4zM5 9v10h14V9M10 13h4',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  logout: 'M15 4h4v16h-4M10 17l5-5-5-5M15 12H3',
  trophy: 'M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM7 6H4v1a3 3 0 0 0 3 3M17 6h3v1a3 3 0 0 1-3 3',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

/* ----------------------------------------------------------------- badges */

const statusMeta: Record<ExperimentStatus, { label: string; cls: string }> = {
  draft: { label: 'Draft', cls: '' },
  running: { label: 'Running', cls: 'accent' },
  stopped: { label: 'Stopped', cls: '' },
  archived: { label: 'Archived', cls: '' },
};

export function StatusBadge({ status }: { status: ExperimentStatus }) {
  const m = statusMeta[status];
  return (
    <span className={`badge ${m.cls}`}>
      <span className="status-dot" />
      {m.label}
    </span>
  );
}

export function OutcomeBadge({ outcome }: { outcome: Outcome | null }) {
  if (!outcome) return <span className="badge">Baseline</span>;
  if (outcome === 'winning')
    return (
      <span className="badge good">
        <Icon name="check" size={13} /> Better
      </span>
    );
  if (outcome === 'losing')
    return (
      <span className="badge bad">
        <Icon name="x" size={13} /> Worse
      </span>
    );
  return (
    <span className="badge">
      <Icon name="minus" size={13} /> Inconclusive
    </span>
  );
}

export const verdictMeta: Record<Verdict, { label: string; tone: 'good' | 'bad' | 'warn' | 'info'; icon: IconName }> = {
  ship: { label: 'Ship', tone: 'good', icon: 'trophy' },
  keep_running: { label: 'Keep running', tone: 'info', icon: 'clock' },
  no_data: { label: 'No data', tone: 'warn', icon: 'alert' },
  srm: { label: 'SRM: invalid', tone: 'bad', icon: 'alert' },
  keep_control: { label: 'Keep control', tone: 'bad', icon: 'xCircle' },
  no_difference: { label: 'No difference', tone: 'info', icon: 'minus' },
  guardrail_failure: { label: 'Guardrail failed', tone: 'warn', icon: 'alert' },
};

export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const m = verdictMeta[verdict];
  const cls = m.tone === 'info' ? '' : m.tone;
  return (
    <span className={`badge ${cls}`}>
      <Icon name={m.icon} size={13} /> {m.label}
    </span>
  );
}

/* ------------------------------------------------------------------ cards */

export function Card({ title, sub, actions, children, bodyClass }: { title?: ReactNode; sub?: ReactNode; actions?: ReactNode; children: ReactNode; bodyClass?: string }) {
  return (
    <section className="card">
      {(title || actions) && (
        <div className="card-header">
          <div>
            {title && <h2>{title}</h2>}
            {sub && <div className="sub">{sub}</div>}
          </div>
          {actions && <div className="row">{actions}</div>}
        </div>
      )}
      <div className={`card-body ${bodyClass ?? ''}`}>{children}</div>
    </section>
  );
}

export function Field({ label, hint, error, children, htmlFor }: { label: ReactNode; hint?: ReactNode; error?: string | null; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {error ? <div className="error">{error}</div> : hint ? <div className="hint">{hint}</div> : null}
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, disabled }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; disabled?: boolean }) {
  return (
    <div className="segmented" role="radiogroup">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} className={value === o.value ? 'active' : ''} disabled={disabled} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Spinner() {
  return <div className="spinner" role="status" aria-label="Loading" />;
}

export function Loading() {
  return (
    <div className="empty">
      <Spinner />
    </div>
  );
}

export function ErrorCallout({ message }: { message: string }) {
  return (
    <div className="callout bad" role="alert">
      <Icon name="alert" />
      <div>{message}</div>
    </div>
  );
}

export function Callout({ tone = 'info', icon = 'info', children }: { tone?: 'info' | 'warn' | 'bad'; icon?: IconName; children: ReactNode }) {
  return (
    <div className={`callout ${tone === 'info' ? '' : tone}`}>
      <Icon name={icon} />
      <div>{children}</div>
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      {children && <p style={{ maxWidth: 460 }}>{children}</p>}
      {action}
    </div>
  );
}

/* ------------------------------------------------------------------- code */

export function CodeBlock({ code }: { code: string }) {
  const toast = useToast();
  return (
    <pre className="code">
      <button
        type="button"
        className="btn sm code-copy"
        onClick={() => {
          void navigator.clipboard?.writeText(code).then(() => toast('Copied to clipboard'));
        }}
      >
        <Icon name="copy" size={13} /> Copy
      </button>
      <code>{code}</code>
    </pre>
  );
}

/* ------------------------------------------------------------------ modal */

export function Modal({ title, onClose, children, footer }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-header">
          <h2>{title}</h2>
          <button type="button" className="btn ghost icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ toast */

const ToastContext = createContext<(msg: string) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<string | null>(null);
  const show = useCallback((m: string) => setMsg(m), []);
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), 2600);
    return () => clearTimeout(t);
  }, [msg]);
  return (
    <ToastContext.Provider value={show}>
      {children}
      {msg && (
        <div className="toast" role="status">
          {msg}
        </div>
      )}
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);
