import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, queryString } from '../lib/api';
import type { Incident, Page, ServiceSummary } from '../types';
import { useDebouncedValue, usePageTitle } from '../lib/hooks';
import { formatShortDate, incidentReference, statusLabel, timeAgo } from '../lib/format';
import {
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  Pagination,
  Select,
  SeverityBadge,
  StatusBadge,
  TableSkeleton,
} from '../components/ui';
import { Icon } from '../components/Icon';

const STATUS_TABS = [
  { value: '', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'acknowledged', label: 'Acknowledged' },
  { value: 'resolved', label: 'Resolved' },
];

export function IncidentsPage() {
  usePageTitle('Incidents');
  const [params, setParams] = useSearchParams();
  const urlQuery = params.get('q') ?? '';
  const [search, setSearch] = useState(urlQuery);
  const debouncedSearch = useDebouncedValue(search, 350);
  const page = Number(params.get('page') ?? '1');
  const status = params.get('status') ?? '';
  const severity = params.get('severity') ?? '';
  const service = params.get('service') ?? '';
  const assignedTo = params.get('assignedTo') ?? '';

  useEffect(() => {
    if (urlQuery === search || urlQuery === debouncedSearch) return;
    setSearch(urlQuery);
  }, [urlQuery]);

  useEffect(() => {
    if (debouncedSearch === (params.get('q') ?? '')) return;
    const next = new URLSearchParams(params);
    if (debouncedSearch.trim()) next.set('q', debouncedSearch.trim());
    else next.delete('q');
    next.delete('page');
    setParams(next, { replace: true });
    // params intentionally omitted: this effect reacts to debounced input only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch]);

  const query = queryString({
    status,
    severity,
    service,
    assignedTo,
    q: urlQuery,
    page,
    pageSize: 25,
  });

  const incidents = useQuery({
    queryKey: ['incidents', query],
    queryFn: () => api.get<Page<Incident>>(`/incidents${query}`),
    placeholderData: (previous) => previous,
    refetchInterval: 10_000,
  });
  const services = useQuery({
    queryKey: ['services'],
    queryFn: () => api.get<{ services: ServiceSummary[] }>('/services'),
  });

  function updateParam(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    setParams(next, { replace: true });
  }

  const hasFilters = Boolean(status || severity || service || assignedTo || urlQuery);

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow="Operate"
        title="Incident queue"
        description="Active and historical incidents across every service, ordered by most recent activity."
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              icon="refresh"
              loading={incidents.isFetching}
              onClick={() => void incidents.refetch()}
            >
              Refresh
            </Button>
            <Link className="button button-secondary button-sm" to="/events">
              Inspect events
              <Icon name="events" size={15} />
            </Link>
          </>
        }
      />

      <div className="filter-panel">
        <div className="status-tabs" role="tablist" aria-label="Incident status filter">
          {STATUS_TABS.map((tab) => (
            <button
              key={tab.value || 'all'}
              type="button"
              role="tab"
              aria-selected={status === tab.value}
              className={`status-tab${status === tab.value ? ' status-tab-active' : ''}`}
              onClick={() => updateParam('status', tab.value)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="filter-row">
          <div className="search-field">
            <Icon name="search" size={15} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search title, reference, service…"
              aria-label="Search incidents"
            />
            {search ? (
              <button
                type="button"
                className="search-clear"
                onClick={() => {
                  setSearch('');
                  updateParam('q', '');
                }}
                aria-label="Clear search"
              >
                <Icon name="close" size={13} />
              </button>
            ) : null}
          </div>
          <Select
            aria-label="Filter by severity"
            value={severity}
            onChange={(event) => updateParam('severity', event.target.value)}
          >
            <option value="">All severities</option>
            <option value="critical">Critical</option>
            <option value="error">Error</option>
            <option value="warning">Warning</option>
            <option value="info">Info</option>
          </Select>
          <Select
            aria-label="Filter by service"
            value={service}
            onChange={(event) => updateParam('service', event.target.value)}
          >
            <option value="">All services</option>
            {(services.data?.services ?? []).map((item) => (
              <option value={item.name} key={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Filter by assignee"
            value={assignedTo}
            onChange={(event) => updateParam('assignedTo', event.target.value)}
          >
            <option value="">Any assignee</option>
            <option value="me">Assigned to me</option>
            <option value="unassigned">Unassigned</option>
          </Select>
          {hasFilters ? (
            <Button
              variant="ghost"
              size="sm"
              icon="close"
              onClick={() => {
                setSearch('');
                setParams(new URLSearchParams(), { replace: true });
              }}
            >
              Clear
            </Button>
          ) : null}
        </div>
      </div>

      <div className="table-panel">
        <div className="table-meta">
          <span>
            {incidents.data ? `${incidents.data.total.toLocaleString()} incident${incidents.data.total === 1 ? '' : 's'}` : 'Loading…'}
          </span>
          <span className="table-meta-note">Severity rail reflects current severity</span>
        </div>
        {incidents.isError ? (
          <ErrorState
            message={incidents.error instanceof Error ? incidents.error.message : 'Unknown error'}
            onRetry={() => void incidents.refetch()}
          />
        ) : incidents.isLoading ? (
          <TableSkeleton rows={8} columns={5} />
        ) : incidents.data && incidents.data.items.length > 0 ? (
          <>
            <div className="table-wrap">
              <table className="data-table incident-table">
                <thead>
                  <tr>
                    <th scope="col" className="th-severity">Severity</th>
                    <th scope="col">Incident</th>
                    <th scope="col">Service</th>
                    <th scope="col">Status</th>
                    <th scope="col">Assignee</th>
                    <th scope="col">Updated</th>
                    <th scope="col" aria-label="Open" />
                  </tr>
                </thead>
                <tbody>
                  {incidents.data.items.map((incident) => (
                    <tr key={incident.id} className={`severity-rail severity-rail-${incident.severity}`}>
                      <td>
                        <SeverityBadge severity={incident.severity} />
                      </td>
                      <td>
                        <div className="cell-title">
                          <Link to={`/incidents/${incident.id}`}>{incident.title}</Link>
                          <span className="cell-sub">
                            {incidentReference(incident.id)} · {incident.environment}
                            <span className={`mobile-status mobile-status-${incident.status}`}>
                              {statusLabel(incident.status)}
                            </span>
                          </span>
                        </div>
                      </td>
                      <td><span className="mono">{incident.service}</span></td>
                      <td><StatusBadge status={incident.status} /></td>
                      <td className="muted">{incident.assignedToName ?? 'Unassigned'}</td>
                      <td>
                        <div className="cell-title">
                          <span>{timeAgo(incident.updatedAt)}</span>
                          <span className="cell-sub mono">{formatShortDate(incident.updatedAt)}</span>
                        </div>
                      </td>
                      <td>
                        <Link
                          className="icon-button"
                          to={`/incidents/${incident.id}`}
                          aria-label={`Open ${incidentReference(incident.id)}`}
                        >
                          <Icon name="chevronRight" size={15} />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination
              page={incidents.data.page}
              totalPages={incidents.data.totalPages}
              total={incidents.data.total}
              pageSize={incidents.data.pageSize}
              noun="incidents"
              onPageChange={(next) => updateParam('page', String(next))}
            />
          </>
        ) : (
          <EmptyState
            icon="incidents"
            title={hasFilters ? 'No incidents match these filters' : 'No incidents yet'}
            description={
              hasFilters
                ? 'Adjust filters or clear the search to widen the incident queue.'
                : 'Incidents are created automatically when an enabled alert rule threshold is met.'
            }
            action={
              hasFilters ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setSearch('');
                    setParams(new URLSearchParams(), { replace: true });
                  }}
                >
                  Clear filters
                </Button>
              ) : (
                <Link to="/rules" className="button button-primary button-sm">
                  Configure alert rules
                </Link>
              )
            }
          />
        )}
      </div>
    </div>
  );
}
