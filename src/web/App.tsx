import { useEffect, useState } from 'react';
import { api, ApiError, getToken, setToken, UNAUTHORIZED_EVENT } from './api';
import { ErrorCallout, Icon, Loading, ToastProvider, type IconName } from './components/ui';
import { ExperimentDetailPage } from './pages/ExperimentDetailPage';
import { ExperimentEditorPage } from './pages/ExperimentEditorPage';
import { ExperimentsPage } from './pages/ExperimentsPage';
import { IntegrationPage } from './pages/IntegrationPage';
import { MetricsPage } from './pages/MetricsPage';
import { PlannerPage } from './pages/PlannerPage';
import { useRoute } from './router';

type Theme = 'light' | 'dark' | null;

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.getAttribute('data-theme') as Theme) ?? null);
  const toggle = () => {
    const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const current = theme ?? (systemDark ? 'dark' : 'light');
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem('splitlab_theme', next);
    } catch {
      /* ignore */
    }
    setTheme(next);
  };
  return [theme, toggle];
}

function Login({ onDone }: { onDone: () => void }) {
  const [token, setTokenValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="login card">
      <div className="card-body stack" style={{ gap: 16, padding: 24 }}>
        <div className="brand" style={{ padding: 0 }}>
          <span className="brand-mark">
            <Icon name="flask" size={15} className="" />
          </span>
          Splitlab
        </div>
        <p className="muted">Enter the admin token configured on the server (ADMIN_TOKEN).</p>
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setToken(token.trim());
            try {
              await api('/api/settings');
              onDone();
            } catch (err) {
              setToken('');
              setError(err instanceof ApiError && err.status === 401 ? 'That token is not valid.' : (err as Error).message);
            }
          }}
        >
          <input type="password" autoFocus value={token} onChange={(e) => setTokenValue(e.target.value)} placeholder="Admin token" aria-label="Admin token" />
          <button className="btn primary" type="submit" disabled={!token.trim()}>
            Sign in
          </button>
        </form>
        {error && <ErrorCallout message={error} />}
      </div>
    </div>
  );
}

const nav: { href: string; label: string; icon: IconName; match: string }[] = [
  { href: '#/experiments', label: 'Experiments', icon: 'flask', match: 'experiments' },
  { href: '#/metrics', label: 'Metrics', icon: 'gauge', match: 'metrics' },
  { href: '#/planner', label: 'Planner', icon: 'calculator', match: 'planner' },
  { href: '#/integration', label: 'Integration', icon: 'plug', match: 'integration' },
];

export function App() {
  const route = useRoute();
  const [auth, setAuth] = useState<'checking' | 'ok' | 'required'>('checking');
  const [authEnabled, setAuthEnabled] = useState(false);
  const [theme, toggleTheme] = useTheme();

  useEffect(() => {
    api<{ authEnabled: boolean }>('/api/settings')
      .then((s) => {
        setAuthEnabled(s.authEnabled);
        setAuth('ok');
      })
      .catch((e) => setAuth(e instanceof ApiError && e.status === 401 ? 'required' : 'ok'));
    const onUnauthorized = () => setAuth('required');
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  if (auth === 'checking') return <Loading />;
  if (auth === 'required')
    return (
      <ToastProvider>
        <Login
          onDone={() => {
            setAuthEnabled(true);
            setAuth('ok');
          }}
        />
      </ToastProvider>
    );

  const [section = 'experiments', a, b] = route.path;
  let page: React.ReactNode;
  if (section === 'experiments' && a === 'new') page = <ExperimentEditorPage key="new" id={null} />;
  else if (section === 'experiments' && a && b === 'edit') page = <ExperimentEditorPage key={`edit-${a}`} id={a} />;
  else if (section === 'experiments' && a) page = <ExperimentDetailPage key={a} id={a} tab={route.query.get('tab')} />;
  else if (section === 'metrics') page = <MetricsPage />;
  else if (section === 'planner') page = <PlannerPage />;
  else if (section === 'integration') page = <IntegrationPage />;
  else page = <ExperimentsPage />;

  const isDark = theme ? theme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;

  return (
    <ToastProvider>
      <div className="app">
        <aside className="sidebar">
          <a href="#/experiments" className="brand" style={{ textDecoration: 'none' }}>
            <span className="brand-mark">
              <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 19V6h5.5v13zM13.5 19v-8.5H19V19z" fill="white" />
              </svg>
            </span>
            Splitlab
          </a>
          {nav.map((n) => (
            <a key={n.href} href={n.href} className={`nav-link ${section === n.match ? 'active' : ''}`}>
              <Icon name={n.icon} />
              {n.label}
            </a>
          ))}
          <div className="sidebar-footer">
            <button type="button" className="nav-link btn ghost" style={{ justifyContent: 'flex-start', height: 'auto' }} onClick={toggleTheme}>
              <Icon name={isDark ? 'sun' : 'moon'} />
              {isDark ? 'Light mode' : 'Dark mode'}
            </button>
            {authEnabled && getToken() && (
              <button
                type="button"
                className="nav-link btn ghost"
                style={{ justifyContent: 'flex-start', height: 'auto' }}
                onClick={() => {
                  setToken('');
                  setAuth('required');
                }}
              >
                <Icon name="logout" />
                Sign out
              </button>
            )}
          </div>
        </aside>
        <main className="main">{page}</main>
      </div>
    </ToastProvider>
  );
}
