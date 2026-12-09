import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, queryString } from '../lib/api';
import type { AuditRecord, Page } from '../types';
import { useDebouncedValue, usePageTitle } from '../lib/hooks';
import { formatDateTime, humanizeAction, timeAgo, truncate } from '../lib/format';
import {
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  Pagination,
  Select,
  TableSkeleton,
} from '../components/ui';
import { Modal } from '../components/Modal';
import { Icon } from '../components/Icon';

const ACTION_GROUPS = [
  { value: '', label: 'All actions' },
  { value: 'incident.', label: 'Incident lifecycle' },
  { value: 'rule.', label: 'Alert rules' },
  { value: 'auth.', label: 'Authentication' },
  { value: 'service.', label: 'Services' },
  { value: 'api_key.', label: 'API keys' },
  { value: 'user.', label: 'Users' },
  { value: 'settings.', label: 'Settings' },
];

function summarize(entry: AuditRecord): string {
  const details = entry.details;
  const text = (key: string) => (typeof details[key] === 'string' ? (details[key] as string) : null);
  switch (entry.action) {
    case 'incident.acknowledged':
      return `${text('from') ?? 'open'} → acknowledged`;
    case 'incident.resolved':
      return text('resolutionSummary') ?? 'Incident resolved';
    case 'incident.reopened':
      return details.automatic === true
        ? 'Automatic reopen within window'
        : text('reason') ?? 'Manually reopened';
    case 'incident.severity_changed':
      return `${text('from') ?? '—'} → ${text('to') ?? '—'}`;
    case 'incident.assigned':
      return text('assigneeName') ? `Assigned to ${text('assigneeName')}` : 'Responder unassigned';
    case 'auth.login':
      return text('ip') ? `Session created from ${text('ip')}` : 'Session created';
    case 'auth.login_failed':
      return text('ip') ? `Failed sign-in from ${text('ip')}` : 'Failed sign-in';
    case 'auth.logout':
      return 'Session ended';
    case 'incident.note_added':
      return 'Response note recorded';
    case 'auth.password_changed':
      return 'Password changed; other sessions revoked';
    case 'settings.updated':
      return 'Operational settings updated';
    default:
      break;
  }
  const priority = ['reason', 'summary', 'name', 'ruleName', 'service', 'email', 'role', 'organizationName'];
  for (const key of priority) {
    const value = details[key];
    if (typeof value === 'string' && value) return truncate(value, 90);
    if (typeof value === 'number') return String(value);
    if (Array.isArray(value) && value.length) return truncate(value.map(String).join(', '), 90);
  }
  const scalars = Object.entries(details)
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    .slice(0, 2)
    .map(([key, value]) => `${key}: ${String(value)}`);
  return scalars.length ? truncate(scalars.join(' · '), 90) : '—';
}

function displayActor(actor: string): string {
  return actor === 'rule-engine' ? 'Rule engine' : actor;
}

export function AuditPage() {
  usePageTitle('Audit history');
  const [params, setParams] = useSearchParams();
  const urlQuery = params.get('q') ?? '';
  const [search, setSearch] = useState(urlQuery);
  const debouncedSearch = useDebouncedValue(search, 350);
  const [selected, setSelected] = useState<AuditRecord | null>(null);
  const page = Number(params.get('page') ?? '1');
  const action = params.get('action') ?? '';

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch]);

  const query = queryString({ action, q: urlQuery, page, pageSize: 50 });
  const audit = useQuery({
    queryKey: ['audit', query],
    queryFn: () => api.get<Page<AuditRecord>>(`/audit${query}`),
    placeholderData: (previous) => previous,
  });

  function updateParam(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    setParams(next, { replace: true });
  }

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow="Configure"
        title="Audit history"
        description="Append-only record of incident, administrative, authentication and configuration actions."
        actions={
          <Button size="sm" variant="secondary" icon="refresh" loading={audit.isFetching} onClick={() => void audit.refetch()}>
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
              placeholder="Search action, target or details…"
              aria-label="Search audit entries"
            />
            {search ? (
              <button type="button" className="search-clear" onClick={() => { setSearch(''); updateParam('q', ''); }} aria-label="Clear search">
                <Icon name="close" size={13} />
              </button>
            ) : null}
          </div>
          <Select aria-label="Filter by action group" value={action} onChange={(event) => updateParam('action', event.target.value)}>
            {ACTION_GROUPS.map((group) => <option value={group.value} key={group.value || 'all'}>{group.label}</option>)}
          </Select>
        </div>
        <p className="filter-note">
          <Icon name="shield" size={13} />
          Audit rows are protected by database triggers. The API cannot update or delete them.
        </p>
      </div>

      <div className="table-panel">
        <div className="table-meta">
          <span>{audit.data ? `${audit.data.total.toLocaleString()} entries` : 'Loading…'}</span>
          <span className="table-meta-note">Newest first · times shown in local timezone</span>
        </div>
        {audit.isError ? (
          <ErrorState message={audit.error instanceof Error ? audit.error.message : 'Unknown error'} onRetry={() => void audit.refetch()} />
        ) : audit.isLoading ? (
          <TableSkeleton rows={10} columns={4} />
        ) : audit.data && audit.data.items.length > 0 ? (
          <>
            <div className="table-wrap">
              <table className="data-table audit-table">
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Action</th>
                    <th scope="col">Actor</th>
                    <th scope="col">Target</th>
                    <th scope="col">Summary</th>
                    <th scope="col" aria-label="Details" />
                  </tr>
                </thead>
                <tbody>
                  {audit.data.items.map((entry) => (
                    <tr key={entry.id} className="clickable-row" onClick={() => setSelected(entry)}>
                      <td className="nowrap">
                        <div className="cell-title">
                          <span>{timeAgo(entry.createdAt)}</span>
                          <span className="cell-sub mono">{formatDateTime(entry.createdAt)}</span>
                        </div>
                      </td>
                      <td>
                        <span className={`audit-action audit-${entry.action.split('.')[0]}`}>
                          {humanizeAction(entry.action)}
                        </span>
                      </td>
                      <td className="muted nowrap">{displayActor(entry.actorLabel)}</td>
                      <td>
                        <div className="cell-title">
                          <span>{entry.targetType}</span>
                          <span className="cell-sub mono">{entry.targetId ? truncate(entry.targetId, 22) : '—'}</span>
                        </div>
                      </td>
                      <td className="muted">{summarize(entry)}</td>
                      <td>
                        <button type="button" className="icon-button" aria-label="Open audit detail" onClick={(event) => { event.stopPropagation(); setSelected(entry); }}>
                          <Icon name="chevronRight" size={15} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination
              page={audit.data.page}
              totalPages={audit.data.totalPages}
              total={audit.data.total}
              pageSize={audit.data.pageSize}
              noun="entries"
              onPageChange={(next) => updateParam('page', String(next))}
            />
          </>
        ) : (
          <EmptyState
            icon="audit"
            title="No audit entries match"
            description="Actions will appear here as operators authenticate and work incidents."
            action={(action || urlQuery) ? <Button size="sm" variant="secondary" onClick={() => { setSearch(''); setParams(new URLSearchParams(), { replace: true }); }}>Clear filters</Button> : undefined}
          />
        )}
      </div>

      <Modal
        open={Boolean(selected)}
        onClose={() => setSelected(null)}
        title={selected ? humanizeAction(selected.action) : 'Audit entry'}
        description={selected ? `${selected.actorLabel} · ${formatDateTime(selected.createdAt)}` : undefined}
        width="600px"
        footer={<Button variant="secondary" onClick={() => setSelected(null)}>Close</Button>}
      >
        {selected ? (
          <div className="audit-detail">
            <dl className="fact-list">
              <div><dt>Action</dt><dd className="mono">{selected.action}</dd></div>
              <div><dt>Actor</dt><dd>{selected.actorLabel}</dd></div>
              <div><dt>Target</dt><dd className="mono">{selected.targetType} · {selected.targetId ?? '—'}</dd></div>
              <div><dt>Recorded</dt><dd>{formatDateTime(selected.createdAt)}</dd></div>
              <div><dt>Entry ID</dt><dd className="mono break">{selected.id}</dd></div>
            </dl>
            <div>
              <span className="section-label">Details</span>
              <pre className="json-block">{JSON.stringify(selected.details, null, 2)}</pre>
            </div>
            <p className="muted small">This audit record is append-only and cannot be edited or deleted through the application.</p>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
