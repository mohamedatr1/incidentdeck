import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { PublicStatus } from '../types';
import { usePageTitle } from '../lib/hooks';
import { formatDateTime } from '../lib/format';
import { BrandMark } from '../components/Layout';
import { ErrorState, Tag } from '../components/ui';

/** Public, unauthenticated status page backed by GET /api/public/status. */
export function StatusPage() {
  usePageTitle('Status');
  const status = useQuery({
    queryKey: ['public-status'],
    queryFn: () => api.get<PublicStatus>('/public/status'),
    refetchInterval: 30_000,
  });

  return (
    <div className="status-shell">
      <header className="status-head">
        <BrandMark large />
        <div>
          <strong>IncidentDeck status</strong>
          <span>{status.data?.organizationName ?? 'Local Operations'}</span>
        </div>
      </header>
      <main className="main-content status-main">
        {status.isLoading ? (
          <p className="muted">Checking status…</p>
        ) : status.isError || !status.data ? (
          <ErrorState
            message={status.error instanceof Error ? status.error.message : 'Status unavailable'}
            onRetry={() => void status.refetch()}
          />
        ) : (
          <div className="page-stack">
            <section className="panel status-hero">
              <div className="panel-body">
                <span className="eyebrow">Current status</span>
                <h1 className="status-title">
                  <span className={`state-dot ${status.data.status === 'operational' ? 'state-on' : ''}`} style={status.data.status === 'degraded' ? { color: 'var(--critical)' } : undefined}>
                    {status.data.status === 'operational' ? 'All services operational' : 'Active incidents in progress'}
                  </span>
                </h1>
                <p className="muted small">
                  {status.data.totals.activeIncidents} active incident{status.data.totals.activeIncidents === 1 ? '' : 's'} across {status.data.totals.services} service{status.data.totals.services === 1 ? '' : 's'} · updated {formatDateTime(status.data.generatedAt)}
                </p>
              </div>
            </section>

            <section className="panel" aria-label="Service status">
              <div className="panel-head"><h2>Services</h2></div>
              {status.data.services.length === 0 ? (
                <p className="empty-inline">No services registered yet.</p>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr><th scope="col">Service</th><th scope="col">Status</th><th scope="col">Active incidents</th></tr>
                    </thead>
                    <tbody>
                      {status.data.services.map((service) => (
                        <tr key={service.name}>
                          <td>
                            <div className="cell-title">
                              <strong>{service.displayName}</strong>
                              <span className="cell-sub mono">{service.name}</span>
                            </div>
                          </td>
                          <td>
                            <Tag>{service.status === 'operational' ? 'Operational' : 'Degraded'}</Tag>
                          </td>
                          <td className="mono">{service.activeIncidents}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
