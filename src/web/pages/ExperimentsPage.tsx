import { useState } from 'react';
import type { ExperimentStatus, ExperimentSummary, Metric } from '../../shared/models';
import { useApi } from '../api';
import { Meter } from '../components/charts';
import { Card, EmptyState, ErrorCallout, Icon, Loading, Segmented, StatusBadge, VerdictBadge } from '../components/ui';
import { fmtDate, fmtInt, fmtSignedPct } from '../format';
import { navigate } from '../router';

type Filter = 'all' | ExperimentStatus;

export function ExperimentsPage() {
  const [showArchived, setShowArchived] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const list = useApi<ExperimentSummary[]>(`/api/experiments${showArchived ? '?archived=1' : ''}`);
  const metrics = useApi<Metric[]>('/api/metrics');
  const metricName = (id: string) => metrics.data?.find((m) => m.id === id)?.name ?? '…';
  const rows = (list.data ?? []).filter((e) => filter === 'all' || e.status === filter);
  const counts = (s: ExperimentStatus) => (list.data ?? []).filter((e) => e.status === s).length;

  return (
    <div className="page">
      <div className="page-header">
        <div className="titles">
          <h1>Experiments</h1>
          <p className="muted">Design, run and analyse A/B tests with pre-registered metrics and trustworthy statistics.</p>
        </div>
        <a className="btn primary" href="#/experiments/new">
          <Icon name="plus" /> New experiment
        </a>
      </div>

      <div className="filter-row">
        <Segmented<Filter>
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: `All (${(list.data ?? []).length})` },
            { value: 'running', label: `Running (${counts('running')})` },
            { value: 'draft', label: `Drafts (${counts('draft')})` },
            { value: 'stopped', label: `Stopped (${counts('stopped')})` },
          ]}
        />
        <label className="checkbox small muted">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived
        </label>
      </div>

      {list.error && <ErrorCallout message={list.error} />}
      {!list.data && list.loading ? (
        <Loading />
      ) : (
        <Card bodyClass="tight">
          {rows.length === 0 ? (
            <EmptyState
              title={list.data?.length ? 'Nothing matches this filter' : 'No experiments yet'}
              action={
                !list.data?.length && (
                  <a className="btn primary" href="#/experiments/new">
                    <Icon name="plus" /> Create your first experiment
                  </a>
                )
              }
            >
              {!list.data?.length && (
                <>
                  Start by defining metrics, then design an experiment around one primary metric. Want sample data? Run <code>npm run seed:demo</code>.
                </>
              )}
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Experiment</th>
                    <th>Status</th>
                    <th>Primary metric</th>
                    <th>Result</th>
                    <th style={{ width: 150 }}>Progress</th>
                    <th className="right">Users</th>
                    <th>Started</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((e) => (
                    <tr key={e.id} className="clickable" onClick={() => navigate(`/experiments/${e.id}`)}>
                      <td>
                        <a href={`#/experiments/${e.id}`} onClick={(ev) => ev.stopPropagation()} style={{ fontWeight: 600, color: 'var(--text)' }}>
                          {e.name}
                        </a>
                        <div className="subtle mono small">{e.key}</div>
                      </td>
                      <td>
                        <StatusBadge status={e.status} />
                      </td>
                      <td className="muted">{metricName(e.primaryMetricId)}</td>
                      <td>
                        {e.latest ? (
                          <div className="stack" style={{ gap: 4 }}>
                            <VerdictBadge verdict={e.latest.verdict} />
                            {e.latest.primaryLift.length > 0 && (
                              <span className="subtle small num">
                                {e.latest.primaryLift.map((l) => `${l.variant} ${fmtSignedPct(l.lift)}`).join(' · ')}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="subtle">{e.status === 'draft' ? 'Not started' : '–'}</span>
                        )}
                      </td>
                      <td>
                        {e.latest && e.status === 'running' ? (
                          <>
                            <span className="small num">{Math.round(e.latest.progress * 100)}%</span>
                            <Meter value={e.latest.progress} label={`${e.name} progress`} />
                          </>
                        ) : e.status === 'stopped' && e.decision ? (
                          <span className="small muted">{e.decision.outcome === 'shipped' ? `Shipped ${e.variants.find((v) => v.key === e.decision!.variantKey)?.name ?? ''}` : e.decision.outcome.replace('_', ' ')}</span>
                        ) : (
                          <span className="subtle">–</span>
                        )}
                      </td>
                      <td className="right num">{e.latest ? fmtInt(e.latest.totalUsers) : '–'}</td>
                      <td className="muted nowrap">{fmtDate(e.startedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
