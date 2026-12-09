import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import type { AuditRecord, Overview } from '../types';
import { usePageTitle } from '../lib/hooks';
import { formatDuration, formatNumber, humanizeAction, timeAgo } from '../lib/format';
import { PageHeader, Panel, Button, ErrorState, EmptyState, SeverityBadge } from '../components/ui';
import { IncidentRow } from '../components/IncidentRow';
import { EventVolumeChart } from '../components/EventVolumeChart';
import { Icon } from '../components/Icon';
import { useAuth } from '../context/AuthContext';

export function OverviewPage() {
  usePageTitle('Overview');
  const { user } = useAuth();
  const overview = useQuery({
    queryKey: ['overview'],
    queryFn: () => api.get<Overview>('/overview'),
    refetchInterval: 30_000,
  });
  const audit = useQuery({
    queryKey: ['audit', 'recent-overview'],
    queryFn: () => api.get<{ items: AuditRecord[] }>('/audit?page=1&pageSize=7'),
  });

  if (overview.isLoading) return <OverviewSkeleton />;
  if (overview.isError || !overview.data) {
    return (
      <>
        <PageHeader eyebrow="Operations" title="System overview" />
        <ErrorState
          message={overview.error instanceof Error ? overview.error.message : 'Unknown error'}
          onRetry={() => void overview.refetch()}
        />
      </>
    );
  }

  const data = overview.data;
  const active = data.recentIncidents.filter((incident) => incident.status !== 'resolved');
  const delta = data.events24h - data.eventsPrevious24h;
  const deltaPercent =
    data.eventsPrevious24h > 0 ? Math.round((delta / data.eventsPrevious24h) * 100) : null;

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow="Operations"
        title="System overview"
        description={`${data.organizationName} · ${formatNumber(data.services)} services · updated ${timeAgo(data.generatedAt)}`}
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon="refresh"
              onClick={() => {
                void overview.refetch();
                void audit.refetch();
              }}
              loading={overview.isFetching}
            >
              Refresh
            </Button>
            <Link className="button button-primary button-sm" to="/incidents?status=open">
              Open queue
              <Icon name="arrowUpRight" size={15} />
            </Link>
          </>
        }
      />

      <section className="metric-strip" aria-label="Key operational metrics">
        <div className="metric">
          <span className="metric-label">Active incidents</span>
          <div className="metric-value-row">
            <strong>{formatNumber(data.activeIncidents)}</strong>
            <span className="metric-unit">incidents</span>
          </div>
          <div className="metric-sub">
            <span>{data.countsByStatus.open} open</span>
            <span>{data.countsByStatus.acknowledged} acknowledged</span>
          </div>
        </div>
        <div className="metric">
          <span className="metric-label">Critical active</span>
          <div className="metric-value-row">
            <strong className={data.activeBySeverity.critical > 0 ? 'metric-critical' : ''}>
              {formatNumber(data.activeBySeverity.critical)}
            </strong>
            <span className="metric-unit">critical</span>
          </div>
          <div className="metric-sub">
            <span>{data.activeBySeverity.error} error</span>
            <span>{data.activeBySeverity.warning} warning</span>
          </div>
        </div>
        <div className="metric">
          <span className="metric-label">Events · 24h</span>
          <div className="metric-value-row">
            <strong>{formatNumber(data.events24h)}</strong>
            {deltaPercent !== null ? (
              <span className={`metric-delta ${delta > 0 ? 'delta-up' : 'delta-down'}`}>
                {delta > 0 ? '+' : ''}
                {deltaPercent}%
              </span>
            ) : null}
          </div>
          <div className="metric-sub">
            <span>{data.eventsBySeverity24h.error + data.eventsBySeverity24h.critical} error+</span>
            <span>{formatNumber(data.firings24h)} rule firings</span>
          </div>
        </div>
        <div className="metric">
          <span className="metric-label">Avg. acknowledge</span>
          <div className="metric-value-row">
            <strong>{formatDuration(data.mttaSeconds)}</strong>
            <span className="metric-unit">30d</span>
          </div>
          <div className="metric-sub">
            <span>MTTR {formatDuration(data.mttrSeconds)}</span>
            <span>{data.resolvedLast24h} resolved 24h</span>
          </div>
        </div>
      </section>

      <div className="overview-grid">
        <Panel
          title="Incident queue"
          action={
            <Link to="/incidents" className="text-link">
              All incidents <Icon name="chevronRight" size={13} />
            </Link>
          }
          flush
          className="queue-panel"
        >
          {active.length === 0 ? (
            <EmptyState
              icon="check"
              title="No active incidents"
              description="The queue is clear. New alerts from enabled rules will appear here."
              action={
                <Link to="/rules" className="button button-secondary button-sm">
                  Review alert rules
                </Link>
              }
            />
          ) : (
            <div className="incident-list">
              {active.slice(0, 5).map((incident) => (
                <IncidentRow key={incident.id} incident={incident} compact />
              ))}
            </div>
          )}
        </Panel>

        <Panel title="Event volume" action={<span className="panel-caption">hourly · UTC</span>}>
          <EventVolumeChart data={data.hourlyEvents} />
          <div className="severity-legend">
            <SeverityBadge severity="critical" />
            <span>{data.eventsBySeverity24h.critical}</span>
            <SeverityBadge severity="error" />
            <span>{data.eventsBySeverity24h.error}</span>
            <SeverityBadge severity="warning" />
            <span>{data.eventsBySeverity24h.warning}</span>
            <SeverityBadge severity="info" />
            <span>{data.eventsBySeverity24h.info}</span>
          </div>
        </Panel>
      </div>

      <div className="overview-lower">
        <Panel
          title="Noisiest services"
          action={
            <Link to="/events" className="text-link">
              Event explorer <Icon name="chevronRight" size={13} />
            </Link>
          }
          flush
        >
          {data.topServices.length === 0 ? (
            <EmptyState
              compact
              icon="server"
              title="No events yet"
              description="Send events through the ingestion API or run the simulator."
            />
          ) : (
            <div className="noisy-list">
              {data.topServices.map((service) => {
                const maximum = data.topServices[0]?.count ?? 1;
                return (
                  <Link to={`/events?service=${encodeURIComponent(service.service)}`} className="noisy-row" key={service.service}>
                    <div className="noisy-top">
                      <span className="noisy-name">{service.service}</span>
                      <span className="mono muted">{formatNumber(service.count)}</span>
                    </div>
                    <div className="noisy-bar">
                      <span style={{ width: `${Math.max(4, (service.count / maximum) * 100)}%` }} />
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </Panel>

        <Panel
          title="Rule engine"
          action={<Link to="/rules" className="text-link">Manage rules <Icon name="chevronRight" size={13} /></Link>}
        >
          <div className="engine-facts">
            <div>
              <span className="fact-label">Enabled rules</span>
              <strong>{data.enabledRules}</strong>
            </div>
            <div>
              <span className="fact-label">Firings · 24h</span>
              <strong>{data.firings24h}</strong>
            </div>
            <div>
              <span className="fact-label">Audit entries · 24h</span>
              <strong>{data.auditEvents24h}</strong>
            </div>
          </div>
          <p className="engine-note">
            <span className="live-dot" />
            Background evaluation is active. Rules are evaluated on ingestion and on a recurring sweep.
          </p>
          {user?.role === 'viewer' ? (
            <p className="readonly-note">Your viewer role provides read-only access.</p>
          ) : null}
        </Panel>

        <Panel title="Recent activity" flush action={<Link to="/audit" className="text-link">Audit <Icon name="chevronRight" size={13} /></Link>}>
          {audit.isLoading ? (
            <div className="mini-skeleton">
              <span /><span /><span /><span />
            </div>
          ) : audit.data?.items.length ? (
            <div className="audit-mini">
              {audit.data.items.slice(0, 6).map((entry) => (
                <div className="audit-mini-row" key={entry.id}>
                  <span className="audit-mini-dot" />
                  <div>
                    <strong>{humanizeAction(entry.action)}</strong>
                    <span>
                      {entry.actorLabel} · {timeAgo(entry.createdAt)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState compact icon="audit" title="No audit entries" description="Administrative and incident actions will be recorded here." />
          )}
        </Panel>
      </div>
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <div className="skeleton-cell" style={{ width: 90, height: 10, marginBottom: 14 }} />
          <div className="skeleton-cell" style={{ width: 280, height: 30, marginBottom: 10 }} />
          <div className="skeleton-cell" style={{ width: 360, height: 12 }} />
        </div>
      </div>
      <div className="metric-strip">
        {Array.from({ length: 4 }, (_, index) => (
          <div className="metric" key={index}>
            <div className="skeleton-cell" style={{ width: 90, height: 10, marginBottom: 16 }} />
            <div className="skeleton-cell" style={{ width: 70, height: 30, marginBottom: 12 }} />
            <div className="skeleton-cell" style={{ width: 120, height: 11 }} />
          </div>
        ))}
      </div>
      <div className="overview-grid">
        <Panel><div className="skeleton-cell" style={{ height: 280 }} /></Panel>
        <Panel><div className="skeleton-cell" style={{ height: 280 }} /></Panel>
      </div>
    </div>
  );
}
