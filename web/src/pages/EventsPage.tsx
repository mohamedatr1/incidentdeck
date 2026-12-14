import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, queryString } from '../lib/api';
import type { EventRecord, Page, ServiceSummary } from '../types';
import { useDebouncedValue, usePageTitle } from '../lib/hooks';
import { formatShortDate, timeAgo, truncate } from '../lib/format';
import {
  Button,
  EmptyState,
  ErrorState,
  Input,
  PageHeader,
  Pagination,
  Select,
  SeverityBadge,
  TableSkeleton,
} from '../components/ui';
import { Icon } from '../components/Icon';
import { EventDrawer } from '../components/EventDrawer';

export function EventsPage() {
  usePageTitle('Events');
  const [params, setParams] = useSearchParams();
  const [selected, setSelected] = useState<EventRecord | null>(null);
  const urlQuery = params.get('q') ?? '';
  const [search, setSearch] = useState(urlQuery);
  const [environment, setEnvironment] = useState(params.get('environment') ?? '');
  const debouncedSearch = useDebouncedValue(search, 350);
  const page = Number(params.get('page') ?? '1');
  const service = params.get('service') ?? '';
  const severity = params.get('severity') ?? '';
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';

  useEffect(() => {
    if (urlQuery === search || urlQuery === debouncedSearch) return;
    setSearch(urlQuery);
  }, [urlQuery]);

  const urlEnvironment = params.get('environment') ?? '';
  useEffect(() => {
    if (urlEnvironment !== environment) setEnvironment(urlEnvironment);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlEnvironment]);

  useEffect(() => {
    if (debouncedSearch === (params.get('q') ?? '')) return;
    const next = new URLSearchParams(params);
    if (debouncedSearch.trim()) next.set('q', debouncedSearch.trim());
    else next.delete('q');
    next.delete('page');
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch]);

  const query = queryString({
    service,
    severity,
    environment: params.get('environment') ?? '',
    q: urlQuery,
    from,
    to,
    page,
    pageSize: 25,
  });

  const events = useQuery({
    queryKey: ['events', query],
    queryFn: () => api.get<Page<EventRecord>>(`/events${query}`),
    refetchInterval: 10_000,
    placeholderData: (previous) => previous,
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

  const hasFilters = Boolean(
    service || severity || environment || urlQuery || from || to,
  );

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow="Operate"
        title="Event explorer"
        description="Every accepted event, newest first. Inspect payload metadata without loading full histories."
        actions={
          <Button
            size="sm"
            variant="secondary"
            icon="refresh"
            loading={events.isFetching}
            onClick={() => void events.refetch()}
          >
            Refresh
          </Button>
        }
      />

      <div className="filter-panel">
        <div className="filter-row">
          <div className="search-field search-field-wide">
            <Icon name="search" size={15} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search message text…"
              aria-label="Search event messages"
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
            aria-label="Filter by service"
            value={service}
            onChange={(event) => updateParam('service', event.target.value)}
          >
            <option value="">All services</option>
            {(services.data?.services ?? []).map((item) => (
              <option value={item.name} key={item.id}>{item.name}</option>
            ))}
          </Select>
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
          <Input
            className="env-input"
            aria-label="Filter by environment"
            placeholder="environment"
            value={environment}
            onChange={(event) => setEnvironment(event.target.value)}
            onBlur={() => updateParam('environment', environment.trim())}
            onKeyDown={(event) => {
              if (event.key === 'Enter') updateParam('environment', environment.trim());
            }}
          />
          {hasFilters ? (
            <Button
              size="sm"
              variant="ghost"
              icon="close"
              onClick={() => {
                setSearch('');
                setEnvironment('');
                setParams(new URLSearchParams(), { replace: true });
              }}
            >
              Clear
            </Button>
          ) : null}
        </div>
        <div className="time-filter">
          <span className="time-filter-label"><Icon name="clock" size={13} /> Occurred between</span>
          <input
            type="datetime-local"
            className="input input-time"
            aria-label="From time"
            value={from ? toLocalInput(from) : ''}
            onChange={(event) =>
              updateParam('from', toIso(event.target.value))
            }
          />
          <span className="muted">and</span>
          <input
            type="datetime-local"
            className="input input-time"
            aria-label="To time"
            value={to ? toLocalInput(to) : ''}
            onChange={(event) =>
              updateParam('to', toIso(event.target.value))
            }
          />
          <span className="live-inline"><span className="live-dot" /> Live updates · refreshes every 10s</span>
        </div>
      </div>

      <div className="table-panel">
        <div className="table-meta">
          <span>
            {events.data ? `${events.data.total.toLocaleString()} event${events.data.total === 1 ? '' : 's'}` : 'Loading…'}
          </span>
          <span className="table-meta-note">Click a row for the complete payload</span>
        </div>
        {events.isError ? (
          <ErrorState
            message={events.error instanceof Error ? events.error.message : 'Unknown error'}
            onRetry={() => void events.refetch()}
          />
        ) : events.isLoading ? (
          <TableSkeleton rows={10} columns={5} />
        ) : events.data && events.data.items.length > 0 ? (
          <>
            <div className="table-wrap">
              <table className="data-table events-table">
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Severity</th>
                    <th scope="col">Service</th>
                    <th scope="col">Type</th>
                    <th scope="col">Message</th>
                    <th scope="col">Env</th>
                    <th scope="col" aria-label="Open" />
                  </tr>
                </thead>
                <tbody>
                  {events.data.items.map((event) => (
                    <tr
                      key={event.id}
                      className={`severity-rail severity-rail-${event.severity} clickable-row`}
                      onClick={() => setSelected(event)}
                    >
                      <td className="nowrap">
                        <div className="cell-title">
                          <span>{timeAgo(event.occurredAt)}</span>
                          <span className="cell-sub mono">{formatShortDate(event.occurredAt)}</span>
                        </div>
                      </td>
                      <td><SeverityBadge severity={event.severity} /></td>
                      <td><span className="mono">{event.service}</span></td>
                      <td><span className="mono cell-type">{event.eventType}</span></td>
                      <td className="message-cell" title={event.message}>{truncate(event.message, 110)}</td>
                      <td><span className="tag tag-mono">{event.environment}</span></td>
                      <td>
                        <button
                          type="button"
                          className="icon-button"
                          onClick={(click) => {
                            click.stopPropagation();
                            setSelected(event);
                          }}
                          aria-label="Open event detail"
                        >
                          <Icon name="chevronRight" size={15} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination
              page={events.data.page}
              totalPages={events.data.totalPages}
              total={events.data.total}
              pageSize={events.data.pageSize}
              noun="events"
              onPageChange={(next) => updateParam('page', String(next))}
            />
          </>
        ) : (
          <EmptyState
            icon="events"
            title={hasFilters ? 'No events match these filters' : 'No events ingested yet'}
            description={
              hasFilters
                ? 'Adjust the service, severity, environment or time range filters.'
                : 'Send events with an ingestion API key, or run npm run simulate to generate local traffic.'
            }
            action={
              hasFilters ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setSearch('');
                    setEnvironment('');
                    setParams(new URLSearchParams(), { replace: true });
                  }}
                >
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        )}
      </div>

      {selected ? <EventDrawer event={selected} onClose={() => setSelected(null)} /> : null}
    </div>
  );
}

function toIso(localValue: string): string {
  if (!localValue) return '';
  const date = new Date(localValue);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function toLocalInput(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}
