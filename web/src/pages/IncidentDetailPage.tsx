import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, queryString } from '../lib/api';
import type {
  Activity,
  EventRecord,
  Incident,
  Page,
  ServiceSummary,
  Settings,
  Severity,
  User,
} from '../types';
import { usePageTitle } from '../lib/hooks';
import {
  detailObject,
  detailString,
  formatDateTime,
  formatDuration,
  formatShortDate,
  humanizeAction,
  incidentReference,
  pluralize,
  secondsLabel,
  timeAgo,
  truncate,
} from '../lib/format';
import {
  Button,
  ErrorState,
  Field,
  Input,
  PageHeader,
  Panel,
  Pagination,
  Select,
  SeverityBadge,
  StatusBadge,
  Textarea,
} from '../components/ui';
import { Icon, type IconName } from '../components/Icon';
import { Modal } from '../components/Modal';
import { EventDrawer } from '../components/EventDrawer';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';

const ACTIVITY_META: Record<string, { label: string; icon: IconName; tone: string }> = {
  incident_created: { label: 'Incident created', icon: 'incidents', tone: 'critical' },
  alert_triggered: { label: 'Alert threshold met', icon: 'activity', tone: 'warning' },
  incident_acknowledged: { label: 'Acknowledged', icon: 'check', tone: 'info' },
  responder_assigned: { label: 'Responder assigned', icon: 'user', tone: 'neutral' },
  responder_unassigned: { label: 'Responder unassigned', icon: 'user', tone: 'neutral' },
  severity_changed: { label: 'Severity changed', icon: 'alert', tone: 'warning' },
  incident_updated: { label: 'Incident updated', icon: 'note', tone: 'neutral' },
  note_added: { label: 'Note added', icon: 'note', tone: 'neutral' },
  incident_resolved: { label: 'Incident resolved', icon: 'check', tone: 'ok' },
  incident_reopened: { label: 'Incident reopened', icon: 'refresh', tone: 'warning' },
};

interface DetailResponse {
  incident: Incident;
  counts: { activity: number; events: number };
}

interface UserListResponse {
  users: User[];
  assignableUsers: User[];
}

export function IncidentDetailPage() {
  const { id = '' } = useParams();
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [activityPage, setActivityPage] = useState(1);
  const [eventsPage, setEventsPage] = useState(1);
  const [selectedEvent, setSelectedEvent] = useState<EventRecord | null>(null);
  const [note, setNote] = useState('');
  const [resolveOpen, setResolveOpen] = useState(false);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [resolveSummary, setResolveSummary] = useState('');
  const [reopenReason, setReopenReason] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editSeverity, setEditSeverity] = useState<Severity>('error');
  const [formError, setFormError] = useState<string | null>(null);

  const detail = useQuery({
    queryKey: ['incident', id],
    queryFn: () => api.get<DetailResponse>(`/incidents/${id}`),
    enabled: Boolean(id),
  });
  const activity = useQuery({
    queryKey: ['incident-activity', id, activityPage],
    queryFn: () => api.get<Page<Activity>>(`/incidents/${id}/activity?page=${activityPage}&pageSize=50`),
    enabled: Boolean(id),
  });
  const linkedEvents = useQuery({
    queryKey: ['incident-events', id, eventsPage],
    queryFn: () => api.get<Page<EventRecord>>(`/incidents/${id}/events?page=${eventsPage}&pageSize=25`),
    enabled: Boolean(id),
  });
  const users = useQuery({
    queryKey: ['users'],
    queryFn: () => api.get<UserListResponse>('/auth/users'),
    enabled: Boolean(id),
  });
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.get<{ settings: Settings }>('/settings'),
    enabled: Boolean(id),
  });
  const services = useQuery({
    queryKey: ['services'],
    queryFn: () => api.get<{ services: ServiceSummary[] }>('/services'),
    enabled: Boolean(id),
  });

  const incident = detail.data?.incident;
  usePageTitle(incident ? incidentReference(incident.id) : 'Incident detail');

  const timelineRef = useRef<HTMLDivElement>(null);
  const scrolledForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activity.data || activityPage !== 1 || !incident) return;
    if (scrolledForRef.current === incident.id) return;
    scrolledForRef.current = incident.id;
    const frame = requestAnimationFrame(() => {
      const items = timelineRef.current?.querySelectorAll('.timeline-item');
      const last = items?.[items.length - 1];
      last?.scrollIntoView({ block: 'end' });
    });
    return () => cancelAnimationFrame(frame);
  }, [activity.data, activityPage, incident]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['incident', id] });
    void queryClient.invalidateQueries({ queryKey: ['incident-activity', id] });
    void queryClient.invalidateQueries({ queryKey: ['incident-events', id] });
    void queryClient.invalidateQueries({ queryKey: ['incidents'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
    void queryClient.invalidateQueries({ queryKey: ['audit'] });
  };

  const action = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) =>
      api.post<{ incident: Incident }>(`/incidents/${id}/${path}`, body),
    onSuccess: (_data, variables) => {
      invalidate();
      if (variables.path === 'acknowledge') toast({ title: 'Incident acknowledged', tone: 'success' });
      if (variables.path === 'assign') toast({ title: 'Assignment updated', tone: 'success' });
      if (variables.path === 'resolve') {
        toast({ title: 'Incident resolved', message: 'Resolution recorded in the audit trail.', tone: 'success' });
        setResolveOpen(false);
        setResolveSummary('');
      }
      if (variables.path === 'reopen') {
        toast({ title: 'Incident reopened', tone: 'success' });
        setReopenOpen(false);
        setReopenReason('');
      }
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'version_conflict') invalidate();
      toast({ title: 'Action failed', message: (error as Error).message, tone: 'error' });
    },
  });

  const patchIncident = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch<{ incident: Incident }>(`/incidents/${id}`, body),
    onSuccess: () => {
      invalidate();
      setEditOpen(false);
      toast({ title: 'Incident updated', tone: 'success' });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'version_conflict') invalidate();
      setFormError((error as Error).message);
    },
  });

  const addNoteMutation = useMutation({
    mutationFn: (body: string) => api.post(`/incidents/${id}/notes`, { body }),
    onSuccess: () => {
      setNote('');
      invalidate();
      toast({ title: 'Note added to timeline', tone: 'success' });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'version_conflict') invalidate();
      toast({ title: 'Could not add note', message: (error as Error).message, tone: 'error' });
    },
  });

  if (detail.isLoading) return <DetailSkeleton />;
  if (detail.isError || !incident) {
    return (
      <div className="page-stack">
        <Link to="/incidents" className="back-link"><Icon name="chevronLeft" size={14} /> Incident queue</Link>
        <ErrorState
          message={detail.error instanceof Error ? detail.error.message : 'Incident not found'}
          onRetry={() => void detail.refetch()}
        />
      </div>
    );
  }

  const canRespond = user?.role === 'admin' || user?.role === 'responder';
  const service = services.data?.services.find((entry) => entry.name === incident.service);
  const assignable = users.data?.assignableUsers ?? [];
  const reopenMinutes = Math.round((settings.data?.settings.reopenWindowSeconds ?? 0) / 60);
  const busy = action.isPending || patchIncident.isPending;

  function openResolve() {
    setFormError(null);
    setResolveOpen(true);
  }

  function openReopen() {
    setFormError(null);
    setReopenOpen(true);
  }

  function openEdit() {
    setFormError(null);
    setEditTitle(incident!.title);
    setEditDescription(incident!.description);
    setEditSeverity(incident!.severity);
    setEditOpen(true);
  }

  function submitResolve(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    if (resolveSummary.trim().length < 5) {
      setFormError('Resolution summary must be at least 5 characters.');
      return;
    }
    action.mutate({
      path: 'resolve',
      body: { version: incident!.version, resolutionSummary: resolveSummary.trim() },
    });
  }

  function submitReopen(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    if (reopenReason.trim().length < 3) {
      setFormError('Provide a short reason for reopening.');
      return;
    }
    action.mutate({ path: 'reopen', body: { version: incident!.version, reason: reopenReason.trim() } });
  }

  function submitEdit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    if (editTitle.trim().length < 3) {
      setFormError('Title must be at least 3 characters.');
      return;
    }
    if (editDescription.trim().length < 1) {
      setFormError('Description is required.');
      return;
    }
    patchIncident.mutate({
      version: incident!.version,
      title: editTitle.trim(),
      description: editDescription.trim(),
      severity: editSeverity,
    });
  }

  return (
    <div className="page-stack incident-detail-page">
      <Link to="/incidents" className="back-link">
        <Icon name="chevronLeft" size={14} /> Incident queue
      </Link>

      <PageHeader
        eyebrow={`${incidentReference(incident.id)} · ${incident.environment}`}
        title={incident.title}
        description={`${incident.service}${service?.ownerTeam ? ` · ${service.ownerTeam}` : ''} · opened ${formatShortDate(incident.createdAt)} (${timeAgo(incident.createdAt)})`}
        actions={
          <>
            {incident.status === 'open' && canRespond ? (
              <Button
                variant="secondary"
                size="sm"
                icon="check"
                loading={action.isPending}
                onClick={() => action.mutate({ path: 'acknowledge', body: { version: incident.version } })}
              >
                Acknowledge
              </Button>
            ) : null}
            {canRespond ? (
              <Button variant="secondary" size="sm" icon="note" onClick={openEdit} disabled={busy}>
                Edit
              </Button>
            ) : null}
            {incident.status === 'acknowledged' && canRespond ? (
              <Button variant="primary" size="sm" icon="check" onClick={openResolve}>
                Resolve incident
              </Button>
            ) : null}
            {incident.status === 'resolved' && canRespond ? (
              <Button variant="primary" size="sm" icon="refresh" onClick={openReopen}>
                Reopen
              </Button>
            ) : null}
          </>
        }
      />

      <div className="incident-badges">
        <StatusBadge status={incident.status} />
        <SeverityBadge severity={incident.severity} />
        {incident.acknowledgedAt ? <span className="tag tag-mono">ACK {formatShortDate(incident.acknowledgedAt)}</span> : null}
        {incident.resolvedAt ? <span className="tag tag-mono">RESOLVED {formatShortDate(incident.resolvedAt)}</span> : null}
        {incident.reopenCount > 0 ? <span className="tag tag-mono">REOPENED {incident.reopenCount}×</span> : null}
      </div>

      <div className="incident-layout">
        <div className="incident-main">
          <Panel
            title="Response timeline"
            action={
              <>
                <span className="panel-caption">{(detail.data?.counts.activity ?? 0)} entries · append-only</span>
                {activity.data && activity.data.totalPages > 1 ? (
                  <Button size="sm" variant="ghost" icon="refresh" onClick={() => setActivityPage(activity.data.totalPages)}>
                    Latest
                  </Button>
                ) : null}
              </>
            }
            flush
          >
            {activity.isLoading ? (
              <div className="timeline-loading"><span /><span /><span /></div>
            ) : activity.isError ? (
              <ErrorState compact message={(activity.error as Error).message} onRetry={() => void activity.refetch()} />
            ) : activity.data ? (
              <div className="timeline" ref={timelineRef}>
                {activity.data.items.map((entry) => (
                  <TimelineEntry entry={entry} key={entry.id} />
                ))}
                {activity.data.totalPages > 1 ? (
                  <Pagination
                    page={activity.data.page}
                    totalPages={activity.data.totalPages}
                    total={activity.data.total}
                    pageSize={activity.data.pageSize}
                    noun="entries"
                    onPageChange={setActivityPage}
                  />
                ) : null}
              </div>
            ) : null}

            {canRespond ? (
              <div className="note-composer">
                <div className="note-composer-head">
                  <span className="section-label">Add response note</span>
                  <span className="muted">{note.length}/5000</span>
                </div>
                <Textarea
                  value={note}
                  onChange={(event) => setNote(event.target.value.slice(0, 5000))}
                  placeholder="Record investigation context, mitigations, or the next check-in…"
                  rows={3}
                  aria-label="Response note"
                />
                <div className="note-composer-foot">
                  <span className="muted">Notes are permanent and visible to every operator.</span>
                  <Button
                    size="sm"
                    variant="primary"
                    icon="plus"
                    disabled={!note.trim() || addNoteMutation.isPending}
                    loading={addNoteMutation.isPending}
                    onClick={() => addNoteMutation.mutate(note)}
                  >
                    Add note
                  </Button>
                </div>
              </div>
            ) : null}
          </Panel>

          <Panel
            title="Linked events"
            action={<span className="panel-caption">{(detail.data?.counts.events ?? 0)} linked</span>}
            flush
          >
            {linkedEvents.isLoading ? (
              <div className="timeline-loading"><span /><span /><span /></div>
            ) : linkedEvents.isError ? (
              <ErrorState compact message={(linkedEvents.error as Error).message} onRetry={() => void linkedEvents.refetch()} />
            ) : linkedEvents.data && linkedEvents.data.items.length > 0 ? (
              <>
                <div className="table-wrap">
                  <table className="data-table linked-events-table">
                    <thead>
                      <tr>
                        <th scope="col">Time</th>
                        <th scope="col">Severity</th>
                        <th scope="col">Type</th>
                        <th scope="col">Message</th>
                        <th scope="col" aria-label="Open" />
                      </tr>
                    </thead>
                    <tbody>
                      {linkedEvents.data.items.map((event) => (
                        <tr
                          key={event.id}
                          className={`severity-rail severity-rail-${event.severity} clickable-row`}
                          onClick={() => setSelectedEvent(event)}
                        >
                          <td className="nowrap">
                            <div className="cell-title">
                              <span>{timeAgo(event.occurredAt)}</span>
                              <span className="cell-sub mono">{formatShortDate(event.occurredAt)}</span>
                            </div>
                          </td>
                          <td><SeverityBadge severity={event.severity} /></td>
                          <td><span className="mono cell-type">{event.eventType}</span></td>
                          <td className="message-cell">{truncate(event.message, 90)}</td>
                          <td>
                            <button
                              type="button"
                              className="icon-button"
                              onClick={(click) => {
                                click.stopPropagation();
                                setSelectedEvent(event);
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
                {linkedEvents.data.totalPages > 1 ? (
                  <Pagination
                    page={linkedEvents.data.page}
                    totalPages={linkedEvents.data.totalPages}
                    total={linkedEvents.data.total}
                    pageSize={linkedEvents.data.pageSize}
                    noun="events"
                    onPageChange={setEventsPage}
                  />
                ) : null}
              </>
            ) : (
              <div className="empty-inline">No events linked to this incident.</div>
            )}
          </Panel>
        </div>

        <aside className="incident-side">
          <Panel title="Incident facts">
            <dl className="fact-list">
              <div><dt>Status</dt><dd><StatusBadge status={incident.status} /></dd></div>
              <div><dt>Severity</dt><dd><SeverityBadge severity={incident.severity} /></dd></div>
              <div><dt>Service</dt><dd className="mono">{incident.service}</dd></div>
              <div><dt>Environment</dt><dd className="mono">{incident.environment}</dd></div>
              <div><dt>Created</dt><dd>{formatDateTime(incident.createdAt)}</dd></div>
              <div><dt>Updated</dt><dd>{formatDateTime(incident.updatedAt)}</dd></div>
              <div><dt>Acknowledged</dt><dd>{formatDateTime(incident.acknowledgedAt)}</dd></div>
              <div><dt>Resolved</dt><dd>{formatDateTime(incident.resolvedAt)}</dd></div>
              <div><dt>First event</dt><dd>{formatDateTime(incident.firstEventAt)}</dd></div>
              <div><dt>Last event</dt><dd>{formatDateTime(incident.lastEventAt)}</dd></div>
              <div><dt>Revision</dt><dd className="mono">v{incident.version}</dd></div>
              <div><dt>Reopen count</dt><dd className="mono">{incident.reopenCount}</dd></div>
            </dl>
          </Panel>

          <Panel title="Responder">
            <div className="assignee-card">
              <span className="avatar avatar-sm">
                {incident.assignedToName
                  ? incident.assignedToName.split(/\s+/).map((part) => part[0]).slice(0, 2).join('').toUpperCase()
                  : '—'}
              </span>
              <div>
                <strong>{incident.assignedToName ?? 'Unassigned'}</strong>
                <span className="muted">
                  {incident.assignedTo ? 'Owns current response' : 'No responder assigned'}
                </span>
              </div>
            </div>
            {canRespond ? (
              <Field label="Assign responder" htmlFor="assignee">
                <Select
                  id="assignee"
                  value={incident.assignedTo ?? ''}
                  disabled={busy}
                  onChange={(event) => {
                    action.mutate({
                      path: 'assign',
                      body: { version: incident.version, userId: event.target.value || null },
                    });
                  }}
                >
                  <option value="">Unassigned</option>
                  {assignable.map((person) => (
                    <option value={person.id} key={person.id}>
                      {person.name} · {person.role}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
          </Panel>

          <Panel title="Resolution">
            {incident.status === 'resolved' ? (
              <div className="resolution-card">
                <div className="resolution-head">
                  <Icon name="check" size={16} />
                  <span>Resolved {formatDateTime(incident.resolvedAt)}</span>
                </div>
                <p>{incident.resolutionSummary ?? 'No summary recorded.'}</p>
                {canRespond ? (
                  <Button size="sm" variant="secondary" icon="refresh" onClick={openReopen}>
                    Reopen with reason
                  </Button>
                ) : null}
              </div>
            ) : incident.status === 'open' ? (
              <div className="resolution-pending">
                <p>
                  Acknowledge the incident before resolving it. Acknowledgement starts the response and records
                  the first responder.
                </p>
                {canRespond ? (
                  <Button
                    size="sm"
                    variant="primary"
                    icon="check"
                    loading={action.isPending}
                    onClick={() => action.mutate({ path: 'acknowledge', body: { version: incident.version } })}
                  >
                    Acknowledge incident
                  </Button>
                ) : (
                  <p className="readonly-note">Viewer role: no response actions available.</p>
                )}
              </div>
            ) : (
              <div className="resolution-pending">
                <p>
                  The incident is acknowledged. Capture the mitigation and verification before closing it.
                </p>
                {canRespond ? (
                  <Button size="sm" variant="primary" icon="check" onClick={openResolve}>
                    Resolve incident
                  </Button>
                ) : (
                  <p className="readonly-note">Viewer role: no response actions available.</p>
                )}
              </div>
            )}
          </Panel>

          <Panel title="Detection provenance">
            <dl className="fact-list fact-list-compact">
              <div><dt>Rule</dt><dd className="mono break">{incident.ruleId ? truncate(incident.ruleId, 26) : 'Manual / unknown'}</dd></div>
              <div><dt>Fingerprint</dt><dd className="mono break">{truncate(incident.fingerprint, 26)}</dd></div>
              <div><dt>Reopen window</dt><dd>{reopenMinutes > 0 ? `${reopenMinutes} min` : 'disabled'}</dd></div>
              <div><dt>Linked events</dt><dd>{pluralize(detail.data?.counts.events ?? 0, 'event')}</dd></div>
            </dl>
            <p className="engine-note">
              <Icon name="shield" size={13} />
              Duplicate active incidents are prevented per fingerprint.
            </p>
          </Panel>
        </aside>
      </div>

      <Modal
        open={resolveOpen}
        onClose={() => setResolveOpen(false)}
        title="Resolve incident"
        description="Record what fixed the issue. The summary becomes part of the permanent timeline."
        footer={
          <>
            <Button variant="secondary" onClick={() => setResolveOpen(false)} disabled={action.isPending}>Cancel</Button>
            <Button variant="primary" icon="check" onClick={submitResolve} loading={action.isPending}>Resolve</Button>
          </>
        }
      >
        <form onSubmit={submitResolve} className="modal-form">
          <Field label="Resolution summary" hint="Minimum 5 characters. Be specific about mitigation and verification." htmlFor="resolution-summary">
            <Textarea
              id="resolution-summary"
              rows={5}
              value={resolveSummary}
              onChange={(event) => setResolveSummary(event.target.value.slice(0, 4000))}
              placeholder="Rolled back checkout-api 4.18.2; error rate returned to baseline after 6 minutes."
            />
          </Field>
          {formError ? <div className="form-error">{formError}</div> : null}
        </form>
      </Modal>

      <Modal
        open={reopenOpen}
        onClose={() => setReopenOpen(false)}
        title="Reopen incident"
        description="Reopening clears the current resolution state. The previous summary remains in the timeline."
        footer={
          <>
            <Button variant="secondary" onClick={() => setReopenOpen(false)} disabled={action.isPending}>Cancel</Button>
            <Button variant="danger" icon="refresh" onClick={submitReopen} loading={action.isPending}>Reopen</Button>
          </>
        }
      >
        <form onSubmit={submitReopen} className="modal-form">
          <div className="callout">
            <Icon name="clock" size={16} />
            <span>
              Automatic reopening by new qualifying events is {reopenMinutes > 0 ? `enabled for ${reopenMinutes} minutes after resolution` : 'disabled'}.
            </span>
          </div>
          <Field label="Reason" htmlFor="reopen-reason">
            <Textarea
              id="reopen-reason"
              rows={3}
              value={reopenReason}
              onChange={(event) => setReopenReason(event.target.value.slice(0, 1000))}
              placeholder="Errors resumed after the rollback; new traces point to the payment provider."
            />
          </Field>
          {formError ? <div className="form-error">{formError}</div> : null}
        </form>
      </Modal>

      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="Edit incident"
        description="Changes to title, description and severity are recorded in the timeline."
        width="620px"
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditOpen(false)} disabled={patchIncident.isPending}>Cancel</Button>
            <Button variant="primary" onClick={submitEdit} loading={patchIncident.isPending}>Save changes</Button>
          </>
        }
      >
        <form onSubmit={submitEdit} className="modal-form">
          <Field label="Title" htmlFor="edit-title">
            <Input id="edit-title" value={editTitle} onChange={(event) => setEditTitle(event.target.value.slice(0, 200))} />
          </Field>
          <Field label="Description" htmlFor="edit-description">
            <Textarea id="edit-description" rows={5} value={editDescription} onChange={(event) => setEditDescription(event.target.value.slice(0, 4000))} />
          </Field>
          <Field label="Severity" htmlFor="edit-severity">
            <Select id="edit-severity" value={editSeverity} onChange={(event) => setEditSeverity(event.target.value as Severity)}>
              <option value="critical">Critical</option>
              <option value="error">Error</option>
              <option value="warning">Warning</option>
              <option value="info">Info</option>
            </Select>
          </Field>
          {formError ? <div className="form-error">{formError}</div> : null}
        </form>
      </Modal>

      {selectedEvent ? <EventDrawer event={selectedEvent} onClose={() => setSelectedEvent(null)} /> : null}
    </div>
  );
}

function TimelineEntry({ entry }: { entry: Activity }) {
  const meta = ACTIVITY_META[entry.type] ?? { label: humanizeAction(entry.type), icon: 'activity' as IconName, tone: 'neutral' };
  const assigned = detailObject(entry.details, 'assignedTo');
  const body = detailString(entry.details, 'body');
  const summary = detailString(entry.details, 'summary');
  const reason = detailString(entry.details, 'reason');
  const latestMessage = detailString(entry.details, 'latestMessage');
  const ruleName = detailString(entry.details, 'ruleName');
  const threshold = entry.details.threshold;
  const windowSeconds = entry.details.windowSeconds;
  const eventCount = entry.details.eventCount;
  const from = detailString(entry.details, 'from');
  const to = detailString(entry.details, 'to');
  const fields = Array.isArray(entry.details.fields) ? entry.details.fields.map(String) : null;
  const reopenCount = entry.details.reopenCount;
  const actor = entry.actorLabel === 'rule-engine' ? 'Rule engine' : entry.actorLabel;

  return (
    <article className={`timeline-item timeline-${meta.tone}`}>
      <div className="timeline-marker">
        <Icon name={meta.icon} size={14} />
      </div>
      <div className="timeline-content">
        <div className="timeline-head">
          <strong>{meta.label}</strong>
          <span className="timeline-actor">{actor}</span>
          <time title={formatDateTime(entry.createdAt)}>{timeAgo(entry.createdAt)}</time>
        </div>

        {body ? <p className="timeline-note">{body}</p> : null}
        {summary ? <p className="timeline-note">{summary}</p> : null}
        {reason ? <p className="timeline-note">{reason}</p> : null}

        {entry.type === 'incident_created' && ruleName ? (
          <p className="timeline-detail">
            Rule <strong>{ruleName}</strong> matched {String(eventCount)} events in {windowSeconds ? secondsLabel(Number(windowSeconds)) : 'the configured window'}
            {threshold ? ` (threshold ${String(threshold)})` : ''}.
          </p>
        ) : null}
        {entry.type === 'alert_triggered' ? (
          <div className="timeline-detail">
            <span>
              {String(eventCount ?? '—')} matching events in {windowSeconds ? secondsLabel(Number(windowSeconds)) : 'window'}
              {ruleName ? ` · ${ruleName}` : ''}
            </span>
            {latestMessage ? <span className="timeline-quote">{truncate(latestMessage, 220)}</span> : null}
          </div>
        ) : null}
        {entry.type === 'severity_changed' && from && to ? (
          <p className="timeline-detail">
            {from.toUpperCase()} → {to.toUpperCase()}
            {entry.details.automatic ? ' · automatic escalation' : ''}
          </p>
        ) : null}
        {entry.type === 'responder_assigned' && assigned ? (
          <p className="timeline-detail">
            {String(assigned.name ?? 'Responder')}
            {entry.details.automatic ? ' · assigned automatically' : ''}
          </p>
        ) : null}
        {entry.type === 'incident_updated' && fields ? (
          <p className="timeline-detail">Changed: {fields.join(', ')}</p>
        ) : null}
        {entry.type === 'incident_reopened' ? (
          <p className="timeline-detail">
            {entry.details.automatic ? 'Automatic reopen within window' : 'Manual reopen'}
            {reopenCount ? ` · reopen #${String(reopenCount)}` : ''}
          </p>
        ) : null}
        {!body && !summary && !reason && !['incident_created', 'alert_triggered', 'severity_changed', 'responder_assigned', 'incident_updated', 'incident_reopened'].includes(entry.type) ? (
          <p className="timeline-detail">{entry.type === 'incident_acknowledged' ? 'Incident moved to acknowledged.' : 'Recorded.'}</p>
        ) : null}
      </div>
    </article>
  );
}

function DetailSkeleton() {
  return (
    <div className="page-stack">
      <div className="skeleton-cell" style={{ width: 120, height: 12 }} />
      <div className="page-header">
        <div>
          <div className="skeleton-cell" style={{ width: 240, height: 12, marginBottom: 14 }} />
          <div className="skeleton-cell" style={{ width: 420, height: 34, marginBottom: 12 }} />
          <div className="skeleton-cell" style={{ width: 320, height: 12 }} />
        </div>
      </div>
      <div className="incident-layout">
        <div className="incident-main">
          <Panel><div className="skeleton-cell" style={{ height: 320 }} /></Panel>
          <Panel><div className="skeleton-cell" style={{ height: 200 }} /></Panel>
        </div>
        <aside className="incident-side">
          <Panel><div className="skeleton-cell" style={{ height: 260 }} /></Panel>
        </aside>
      </div>
    </div>
  );
}
