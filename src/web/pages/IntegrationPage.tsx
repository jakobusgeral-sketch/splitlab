import { useState } from 'react';
import type { LiveEvent } from '../../server/ingest';
import { useApi } from '../api';
import { browserSnippet, hashingSpec, nodeSnippet, restSnippet } from '../components/snippets';
import { Card, CodeBlock, Icon, Segmented, useToast } from '../components/ui';
import { fmtAgo, fmtInt, fmtNumber } from '../format';

export function IntegrationPage() {
  const settings = useApi<{ clientKey: string; authEnabled: boolean; analysisIntervalMinutes: number }>('/api/settings');
  const [paused, setPaused] = useState(false);
  const live = useApi<LiveEvent[]>('/api/events/live?limit=60', { pollMs: paused ? 0 : 2000 });
  const names = useApi<{ name: string; count: number; lastSeen: number }[]>('/api/events/names?days=30');
  const [lang, setLang] = useState<'browser' | 'node' | 'rest' | 'other'>('browser');
  const key = settings.data?.clientKey ?? 'sdk_…';
  const toast = useToast();

  return (
    <div className="page">
      <div className="page-header">
        <div className="titles">
          <h1>Integration</h1>
          <p className="muted">Connect your app: assign users with the SDK, log exposures where variants render, and track the events your metrics use.</p>
        </div>
      </div>

      <Card title="SDK client key" sub="Public key for SDKs (safe to ship in browser code). Admin access uses the separate ADMIN_TOKEN.">
        <div className="row">
          <code className="mono" style={{ fontSize: 14, padding: '6px 10px', background: 'var(--surface-2)', borderRadius: 6 }}>
            {key}
          </code>
          <button className="btn sm" onClick={() => void navigator.clipboard?.writeText(key).then(() => toast('Copied'))}>
            <Icon name="copy" size={13} /> Copy
          </button>
        </div>
      </Card>

      <Card
        title="Quick start"
        actions={
          <Segmented
            value={lang}
            onChange={setLang}
            options={[
              { value: 'browser', label: 'Browser' },
              { value: 'node', label: 'Node.js' },
              { value: 'rest', label: 'REST' },
              { value: 'other', label: 'Other languages' },
            ]}
          />
        }
      >
        <CodeBlock code={lang === 'browser' ? browserSnippet(key) : lang === 'node' ? nodeSnippet(key) : lang === 'rest' ? restSnippet(key) : hashingSpec} />
        <ul className="muted small" style={{ margin: '14px 0 0', paddingLeft: 18 }}>
          <li>Call getVariant() at the point the variant is shown: exposures are what define who is in the analysis.</li>
          <li>Use the same user id everywhere (browser and backend), or conversions cannot be joined to exposures.</li>
          <li>Track a page_view or session event too: it gives the planner a population to compute baselines from.</li>
          <li>Client-side tests can flicker; render server-side or hide the element until init() resolves.</li>
        </ul>
      </Card>

      <div className="grid-2" style={{ alignItems: 'start' }}>
        <Card
          title="Live events"
          sub="Most recent events received by this server (in memory)."
          actions={
            <button className="btn sm" onClick={() => setPaused(!paused)}>
              {paused ? 'Resume' : 'Pause'}
            </button>
          }
          bodyClass="tight"
        >
          {live.data && live.data.length === 0 ? (
            <p className="muted card-body">Waiting for events… open your app with the SDK installed.</p>
          ) : (
            <div className="table-wrap" style={{ maxHeight: 460, overflowY: 'auto' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Received</th>
                    <th>Event</th>
                    <th>User</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(live.data ?? []).map((e, i) => (
                    <tr key={`${e.receivedAt}-${i}`}>
                      <td className="nowrap subtle small">{fmtAgo(e.receivedAt)}</td>
                      <td className="small">
                        {e.type === 'exposure' ? (
                          <>
                            <span className="badge accent">exposure</span> <span className="mono">{e.name}</span> → <span className="mono">{e.variant}</span>
                          </>
                        ) : (
                          <>
                            <span className="mono">{e.name}</span>
                            {e.value !== undefined && <span className="subtle"> = {fmtNumber(e.value)}</span>}
                          </>
                        )}
                      </td>
                      <td className="mono small" style={{ maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {e.userId}
                      </td>
                      <td>
                        {e.status === 'accepted' ? (
                          <span className="badge good">
                            <Icon name="check" size={12} /> ok
                          </span>
                        ) : (
                          <span className="badge bad" title={e.reason}>
                            <Icon name="x" size={12} /> {e.reason?.replace(/_/g, ' ')}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <Card title="Event names" sub="Seen in the last 30 days. Use these when defining metrics." bodyClass="tight">
          <div className="table-wrap" style={{ maxHeight: 460, overflowY: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Event</th>
                  <th className="right">Count</th>
                  <th>Last seen</th>
                </tr>
              </thead>
              <tbody>
                {(names.data ?? []).map((n) => (
                  <tr key={n.name}>
                    <td className="mono small">{n.name}</td>
                    <td className="right num">{fmtInt(n.count)}</td>
                    <td className="subtle small">{fmtAgo(n.lastSeen)}</td>
                  </tr>
                ))}
                {names.data && names.data.length === 0 && (
                  <tr>
                    <td colSpan={3} className="muted">
                      No events yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </div>
  );
}
