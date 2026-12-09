import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError, queryString } from '../lib/api';
import type { AlertRule, Page, Severity } from '../types';
import { useDebouncedValue, usePageTitle } from '../lib/hooks';
import { formatShortDate, secondsLabel, timeAgo } from '../lib/format';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  PageHeader,
  Pagination,
  Select,
  SeverityBadge,
  TableSkeleton,
  Textarea,
  Toggle,
} from '../components/ui';
import { ConfirmDialog, Modal } from '../components/Modal';
import { Icon } from '../components/Icon';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';

const SEVERITY_OPTIONS: Severity[] = ['critical', 'error', 'warning', 'info'];

interface RuleFormState {
  name: string;
  description: string;
  servicePattern: string;
  severities: Severity[];
  eventTypes: string;
  environments: string;
  threshold: string;
  windowSeconds: string;
  cooldownSeconds: string;
  reopenWindowSeconds: string;
  priority: string;
  incidentSeverity: Severity;
  enabled: boolean;
}

interface TestResult {
  ruleId: string;
  windowSeconds: number;
  threshold: number;
  matchingEventCount: number;
  conditionMet: boolean;
  latestEventAt: string | null;
  windowStart: string;
}

function emptyForm(): RuleFormState {
  return {
    name: '',
    description: '',
    servicePattern: '',
    severities: ['error', 'critical'],
    eventTypes: '',
    environments: '',
    threshold: '5',
    windowSeconds: '120',
    cooldownSeconds: '300',
    reopenWindowSeconds: '',
    priority: '0',
    incidentSeverity: 'error',
    enabled: true,
  };
}

function formFromRule(rule: AlertRule): RuleFormState {
  return {
    name: rule.name,
    description: rule.description ?? '',
    servicePattern: rule.servicePattern,
    severities: rule.severities,
    eventTypes: rule.eventTypes?.join(', ') ?? '',
    environments: rule.environments?.join(', ') ?? '',
    threshold: String(rule.threshold),
    windowSeconds: String(rule.windowSeconds),
    cooldownSeconds: String(rule.cooldownSeconds),
    reopenWindowSeconds: rule.reopenWindowSeconds === null ? '' : String(rule.reopenWindowSeconds),
    priority: String(rule.priority ?? 0),
    incidentSeverity: rule.incidentSeverity,
    enabled: rule.enabled,
  };
}

function apiMessage(error: unknown): string {
  if (error instanceof ApiError && Array.isArray(error.details)) {
    return error.details
      .map((item) => {
        const issue = item as { path?: string; message?: string };
        return `${issue.path || 'request'}: ${issue.message || 'invalid value'}`;
      })
      .join(' · ');
  }
  return error instanceof Error ? error.message : 'Request failed';
}

export function RulesPage() {
  usePageTitle('Alert rules');
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const urlQuery = params.get('q') ?? '';
  const [search, setSearch] = useState(urlQuery);
  const debouncedSearch = useDebouncedValue(search, 350);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<AlertRule | null>(null);
  const [form, setForm] = useState<RuleFormState>(emptyForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AlertRule | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const page = Number(params.get('page') ?? '1');
  const enabledFilter = params.get('enabled') ?? '';
  const showArchived = enabledFilter === 'archived';
  const canAdmin = user?.role === 'admin';
  const canOperate = user?.role === 'admin' || user?.role === 'responder';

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

  const query = queryString({
    enabled: showArchived ? '' : enabledFilter,
    deletedOnly: showArchived ? 'true' : undefined,
    q: urlQuery,
    page,
    pageSize: 25,
  });
  const rules = useQuery({
    queryKey: ['rules', query],
    queryFn: () => api.get<Page<AlertRule>>(`/rules${query}`),
    placeholderData: (previous) => previous,
  });

  const saveRule = useMutation({
    mutationFn: async () => {
      const payload = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        servicePattern: form.servicePattern.trim(),
        severities: form.severities,
        eventTypes: splitList(form.eventTypes),
        environments: splitList(form.environments),
        threshold: Number(form.threshold),
        windowSeconds: Number(form.windowSeconds),
        cooldownSeconds: Number(form.cooldownSeconds),
        reopenWindowSeconds: form.reopenWindowSeconds.trim() === '' ? null : Number(form.reopenWindowSeconds),
        priority: Number(form.priority) || 0,
        incidentSeverity: form.incidentSeverity,
        enabled: form.enabled,
      };
      if (editing) return api.patch<{ rule: AlertRule }>(`/rules/${editing.id}`, payload);
      return api.post<{ rule: AlertRule }>('/rules', payload);
    },
    onSuccess: () => {
      setFormOpen(false);
      setEditing(null);
      void queryClient.invalidateQueries({ queryKey: ['rules'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      toast({ title: editing ? 'Alert rule updated' : 'Alert rule created', tone: 'success' });
    },
    onError: (error) => setFormError(apiMessage(error)),
  });

  const toggleRule = useMutation({
    mutationFn: ({ rule, enabled }: { rule: AlertRule; enabled: boolean }) =>
      api.patch<{ rule: AlertRule }>(`/rules/${rule.id}`, { enabled }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['rules'] });
      toast({ title: 'Rule state updated', tone: 'success' });
    },
    onError: (error) => toast({ title: 'Could not update rule', message: apiMessage(error), tone: 'error' }),
  });

  const restoreRule = useMutation({
    mutationFn: (rule: AlertRule) => api.post(`/rules/${rule.id}/restore`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['rules'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      toast({ title: 'Alert rule restored', tone: 'success' });
    },
    onError: (error) => toast({ title: 'Could not restore rule', message: apiMessage(error), tone: 'error' }),
  });

  const deleteRule = useMutation({
    mutationFn: (rule: AlertRule) => api.delete(`/rules/${rule.id}`),
    onSuccess: () => {
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['rules'] });
      toast({ title: 'Alert rule archived', message: 'Historical incidents and audit entries were preserved.', tone: 'success' });
    },
    onError: (error) => toast({ title: 'Could not delete rule', message: apiMessage(error), tone: 'error' }),
  });

  async function runTest(rule: AlertRule) {
    setTestingId(rule.id);
    try {
      const response = await api.post<{ result: TestResult }>(`/rules/${rule.id}/test`);
      setTestResult(response.result);
    } catch (error) {
      toast({ title: 'Rule test failed', message: apiMessage(error), tone: 'error' });
    } finally {
      setTestingId(null);
    }
  }

  function openCreate() {
    setEditing(null);
    setForm(emptyForm());
    setFormError(null);
    setFormOpen(true);
  }

  function openEdit(rule: AlertRule) {
    setEditing(rule);
    setForm(formFromRule(rule));
    setFormError(null);
    setFormOpen(true);
  }

  function submitForm(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    if (!form.name.trim()) return setFormError('Rule name is required.');
    if (!form.servicePattern.trim()) return setFormError('Service pattern is required.');
    if (form.severities.length === 0) return setFormError('Select at least one severity.');
    const threshold = Number(form.threshold);
    const windowSeconds = Number(form.windowSeconds);
    const cooldown = Number(form.cooldownSeconds);
    if (!Number.isInteger(threshold) || threshold < 1) return setFormError('Threshold must be a positive integer.');
    if (!Number.isInteger(windowSeconds) || windowSeconds < 1) return setFormError('Window must be at least 1 second.');
    if (!Number.isInteger(cooldown) || cooldown < 0) return setFormError('Cooldown must be zero or greater.');
    const priority = Number(form.priority);
    if (!Number.isInteger(priority) || priority < -100 || priority > 100) return setFormError('Priority must be an integer between -100 and 100.');
    if (form.reopenWindowSeconds.trim() !== '') {
      const reopen = Number(form.reopenWindowSeconds);
      if (!Number.isInteger(reopen) || reopen < 0) return setFormError('Reopen window must be zero or greater, or blank for the global setting.');
    }
    saveRule.mutate();
  }

  function updateParam(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    setParams(next, { replace: true });
  }

  function preview(): string {
    const severities = form.severities.length ? form.severities.join('/') : 'any';
    const pattern = form.servicePattern || 'service-pattern';
    const window = Number(form.windowSeconds) || 0;
    return `When at least ${form.threshold || '0'} ${severities} event(s) match ${pattern} within ${secondsLabel(window || 1)}, create a ${form.incidentSeverity} incident. Cooldown ${Number(form.cooldownSeconds) || 0}s.`;
  }

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow="Configure"
        title="Alert rules"
        description="Thresholds are evaluated against persisted events. Cooldowns suppress repeated firings per rule, service and environment."
        actions={
          canAdmin ? (
            <Button variant="primary" size="sm" icon="plus" onClick={openCreate}>
              New rule
            </Button>
          ) : undefined
        }
      />

      <div className="filter-panel">
        <div className="filter-row">
          <div className="search-field search-field-wide">
            <Icon name="search" size={15} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search rule name, pattern or description…"
              aria-label="Search alert rules"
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
            aria-label="Filter by state"
            value={enabledFilter}
            onChange={(event) => updateParam('enabled', event.target.value)}
          >
            <option value="">All states</option>
            <option value="true">Enabled</option>
            <option value="false">Disabled</option>
            <option value="archived">Archived</option>
          </Select>
          <Button size="sm" variant="secondary" icon="refresh" onClick={() => void rules.refetch()} loading={rules.isFetching}>
            Refresh
          </Button>
        </div>
        <p className="filter-note">
          <Icon name="filter" size={13} />
          Deleting a rule archives it — restore it any time from the Archived filter. Incidents and audit records created by the rule are never removed.
        </p>
      </div>

      <div className="table-panel">
        <div className="table-meta">
          <span>{rules.data ? `${rules.data.total.toLocaleString()} rule${rules.data.total === 1 ? '' : 's'}` : 'Loading…'}</span>
          <span className="table-meta-note">Windows and cooldowns are in seconds</span>
        </div>
        {rules.isError ? (
          <ErrorState message={apiMessage(rules.error)} onRetry={() => void rules.refetch()} />
        ) : rules.isLoading ? (
          <TableSkeleton rows={6} columns={6} />
        ) : rules.data && rules.data.items.length > 0 ? (
          <>
            <div className="table-wrap">
              <table className="data-table rules-table">
                <thead>
                  <tr>
                    <th scope="col">Rule</th>
                    <th scope="col">Match</th>
                    <th scope="col">Threshold</th>
                    <th scope="col">Cooldown</th>
                    <th scope="col">Incident severity</th>
                    <th scope="col">Enabled</th>
                    <th scope="col">Updated</th>
                    <th scope="col" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {rules.data.items.map((rule) => (
                    <tr key={rule.id}>
                      <td>
                        <div className="cell-title">
                          <strong>{rule.name} {rule.deletedAt ? <span className="tag">Archived</span> : null}</strong>
                          <span className="cell-sub">{rule.description ? rule.description.slice(0, 80) : 'No description'}</span>
                        </div>
                      </td>
                      <td>
                        <div className="rule-match">
                          <span className="mono">{rule.servicePattern}</span>
                          <div className="chip-row">
                            {rule.severities.map((severity) => (
                              <SeverityBadge severity={severity} key={severity} />
                            ))}
                            {rule.environments?.length ? <span className="tag tag-mono">{rule.environments.join(', ')}</span> : null}
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="cell-title">
                          <span className="mono">≥ {rule.threshold}</span>
                          <span className="cell-sub">within {secondsLabel(rule.windowSeconds)}</span>
                        </div>
                      </td>
                      <td>
                        <div className="cell-title">
                          <span className="mono">{secondsLabel(rule.cooldownSeconds)}</span>
                          {rule.priority !== 0 ? <span className="cell-sub">priority {rule.priority}</span> : null}
                        </div>
                      </td>
                      <td><SeverityBadge severity={rule.incidentSeverity} /></td>
                      <td>
                        {rule.deletedAt ? (
                          <span className="state-dot state-off">Archived</span>
                        ) : canAdmin ? (
                          <Toggle
                            checked={rule.enabled}
                            label={`${rule.enabled ? 'Disable' : 'Enable'} ${rule.name}`}
                            disabled={toggleRule.isPending}
                            onChange={(enabled) => toggleRule.mutate({ rule, enabled })}
                          />
                        ) : (
                          <span className={`state-dot ${rule.enabled ? 'state-on' : 'state-off'}`}>
                            {rule.enabled ? 'Enabled' : 'Disabled'}
                          </span>
                        )}
                      </td>
                      <td>
                        <div className="cell-title">
                          <span>{timeAgo(rule.updatedAt)}</span>
                          <span className="cell-sub mono">{formatShortDate(rule.updatedAt)}</span>
                        </div>
                      </td>
                      <td>
                        <div className="row-actions">
                          {rule.deletedAt ? (
                            canAdmin ? (
                              <Button size="sm" variant="secondary" icon="refresh" loading={restoreRule.isPending} onClick={() => restoreRule.mutate(rule)}>
                                Restore
                              </Button>
                            ) : null
                          ) : canOperate ? (
                            <button
                              type="button"
                              className="icon-button"
                              title="Test against current window"
                              aria-label="Test rule"
                              onClick={() => void runTest(rule)}
                              disabled={testingId === rule.id}
                            >
                              {testingId === rule.id ? <span className="button-spinner" /> : <Icon name="play" size={14} />}
                            </button>
                          ) : null}
                          {canAdmin ? (
                            <>
                              <button type="button" className="icon-button" title="Edit rule" aria-label="Edit rule" onClick={() => openEdit(rule)}>
                                <Icon name="note" size={14} />
                              </button>
                              <button type="button" className="icon-button icon-danger" title="Delete rule" aria-label="Delete rule" onClick={() => setDeleteTarget(rule)}>
                                <Icon name="trash" size={14} />
                              </button>
                            </>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination
              page={rules.data.page}
              totalPages={rules.data.totalPages}
              total={rules.data.total}
              pageSize={rules.data.pageSize}
              noun="rules"
              onPageChange={(next) => updateParam('page', String(next))}
            />
          </>
        ) : (
          <EmptyState
            icon="rules"
            title={urlQuery ? 'No rules match this search' : 'No alert rules yet'}
            description={
              urlQuery
                ? 'Try another name or service pattern.'
                : 'Create a threshold rule to turn recurring events into incidents automatically.'
            }
            action={canAdmin ? <Button size="sm" variant="primary" icon="plus" onClick={openCreate}>Create the first rule</Button> : undefined}
          />
        )}
      </div>

      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editing ? 'Edit alert rule' : 'New alert rule'}
        description="The rule fires once per cooldown when the threshold is met and new matching events exist."
        width="720px"
        footer={
          <>
            <Button variant="secondary" onClick={() => setFormOpen(false)} disabled={saveRule.isPending}>Cancel</Button>
            <Button variant="primary" icon={editing ? 'check' : 'plus'} onClick={submitForm} loading={saveRule.isPending}>
              {editing ? 'Save rule' : 'Create rule'}
            </Button>
          </>
        }
      >
        <form onSubmit={submitForm} className="modal-form rule-form">
          <div className="form-grid form-grid-2">
            <Field label="Rule name" htmlFor="rule-name">
              <Input id="rule-name" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="Checkout error burst" />
            </Field>
            <Field label="Service pattern" hint="Exact name or glob, e.g. checkout-api or payments-*" htmlFor="rule-pattern">
              <Input id="rule-pattern" value={form.servicePattern} onChange={(event) => setForm({ ...form, servicePattern: event.target.value })} placeholder="checkout-api" />
            </Field>
          </div>
          <Field label="Description" htmlFor="rule-description">
            <Textarea id="rule-description" rows={2} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="What operational failure does this rule detect?" />
          </Field>
          <Field label="Severity conditions">
            <div className="checkbox-row">
              {SEVERITY_OPTIONS.map((severity) => (
                <label className={`check-chip severity-${severity}`} key={severity}>
                  <input
                    type="checkbox"
                    checked={form.severities.includes(severity)}
                    onChange={(event) => {
                      setForm({
                        ...form,
                        severities: event.target.checked
                          ? [...form.severities, severity]
                          : form.severities.filter((value) => value !== severity),
                      });
                    }}
                  />
                  <span className="check-box"><Icon name="check" size={11} /></span>
                  {severity.toUpperCase()}
                </label>
              ))}
            </div>
          </Field>
          <div className="form-grid form-grid-2">
            <Field label="Event types" hint="Comma-separated. Leave blank to match any type." htmlFor="rule-event-types">
              <Input id="rule-event-types" value={form.eventTypes} onChange={(event) => setForm({ ...form, eventTypes: event.target.value })} placeholder="http.request.failed, deploy.failed" />
            </Field>
            <Field label="Environments" hint="Comma-separated. Leave blank to match any environment." htmlFor="rule-environments">
              <Input id="rule-environments" value={form.environments} onChange={(event) => setForm({ ...form, environments: event.target.value })} placeholder="production" />
            </Field>
          </div>
          <div className="form-grid form-grid-3">
            <Field label="Threshold" hint="Minimum matching events" htmlFor="rule-threshold">
              <Input id="rule-threshold" type="number" min={1} max={100000} value={form.threshold} onChange={(event) => setForm({ ...form, threshold: event.target.value })} />
            </Field>
            <Field label="Window · seconds" hint="Rolling lookback" htmlFor="rule-window">
              <Input id="rule-window" type="number" min={1} max={86400} value={form.windowSeconds} onChange={(event) => setForm({ ...form, windowSeconds: event.target.value })} />
            </Field>
            <Field label="Cooldown · seconds" hint="Set 0 to allow immediate re-fire on new evidence" htmlFor="rule-cooldown">
              <Input id="rule-cooldown" type="number" min={0} max={604800} value={form.cooldownSeconds} onChange={(event) => setForm({ ...form, cooldownSeconds: event.target.value })} />
            </Field>
          </div>
          <Field
            label="Priority"
            hint="Higher-priority rules fire first. During the suppression window, an active higher-priority incident for the same service/environment suppresses this rule."
            htmlFor="rule-priority"
          >
            <Input id="rule-priority" type="number" min={-100} max={100} value={form.priority} onChange={(event) => setForm({ ...form, priority: event.target.value })} />
          </Field>
          <Field
            label="Reopen window · seconds (optional)"
            hint="Overrides the global reopen window for this rule. 0 disables automatic reopening for this rule; blank uses the global setting."
            htmlFor="rule-reopen"
          >
            <Input id="rule-reopen" type="number" min={0} max={604800} value={form.reopenWindowSeconds} onChange={(event) => setForm({ ...form, reopenWindowSeconds: event.target.value })} placeholder="global default" />
          </Field>
          <div className="form-grid form-grid-2">
            <Field label="Incident severity" htmlFor="rule-severity">
              <Select id="rule-severity" value={form.incidentSeverity} onChange={(event) => setForm({ ...form, incidentSeverity: event.target.value as Severity })}>
                {SEVERITY_OPTIONS.map((severity) => (
                  <option value={severity} key={severity}>{severity[0]!.toUpperCase() + severity.slice(1)}</option>
                ))}
              </Select>
            </Field>
            <div className="field">
              <label>Rule state</label>
              <div className="toggle-field">
                <Toggle checked={form.enabled} label="Rule enabled" onChange={(enabled) => setForm({ ...form, enabled })} />
                <span>{form.enabled ? 'Enabled — participates in evaluation' : 'Disabled — will not create incidents'}</span>
              </div>
            </div>
          </div>
          <div className="rule-preview">
            <span className="section-label">Evaluation preview</span>
            <p>{preview()}</p>
          </div>
          {formError ? <div className="form-error">{formError}</div> : null}
        </form>
      </Modal>

      <Modal
        open={Boolean(testResult)}
        onClose={() => setTestResult(null)}
        title="Rule test"
        description="Read-only evaluation against events currently inside the rule window."
        width="480px"
        footer={<Button variant="secondary" onClick={() => setTestResult(null)}>Close</Button>}
      >
        {testResult ? (
          <div className="test-result">
            <div className={`test-verdict ${testResult.conditionMet ? 'test-pass' : 'test-fail'}`}>
              <Icon name={testResult.conditionMet ? 'check' : 'alert'} size={18} />
              <div>
                <strong>{testResult.conditionMet ? 'Threshold currently met' : 'Threshold not met'}</strong>
                <span>
                  {testResult.matchingEventCount} matching event{testResult.matchingEventCount === 1 ? '' : 's'} vs threshold {testResult.threshold}.
                </span>
              </div>
            </div>
            <dl className="fact-list">
              <div><dt>Window</dt><dd>{secondsLabel(testResult.windowSeconds)}</dd></div>
              <div><dt>Window start</dt><dd>{formatShortDate(testResult.windowStart)}</dd></div>
              <div><dt>Latest match</dt><dd>{testResult.latestEventAt ? formatShortDate(testResult.latestEventAt) : 'none'}</dd></div>
            </dl>
            <p className="muted small">
              A live firing also requires the cooldown to have elapsed and at least one matching event after the last firing.
            </p>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Archive alert rule?"
        body={`"${deleteTarget?.name ?? ''}" will stop evaluating. Historical incidents and audit entries are preserved. You can restore it later from the Archived filter.`}
        confirmLabel="Archive rule"
        busy={deleteRule.isPending}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteRule.mutate(deleteTarget)}
      />
    </div>
  );
}

function splitList(value: string): string[] | null {
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length ? items : null;
}
