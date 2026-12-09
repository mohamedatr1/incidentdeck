import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import type { EventRecord, Incident, ServiceSummary, User } from '../types';
import { usePageTitle } from '../lib/hooks';
import { formatNumber, formatShortDate, timeAgo } from '../lib/format';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  PageHeader,
  Select,
  TableSkeleton,
  Textarea,
} from '../components/ui';
import { Modal } from '../components/Modal';
import { Icon } from '../components/Icon';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { IncidentRow } from '../components/IncidentRow';

interface ServiceDetail {
  service: ServiceSummary;
  recentIncidents: Incident[];
  recentEvents: EventRecord[];
}

export function ServicesPage() {
  usePageTitle('Services');
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: '',
    displayName: '',
    ownerTeam: '',
    onCallUserId: '',
    rotationPartners: [] as string[],
    rotationPeriodMinutes: '1440',
    description: '',
  });
  const [formError, setFormError] = useState<string | null>(null);

  const services = useQuery({
    queryKey: ['services'],
    queryFn: () => api.get<{ services: ServiceSummary[] }>('/services'),
    refetchInterval: 30_000,
  });
  const assignable = useQuery({
    queryKey: ['users'],
    queryFn: () => api.get<{ users: User[]; assignableUsers: User[] }>('/auth/users'),
  });
  const detail = useQuery({
    queryKey: ['service-detail', selectedId],
    queryFn: () => api.get<ServiceDetail>(`/services/${selectedId}`),
    enabled: Boolean(selectedId),
  });

  const createService = useMutation({
    mutationFn: () =>
      api.post('/services', {
        name: form.name.trim(),
        displayName: form.displayName.trim() || undefined,
        ownerTeam: form.ownerTeam.trim() || null,
        onCallUserId: form.onCallUserId || null,
        onCallRotation: (() => {
          const ids = [form.onCallUserId, ...form.rotationPartners].filter(Boolean);
          const unique = [...new Set(ids)];
          return unique.length >= 2
            ? { userIds: unique, periodMinutes: Number(form.rotationPeriodMinutes) || 1440 }
            : null;
        })(),
        description: form.description.trim() || null,
      }),
    onSuccess: () => {
      setCreateOpen(false);
      setForm({
        name: '',
        displayName: '',
        ownerTeam: '',
        onCallUserId: '',
        rotationPartners: [],
        rotationPeriodMinutes: '1440',
        description: '',
      });
      void queryClient.invalidateQueries({ queryKey: ['services'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      toast({ title: 'Service registered', tone: 'success' });
    },
    onError: (error) => {
      if (error instanceof ApiError && Array.isArray(error.details)) {
        setFormError(error.details.map((item) => (item as { message: string }).message).join('; '));
      } else {
        setFormError(error instanceof Error ? error.message : 'Could not create service');
      }
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(form.name.trim())) {
      setFormError('Service name must be lowercase, start with a letter or number, and use only . _ -');
      return;
    }
    createService.mutate();
  }

  const list = services.data?.services ?? [];
  const totalEvents = list.reduce((sum, item) => sum + item.eventCount24h, 0);
  const withIncidents = list.filter((item) => item.activeIncidentCount > 0).length;
  const canAdmin = user?.role === 'admin';

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow="Operate"
        title="Services"
        description="Service health at a glance. Ingestion auto-registers unknown services, and directory records can be curated."
        actions={
          <>
            <Button size="sm" variant="secondary" icon="refresh" loading={services.isFetching} onClick={() => void services.refetch()}>
              Refresh
            </Button>
            {canAdmin ? (
              <Button size="sm" variant="primary" icon="plus" onClick={() => { setFormError(null); setCreateOpen(true); }}>
                Register service
              </Button>
            ) : null}
          </>
        }
      />

      <section className="metric-strip metric-strip-three" aria-label="Service metrics">
        <div className="metric">
          <span className="metric-label">Known services</span>
          <div className="metric-value-row"><strong>{formatNumber(list.length)}</strong><span className="metric-unit">services</span></div>
          <div className="metric-sub"><span>{withIncidents} with active incidents</span></div>
        </div>
        <div className="metric">
          <span className="metric-label">Event traffic · 24h</span>
          <div className="metric-value-row"><strong>{formatNumber(totalEvents)}</strong><span className="metric-unit">events</span></div>
          <div className="metric-sub"><span>across registered services</span></div>
        </div>
        <div className="metric">
          <span className="metric-label">Ownership</span>
          <div className="metric-value-row"><strong>{list.filter((item) => item.ownerTeam).length}</strong><span className="metric-unit">assigned</span></div>
          <div className="metric-sub"><span>{list.filter((item) => !item.ownerTeam).length} without a team</span></div>
        </div>
      </section>

      {services.isError ? (
        <ErrorState message={services.error instanceof Error ? services.error.message : 'Unknown error'} onRetry={() => void services.refetch()} />
      ) : services.isLoading ? (
        <div className="service-grid">
          {Array.from({ length: 6 }, (_, index) => (
            <div className="service-card" key={index}><TableSkeleton rows={2} columns={2} /></div>
          ))}
        </div>
      ) : list.length === 0 ? (
        <div className="table-panel">
          <EmptyState
            icon="server"
            title="No services registered"
            description="Services appear automatically after the first accepted event. You can also register one explicitly."
            action={canAdmin ? <Button size="sm" variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>Register a service</Button> : undefined}
          />
        </div>
      ) : (
        <div className="service-grid">
          {list.map((service) => (
            <button
              type="button"
              className={`service-card${service.activeIncidentCount > 0 ? ' service-card-active' : ''}`}
              key={service.id}
              onClick={() => setSelectedId(service.id)}
            >
              <div className="service-card-head">
                <div>
                  <span className="service-name">{service.displayName}</span>
                  <span className="mono service-slug">{service.name}</span>
                </div>
                <span className={`service-health-dot${service.activeIncidentCount > 0 ? ' unhealthy' : ''}`} title={service.activeIncidentCount > 0 ? 'Active incident' : 'No active incidents'} />
              </div>
              <p className="service-description">{service.description ?? 'No description recorded for this service.'}</p>
              <div className="service-stats">
                <div>
                  <span className="fact-label">Active incidents</span>
                  <strong className={service.activeIncidentCount > 0 ? 'text-warning' : ''}>{service.activeIncidentCount}</strong>
                </div>
                <div>
                  <span className="fact-label">Events · 24h</span>
                  <strong>{formatNumber(service.eventCount24h)}</strong>
                </div>
                <div>
                  <span className="fact-label">Last event</span>
                  <strong>{service.lastEventAt ? timeAgo(service.lastEventAt) : '—'}</strong>
                </div>
              </div>
              <div className="service-card-foot">
                <span className="tag">{service.ownerTeam ?? 'No owning team'}</span>
                <span className="text-link">Inspect <Icon name="chevronRight" size={13} /></span>
              </div>
            </button>
          ))}
        </div>
      )}

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Register service"
        description="Use the same identifier your instrumentation sends as the event service field."
        footer={
          <>
            <Button variant="secondary" onClick={() => setCreateOpen(false)} disabled={createService.isPending}>Cancel</Button>
            <Button variant="primary" icon="plus" onClick={submit} loading={createService.isPending}>Register</Button>
          </>
        }
      >
        <form onSubmit={submit} className="modal-form">
          <div className="form-grid form-grid-2">
            <Field label="Service name" hint="Lowercase identifier, e.g. checkout-api" htmlFor="service-name">
              <Input id="service-name" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="checkout-api" />
            </Field>
            <Field label="Display name" htmlFor="service-display">
              <Input id="service-display" value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} placeholder="Checkout API" />
            </Field>
          </div>
          <Field label="Owning team" htmlFor="service-team">
            <Input id="service-team" value={form.ownerTeam} onChange={(event) => setForm({ ...form, ownerTeam: event.target.value })} placeholder="Commerce" />
          </Field>
          <Field label="On-call responder" hint="New incidents for this service are auto-assigned to this operator." htmlFor="service-oncall">
            <Select id="service-oncall" value={form.onCallUserId} onChange={(event) => setForm({ ...form, onCallUserId: event.target.value })}>
              <option value="">No on-call assignment</option>
              {(assignable.data?.assignableUsers ?? []).map((person) => (
                <option value={person.id} key={person.id}>{person.name}</option>
              ))}
            </Select>
          </Field>
          <div>
            <span className="section-label">Rotation partners (optional)</span>
            <p className="muted small" style={{ marginBottom: 8 }}>
              With at least one partner, the on-call assignment rotates through the on-call responder and partners.
            </p>
            {form.rotationPartners.map((partnerId, index) => (
              <div className="filter-row" key={index} style={{ marginBottom: 8 }}>
                <Select
                  aria-label={`Rotation partner ${index + 1}`}
                  value={partnerId}
                  onChange={(event) =>
                    setForm({
                      ...form,
                      rotationPartners: form.rotationPartners.map((value, i) => (i === index ? event.target.value : value)),
                    })
                  }
                >
                  <option value="">Select responder</option>
                  {(assignable.data?.assignableUsers ?? []).map((person) => (
                    <option value={person.id} key={person.id}>{person.name}</option>
                  ))}
                </Select>
                <button
                  type="button"
                  className="icon-button icon-danger"
                  aria-label={`Remove rotation partner ${index + 1}`}
                  onClick={() =>
                    setForm({ ...form, rotationPartners: form.rotationPartners.filter((_, i) => i !== index) })
                  }
                >
                  <Icon name="trash" size={15} />
                </button>
              </div>
            ))}
            <div className="form-grid form-grid-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon="plus"
                disabled={form.rotationPartners.length >= 9}
                onClick={() => setForm({ ...form, rotationPartners: [...form.rotationPartners, ''] })}
              >
                Add rotation partner
              </Button>
              <Field label="Rotation period · minutes" htmlFor="service-rotation-period">
                <Input id="service-rotation-period" type="number" min={1} max={10080} value={form.rotationPeriodMinutes} onChange={(event) => setForm({ ...form, rotationPeriodMinutes: event.target.value })} />
              </Field>
            </div>
          </div>
          <Field label="Description" htmlFor="service-description">
            <Textarea id="service-description" rows={3} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="What does this service own?" />
          </Field>
          {formError ? <div className="form-error">{formError}</div> : null}
        </form>
      </Modal>

      <Modal
        open={Boolean(selectedId)}
        onClose={() => setSelectedId(null)}
        title={detail.data?.service.displayName ?? 'Service detail'}
        description={detail.data?.service.description ?? 'Loading service record…'}
        width="760px"
        footer={<Button variant="secondary" onClick={() => setSelectedId(null)}>Close</Button>}
      >
        {detail.isLoading ? (
          <TableSkeleton rows={4} columns={3} />
        ) : detail.isError ? (
          <ErrorState compact message={(detail.error as Error).message} onRetry={() => void detail.refetch()} />
        ) : detail.data ? (
          <div className="service-detail">
            <div className="service-detail-facts">
              <div><span className="fact-label">Identifier</span><strong className="mono">{detail.data.service.name}</strong></div>
              <div><span className="fact-label">Owner</span><strong>{detail.data.service.ownerTeam ?? 'Unassigned'}</strong></div>
              <div><span className="fact-label">On-call</span><strong>{detail.data.service.onCallUserName ?? 'Unassigned'}</strong></div>
              {detail.data.service.onCallRotation ? (
                <div><span className="fact-label">Rotation</span><strong>{detail.data.service.onCallRotation.userIds.length} responders · every {detail.data.service.onCallRotation.periodMinutes} min</strong></div>
              ) : null}
              <div><span className="fact-label">Active incidents</span><strong>{detail.data.service.activeIncidentCount}</strong></div>
              <div><span className="fact-label">Events 24h</span><strong>{formatNumber(detail.data.service.eventCount24h)}</strong></div>
              <div><span className="fact-label">Last event</span><strong>{detail.data.service.lastEventAt ? formatShortDate(detail.data.service.lastEventAt) : '—'}</strong></div>
            </div>

            <div>
              <h3 className="section-label">Recent incidents</h3>
              {detail.data.recentIncidents.length ? (
                <div className="incident-list">
                  {detail.data.recentIncidents.map((incident) => <IncidentRow key={incident.id} incident={incident} compact />)}
                </div>
              ) : (
                <p className="empty-inline">No incidents recorded for this service.</p>
              )}
            </div>

            <div>
              <div className="section-label-row">
                <h3 className="section-label">Latest events</h3>
                <Link to={`/events?service=${encodeURIComponent(detail.data.service.name)}`} className="text-link" onClick={() => setSelectedId(null)}>
                  Open explorer <Icon name="chevronRight" size={13} />
                </Link>
              </div>
              {detail.data.recentEvents.length ? (
                <div className="mini-event-list">
                  {detail.data.recentEvents.map((event) => (
                    <div className="mini-event" key={event.id}>
                      <span className={`mini-severity severity-dot severity-${event.severity}`} />
                      <div>
                        <strong>{event.message}</strong>
                        <span className="mono">{event.eventType} · {timeAgo(event.occurredAt)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="empty-inline">No events recorded for this service.</p>
              )}
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
