import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import type { ApiKeyRecord, Settings, User } from '../types';
import { usePageTitle } from '../lib/hooks';
import { formatDateTime, formatShortDate, timeAgo } from '../lib/format';
import {
  Button,
  ErrorState,
  Field,
  Input,
  PageHeader,
  Panel,
  Select,
  TableSkeleton,
  Toggle,
} from '../components/ui';
import { ConfirmDialog, Modal } from '../components/Modal';
import { Icon } from '../components/Icon';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';

interface UsersResponse {
  users: User[];
  assignableUsers: User[];
}

interface ApiKeysResponse {
  apiKeys: ApiKeyRecord[];
}

interface CreatedKey {
  id: string;
  name: string;
  prefix: string;
  key: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && Array.isArray(error.details)) {
    return error.details
      .map((item) => {
        const issue = item as { path?: string; message?: string };
        return `${issue.path ?? 'request'}: ${issue.message ?? 'invalid'}`;
      })
      .join(' · ');
  }
  return error instanceof Error ? error.message : 'Request failed';
}

export function SettingsPage() {
  usePageTitle('Settings');
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const isAdmin = user?.role === 'admin';

  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.get<{ settings: Settings }>('/settings'),
  });
  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: () => api.get<UsersResponse>('/auth/users'),
  });
  const keysQuery = useQuery({
    queryKey: ['api-keys'],
    queryFn: () => api.get<ApiKeysResponse>('/auth/api-keys'),
    enabled: isAdmin,
  });

  const [orgName, setOrgName] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [maxReopens, setMaxReopens] = useState('0');
  const [suppressionMinutes, setSuppressionMinutes] = useState('0');
  const [pagingProvider, setPagingProvider] = useState<'webhook' | 'pagerduty' | 'slack' | 'opsgenie'>('webhook');
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [reopenMinutes, setReopenMinutes] = useState('30');
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [newUserOpen, setNewUserOpen] = useState(false);
  const [newUser, setNewUser] = useState({ name: '', email: '', role: 'responder', password: '' });
  const [newUserError, setNewUserError] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [keyServicePattern, setKeyServicePattern] = useState('');
  const [keyEnvironment, setKeyEnvironment] = useState('');
  const [mfaSetupData, setMfaSetupData] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaPassword, setMfaPassword] = useState('');
  const [mfaError, setMfaError] = useState<string | null>(null);
  const [keyRateLimit, setKeyRateLimit] = useState('');
  const [resetTarget, setResetTarget] = useState<User | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState('');
  const [resetError, setResetError] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<CreatedKey | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyRecord | null>(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [passwordForm, setPasswordForm] = useState({ current: '', next: '', confirm: '' });
  const [passwordError, setPasswordError] = useState<string | null>(null);

  useEffect(() => {
    if (!settingsQuery.data) return;
    setOrgName(settingsQuery.data.settings.organizationName);
    setWebhookUrl(settingsQuery.data.settings.webhookUrl ?? '');
    setMaxReopens(String(settingsQuery.data.settings.maxReopens ?? 0));
    setSuppressionMinutes(String(Math.round((settingsQuery.data.settings.suppressionWindowSeconds ?? 0) / 60)));
    setPagingProvider(settingsQuery.data.settings.pagingProvider ?? 'webhook');
    setReopenMinutes(String(Math.round(settingsQuery.data.settings.reopenWindowSeconds / 60)));
  }, [settingsQuery.data]);

  const saveSettings = useMutation({
    mutationFn: () =>
      api.patch<{ settings: Settings }>('/settings', {
        organizationName: orgName.trim(),
        reopenWindowSeconds: Math.round(Number(reopenMinutes) * 60),
        webhookUrl: webhookUrl.trim(),
        maxReopens: Number(maxReopens) || 0,
        suppressionWindowSeconds: Math.round(Number(suppressionMinutes) * 60) || 0,
        pagingProvider,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      toast({ title: 'Settings saved', message: 'Change recorded in the audit history.', tone: 'success' });
    },
    onError: (error) => setSettingsError(errorMessage(error)),
  });

  const createUser = useMutation({
    mutationFn: () =>
      api.post('/auth/users', {
        name: newUser.name.trim(),
        email: newUser.email.trim(),
        role: newUser.role,
        password: newUser.password,
      }),
    onSuccess: () => {
      setNewUserOpen(false);
      setNewUser({ name: '', email: '', role: 'responder', password: '' });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      toast({ title: 'Team member created', tone: 'success' });
    },
    onError: (error) => setNewUserError(errorMessage(error)),
  });

  const setUserDisabled = useMutation({
    mutationFn: ({ id, disabled }: { id: string; disabled: boolean }) =>
      api.patch(`/auth/users/${id}`, { disabled }),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      toast({ title: variables.disabled ? 'Member disabled' : 'Member re-enabled', tone: 'success' });
    },
    onError: (error) => toast({ title: 'Could not update member', message: errorMessage(error), tone: 'error' }),
  });

  const resetUserPassword = useMutation({
    mutationFn: () =>
      api.post(`/auth/users/${resetTarget!.id}/reset-password`, { newPassword: resetPasswordValue }),
    onSuccess: () => {
      setResetTarget(null);
      setResetPasswordValue('');
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      toast({ title: 'Password reset', message: 'The member must sign in with the new password.', tone: 'success' });
    },
    onError: (error) => setResetError(errorMessage(error)),
  });

  const selfRecord = usersQuery.data?.users.find((member) => member.id === user?.id);
  const mfaEnabled = selfRecord?.totpEnabled ?? false;

  const startMfaSetup = useMutation({
    mutationFn: () => api.post<{ secret: string; otpauthUri: string }>('/auth/mfa/setup', {}),
    onSuccess: (result) => {
      setMfaSetupData(result);
      setMfaError(null);
    },
    onError: (error) => setMfaError(errorMessage(error)),
  });

  const confirmMfa = useMutation({
    mutationFn: () => api.post<{ backupCodes: string[] }>('/auth/mfa/confirm', { code: mfaCode.trim() }),
    onSuccess: (result) => {
      setMfaSetupData(null);
      setMfaCode('');
      setBackupCodes(result.backupCodes ?? []);
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      toast({ title: 'MFA enabled', message: 'New sign-ins will require an authenticator code.', tone: 'success' });
    },
    onError: (error) => setMfaError(errorMessage(error)),
  });

  const regenerateBackupCodes = useMutation({
    mutationFn: () => api.post<{ backupCodes: string[] }>('/auth/mfa/backup-codes', {}),
    onSuccess: (result) => {
      setBackupCodes(result.backupCodes ?? []);
      void queryClient.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (error) => setMfaError(errorMessage(error)),
  });

  const disableMfa = useMutation({
    mutationFn: () => api.post('/auth/mfa/disable', { password: mfaPassword }),
    onSuccess: () => {
      setMfaPassword('');
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      toast({ title: 'MFA disabled', tone: 'success' });
    },
    onError: (error) => setMfaError(errorMessage(error)),
  });

  const createKey = useMutation({
    mutationFn: () =>
      api.post<{ apiKey: CreatedKey }>('/auth/api-keys', {
        name: keyName.trim(),
        servicePattern: keyServicePattern.trim() || null,
        environment: keyEnvironment.trim() || null,
        rateLimitPerMinute: keyRateLimit.trim() === '' ? null : Number(keyRateLimit),
      }),
    onSuccess: (result) => {
      setKeyOpen(false);
      setKeyName('');
      setKeyServicePattern('');
      setKeyEnvironment('');
      setKeyRateLimit('');
      setCreatedKey(result.apiKey);
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (error) => setKeyError(errorMessage(error)),
  });

  const revokeKey = useMutation({
    mutationFn: (id: string) => api.delete(`/auth/api-keys/${id}`),
    onSuccess: () => {
      setRevokeTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      toast({ title: 'API key revoked', tone: 'success' });
    },
    onError: (error) => toast({ title: 'Could not revoke key', message: errorMessage(error), tone: 'error' }),
  });

  const changePassword = useMutation({
    mutationFn: () =>
      api.post('/auth/change-password', {
        currentPassword: passwordForm.current,
        newPassword: passwordForm.next,
      }),
    onSuccess: () => {
      setPasswordOpen(false);
      setPasswordForm({ current: '', next: '', confirm: '' });
      toast({
        title: 'Password changed',
        message: 'All other sessions have been revoked.',
        tone: 'success',
      });
    },
    onError: (error) => setPasswordError(errorMessage(error)),
  });

  function submitSettings(event: FormEvent) {
    event.preventDefault();
    setSettingsError(null);
    if (!orgName.trim()) return setSettingsError('Organization name is required.');
    const minutes = Number(reopenMinutes);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 10080) {
      return setSettingsError('Reopen window must be between 0 and 10,080 minutes.');
    }
    saveSettings.mutate();
  }

  function submitNewUser(event: FormEvent) {
    event.preventDefault();
    setNewUserError(null);
    if (newUser.name.trim().length < 2) return setNewUserError('Name must be at least 2 characters.');
    if (!newUser.email.includes('@')) return setNewUserError('Enter a valid email.');
    if (newUser.password.length < 12) return setNewUserError('Password must be at least 12 characters.');
    createUser.mutate();
  }

  function submitKey(event: FormEvent) {
    event.preventDefault();
    setKeyError(null);
    if (!keyName.trim()) return setKeyError('Give the key a recognizable name.');
    createKey.mutate();
  }

  function submitPassword(event: FormEvent) {
    event.preventDefault();
    setPasswordError(null);
    if (passwordForm.next.length < 12) return setPasswordError('New password must be at least 12 characters.');
    if (passwordForm.next !== passwordForm.confirm) return setPasswordError('Passwords do not match.');
    if (passwordForm.current === passwordForm.next) return setPasswordError('New password must differ from the current password.');
    changePassword.mutate();
  }

  async function copyKey() {
    if (!createdKey) return;
    try {
      await navigator.clipboard.writeText(createdKey.key);
      toast({ title: 'API key copied', tone: 'success' });
    } catch {
      toast({ title: 'Clipboard unavailable', message: 'Select and copy the key manually.', tone: 'error' });
    }
  }

  const settings = settingsQuery.data?.settings;
  const users = usersQuery.data?.users ?? [];
  const keys = keysQuery.data?.apiKeys ?? [];

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow="Configure"
        title="Settings"
        description="Local deployment configuration, ingestion credentials, team access and security posture."
      />

      {settingsQuery.isError ? (
        <ErrorState message={errorMessage(settingsQuery.error)} onRetry={() => void settingsQuery.refetch()} />
      ) : settingsQuery.isLoading ? (
        <Panel><TableSkeleton rows={4} columns={2} /></Panel>
      ) : settings ? (
        <>
          <div className="settings-grid">
            <Panel title="Operations" action={<span className="panel-caption">admin editable</span>}>
              <form onSubmit={submitSettings} className="modal-form">
                <Field label="Organization name" hint="Displayed on the overview and in the interface." htmlFor="org-name">
                  <Input id="org-name" value={orgName} onChange={(event) => setOrgName(event.target.value)} disabled={!isAdmin} />
                </Field>
                <Field
                  label="Automatic reopen window · minutes"
                  hint="A resolved incident reopens when a matching rule fires within this window. 0 disables automatic reopening."
                  htmlFor="reopen-window"
                >
                  <Input
                    id="reopen-window"
                    type="number"
                    min={0}
                    max={10080}
                    value={reopenMinutes}
                    onChange={(event) => setReopenMinutes(event.target.value)}
                    disabled={!isAdmin}
                  />
                </Field>
                <Field
                  label="Incident webhook URL"
                  hint="Optional. POSTed JSON on incident created/resolved/reopened. Leave blank to disable. Sign payloads by setting NOTIFICATION_WEBHOOK_SECRET on the server."
                  htmlFor="webhook-url"
                >
                  <Input
                    id="webhook-url"
                    value={webhookUrl}
                    onChange={(event) => setWebhookUrl(event.target.value)}
                    disabled={!isAdmin}
                    placeholder="https://hooks.example.test/incidentdeck"
                  />
                </Field>
                <Field
                  label="Maximum reopens per incident"
                  hint="Manual and automatic reopens stop at this count. 0 = unlimited."
                  htmlFor="max-reopens"
                >
                  <Input
                    id="max-reopens"
                    type="number"
                    min={0}
                    max={100}
                    value={maxReopens}
                    onChange={(event) => setMaxReopens(event.target.value)}
                    disabled={!isAdmin}
                  />
                </Field>
                <Field
                  label="Suppression window · minutes"
                  hint="While a higher-priority incident is active for a service/environment, lower-priority rules are suppressed for this long. 0 disables suppression."
                  htmlFor="suppression-window"
                >
                  <Input
                    id="suppression-window"
                    type="number"
                    min={0}
                    max={10080}
                    value={suppressionMinutes}
                    onChange={(event) => setSuppressionMinutes(event.target.value)}
                    disabled={!isAdmin}
                  />
                </Field>
                <Field label="Notification format" hint="PagerDuty uses PAGERDUTY_ROUTING_KEY on the server and expects the Events API v2 URL as the webhook URL. Slack expects an incoming-webhook URL. Opsgenie uses NOTIFICATION_WEBHOOK_SECRET as its GeniKey." htmlFor="paging-provider">
                  <Select id="paging-provider" value={pagingProvider} disabled={!isAdmin} onChange={(event) => setPagingProvider(event.target.value as 'webhook' | 'pagerduty' | 'slack' | 'opsgenie')}>
                    <option value="webhook">Generic webhook (JSON)</option>
                    <option value="pagerduty">PagerDuty Events API v2</option>
                    <option value="slack">Slack incoming webhook</option>
                    <option value="opsgenie">Opsgenie (secret used as GeniKey)</option>
                  </Select>
                </Field>
                <div className="settings-readout">
                  <div><span className="fact-label">Session lifetime</span><strong>{settings.sessionTtlHours} hours</strong></div>
                  <div><span className="fact-label">Reopen window</span><strong>{Number(reopenMinutes) > 0 ? `${reopenMinutes} min` : 'disabled'}</strong></div>
                </div>
                {settingsError ? <div className="form-error">{settingsError}</div> : null}
                {isAdmin ? (
                  <div className="form-actions">
                    <Button type="submit" variant="primary" size="sm" loading={saveSettings.isPending}>Save operations settings</Button>
                  </div>
                ) : (
                  <p className="readonly-note">Only administrators can change operations settings.</p>
                )}
              </form>
            </Panel>

            <Panel title="Security posture">
              <div className="security-list">
                <div>
                  <Icon name="shield" size={16} />
                  <div>
                    <strong>HTTP-only session cookies</strong>
                    <span>SameSite=Strict, Secure when TLS is enabled. Opaque tokens are hashed at rest.</span>
                  </div>
                </div>
                <div>
                  <Icon name="key" size={16} />
                  <div>
                    <strong>Argon2id password hashing</strong>
                    <span>19 MiB memory, 2 iterations. Passwords never appear in logs or API responses.</span>
                  </div>
                </div>
                <div>
                  <Icon name="rules" size={16} />
                  <div>
                    <strong>CSRF on state changes</strong>
                    <span>Session-authenticated mutations require a per-session token header.</span>
                  </div>
                </div>
                <div>
                  <Icon name="audit" size={16} />
                  <div>
                    <strong>Append-only audit trail</strong>
                    <span>Database triggers block updates and deletes on incident activity and audit rows.</span>
                  </div>
                </div>
              </div>
              <div className="mfa-block">
                <span className="section-label">Two-factor authentication</span>
                {mfaEnabled ? (
                  <>
                    <p className="muted small">MFA is enabled for your account. New sign-ins require a 6-digit authenticator code after the password.</p>
                    <Field label="Password to disable MFA" htmlFor="mfa-disable-password">
                      <Input id="mfa-disable-password" type="password" autoComplete="current-password" value={mfaPassword} onChange={(event) => setMfaPassword(event.target.value)} />
                    </Field>
                    <div className="form-actions">
                      <Button size="sm" variant="ghost" icon="refresh" loading={regenerateBackupCodes.isPending} onClick={() => regenerateBackupCodes.mutate()}>Regenerate backup codes</Button>
                      <Button size="sm" variant="secondary" icon="shield" loading={disableMfa.isPending} disabled={!mfaPassword} onClick={() => disableMfa.mutate()}>Disable MFA</Button>
                    </div>
                  </>
                ) : mfaSetupData ? (
                  <>
                    <p className="muted small">Add this secret to your authenticator app (or use the otpauth URI), then confirm with a current code:</p>
                    <code className="code-block mfa-secret">{mfaSetupData.secret}</code>
                    <code className="code-block">{mfaSetupData.otpauthUri}</code>
                    <Field label="Confirmation code" htmlFor="mfa-code">
                      <Input id="mfa-code" inputMode="numeric" value={mfaCode} onChange={(event) => setMfaCode(event.target.value)} placeholder="123456" />
                    </Field>
                    <div className="form-actions">
                      <Button size="sm" variant="primary" icon="check" loading={confirmMfa.isPending} disabled={!/^\d{6}$/.test(mfaCode.trim())} onClick={() => confirmMfa.mutate()}>Confirm setup</Button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="muted small">Require an authenticator code at sign-in. Needs MFA_ENCRYPTION_KEY configured on the server.</p>
                    <div className="form-actions">
                      <Button size="sm" variant="secondary" icon="shield" loading={startMfaSetup.isPending} onClick={() => startMfaSetup.mutate()}>Start MFA setup</Button>
                    </div>
                  </>
                )}
                {backupCodes.length > 0 ? (
                  <div>
                    <p className="muted small">Save these backup codes now — each works once and they will not be shown again:</p>
                    <div className="backup-codes">
                      {backupCodes.map((code) => (
                        <code className="code-block backup-code" key={code}>{code}</code>
                      ))}
                    </div>
                    <div className="form-actions">
                      <Button size="sm" variant="secondary" onClick={() => setBackupCodes([])}>Done</Button>
                    </div>
                  </div>
                ) : null}
                {mfaError ? <div className="form-error">{mfaError}</div> : null}
              </div>
              <div className="form-actions">
                <Button size="sm" variant="secondary" icon="key" onClick={() => { setPasswordError(null); setPasswordOpen(true); }}>
                  Change my password
                </Button>
              </div>
            </Panel>
          </div>

          {isAdmin ? (
            <Panel
              title="Ingestion API keys"
              action={<Button size="sm" variant="primary" icon="plus" onClick={() => { setKeyError(null); setKeyOpen(true); }}>Create key</Button>}
              flush
            >
              <div className="keys-hint">
                <Icon name="key" size={15} />
                <span>
                  Send events with <code>X-API-Key</code> to <code>POST /api/events</code>. Keys are shown once and stored as SHA-256 hashes.
                </span>
              </div>
              {keysQuery.isLoading ? (
                <TableSkeleton rows={3} columns={4} />
              ) : keysQuery.isError ? (
                <ErrorState compact message={errorMessage(keysQuery.error)} onRetry={() => void keysQuery.refetch()} />
              ) : keys.length ? (
                <div className="table-wrap">
                  <table className="data-table keys-table">
                    <thead>
                      <tr>
                        <th scope="col">Name</th>
                        <th scope="col">Prefix</th>
                        <th scope="col">Created</th>
                        <th scope="col">Scope</th>
                        <th scope="col">Rate/min</th>
                        <th scope="col">Last used</th>
                        <th scope="col">Status</th>
                        <th scope="col" aria-label="Actions" />
                      </tr>
                    </thead>
                    <tbody>
                      {keys.map((key) => (
                        <tr key={key.id}>
                          <td><strong>{key.name}</strong></td>
                          <td><code className="inline-code">{key.prefix}…</code></td>
                          <td className="muted">{formatDateTime(key.createdAt)}</td>
                          <td><span className="tag tag-mono">{key.servicePattern ?? '*'} · {key.environment ?? 'any'}</span></td>
                          <td className="mono">{key.rateLimitPerMinute ?? '—'}</td>
                          <td className="muted">{key.lastUsedAt ? timeAgo(key.lastUsedAt) : 'Never'}</td>
                          <td>
                            <span className={`state-dot ${key.revokedAt ? 'state-off' : 'state-on'}`}>
                              {key.revokedAt ? 'Revoked' : 'Active'}
                            </span>
                          </td>
                          <td>
                            {key.revokedAt ? null : (
                              <Button size="sm" variant="ghost" onClick={() => setRevokeTarget(key)}>Revoke</Button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="empty-inline">No ingestion keys yet. Create one before sending events.</div>
              )}
            </Panel>
          ) : null}

          <div className="settings-grid">
            <Panel
              title="Team & access"
              action={isAdmin ? <Button size="sm" variant="secondary" icon="plus" onClick={() => { setNewUserError(null); setNewUserOpen(true); }}>Add member</Button> : undefined}
              flush
            >
              {usersQuery.isLoading ? (
                <TableSkeleton rows={3} columns={3} />
              ) : usersQuery.isError ? (
                <ErrorState compact message={errorMessage(usersQuery.error)} onRetry={() => void usersQuery.refetch()} />
              ) : (
                <div className="table-wrap">
                  <table className="data-table team-table">
                    <thead>
                      <tr><th scope="col">Member</th><th scope="col">Role</th><th scope="col">Created</th>{isAdmin ? <th scope="col">Actions</th> : null}</tr>
                    </thead>
                    <tbody>
                      {users.map((member) => (
                        <tr key={member.id}>
                          <td>
                            <div className="member-cell">
                              <span className="avatar avatar-sm">
                                {member.name.split(/\s+/).map((part) => part[0]).slice(0, 2).join('').toUpperCase()}
                              </span>
                              <div className="cell-title">
                                <strong>{member.name} {member.disabled ? <span className="tag">Disabled</span> : null}</strong>
                                <span className="cell-sub">{member.email}</span>
                              </div>
                            </div>
                          </td>
                          <td><span className={`role-tag role-${member.role}`}>{member.role}</span></td>
                          <td className="muted">{member.createdAt ? formatShortDate(member.createdAt) : '—'}</td>
                          {isAdmin ? (
                            <td>
                              {member.id === user?.id ? (
                                <span className="muted small">You</span>
                              ) : (
                                <span className="row-actions">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={setUserDisabled.isPending}
                                    onClick={() => setUserDisabled.mutate({ id: member.id, disabled: !member.disabled })}
                                  >
                                    {member.disabled ? 'Enable' : 'Disable'}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => { setResetError(null); setResetPasswordValue(''); setResetTarget(member); }}
                                  >
                                    Reset password
                                  </Button>
                                </span>
                              )}
                            </td>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="role-legend">
                <div><span className="role-tag role-admin">admin</span> Rules, credentials, settings, all incident actions.</div>
                <div><span className="role-tag role-responder">responder</span> Incident response and read access.</div>
                <div><span className="role-tag role-viewer">viewer</span> Read-only access to every screen.</div>
              </div>
            </Panel>

            <Panel title="Operational runbook">
              <div className="runbook">
                <div>
                  <span className="fact-label">Database migrations</span>
                  <code className="code-block">npm run migrate</code>
                  <span className="muted small">Applied automatically at startup when AUTO_MIGRATE=true.</span>
                </div>
                <div>
                  <span className="fact-label">Backup</span>
                  <code className="code-block">npm run backup</code>
                  <span className="muted small">Writes an integrity-checked SQLite snapshot to ./backups.</span>
                </div>
                <div>
                  <span className="fact-label">Restore</span>
                  <code className="code-block">npm run restore -- backups/file.db --yes</code>
                  <span className="muted small">Stop the server first. The current database is backed up before replacement.</span>
                </div>
                <div>
                  <span className="fact-label">Local event simulator</span>
                  <code className="code-block">npm run simulate -- --count=20</code>
                  <span className="muted small">Uses SEED_API_KEY from .env. Use --scenario=incident to trigger seeded rules.</span>
                </div>
              </div>
            </Panel>
          </div>
        </>
      ) : null}

      <Modal
        open={newUserOpen}
        onClose={() => setNewUserOpen(false)}
        title="Add team member"
        description="Create a local account and share the initial password through a secure channel."
        footer={
          <>
            <Button variant="secondary" onClick={() => setNewUserOpen(false)} disabled={createUser.isPending}>Cancel</Button>
            <Button variant="primary" icon="plus" onClick={submitNewUser} loading={createUser.isPending}>Create member</Button>
          </>
        }
      >
        <form onSubmit={submitNewUser} className="modal-form">
          <Field label="Full name" htmlFor="new-user-name">
            <Input id="new-user-name" value={newUser.name} onChange={(event) => setNewUser({ ...newUser, name: event.target.value })} />
          </Field>
          <Field label="Email" htmlFor="new-user-email">
            <Input id="new-user-email" type="email" value={newUser.email} onChange={(event) => setNewUser({ ...newUser, email: event.target.value })} />
          </Field>
          <Field label="Role" htmlFor="new-user-role">
            <Select id="new-user-role" value={newUser.role} onChange={(event) => setNewUser({ ...newUser, role: event.target.value })}>
              <option value="responder">Responder</option>
              <option value="viewer">Viewer</option>
              <option value="admin">Administrator</option>
            </Select>
          </Field>
          <Field label="Initial password" hint="Minimum 12 characters. Stored as an Argon2id hash." htmlFor="new-user-password">
            <Input id="new-user-password" type="password" value={newUser.password} onChange={(event) => setNewUser({ ...newUser, password: event.target.value })} autoComplete="new-password" />
          </Field>
          {newUserError ? <div className="form-error">{newUserError}</div> : null}
        </form>
      </Modal>

      <Modal
        open={keyOpen}
        onClose={() => setKeyOpen(false)}
        title="Create ingestion API key"
        description="The full key is displayed once. It is hashed before storage."
        footer={
          <>
            <Button variant="secondary" onClick={() => setKeyOpen(false)} disabled={createKey.isPending}>Cancel</Button>
            <Button variant="primary" icon="key" onClick={submitKey} loading={createKey.isPending}>Create key</Button>
          </>
        }
      >
        <form onSubmit={submitKey} className="modal-form">
          <Field label="Key name" hint="Name the integration that will use it, e.g. production-shipper." htmlFor="key-name">
            <Input id="key-name" value={keyName} onChange={(event) => setKeyName(event.target.value)} placeholder="production-shipper" />
          </Field>
          <div className="form-grid form-grid-2">
            <Field label="Service pattern (optional)" hint="Glob such as checkout-* or payments-worker. Blank allows any service." htmlFor="key-service-pattern">
              <Input id="key-service-pattern" value={keyServicePattern} onChange={(event) => setKeyServicePattern(event.target.value)} placeholder="checkout-*" />
            </Field>
            <Field label="Environment (optional)" hint="Blank allows any environment." htmlFor="key-environment">
              <Input id="key-environment" value={keyEnvironment} onChange={(event) => setKeyEnvironment(event.target.value)} placeholder="production" />
            </Field>
          </div>
          <Field label="Rate limit per minute (optional)" hint="Maximum ingestion requests for this key per minute. Blank means only the global limiter applies." htmlFor="key-rate">
            <Input id="key-rate" type="number" min={1} value={keyRateLimit} onChange={(event) => setKeyRateLimit(event.target.value)} placeholder="600" />
          </Field>
          {keyError ? <div className="form-error">{keyError}</div> : null}
        </form>
      </Modal>

      <Modal
        open={Boolean(createdKey)}
        onClose={() => setCreatedKey(null)}
        title="Ingestion key created"
        description="Copy this key now. It cannot be retrieved again."
        width="620px"
        footer={
          <>
            <Button variant="secondary" icon="copy" onClick={() => void copyKey()}>Copy key</Button>
            <Button variant="primary" onClick={() => setCreatedKey(null)}>Done</Button>
          </>
        }
      >
        {createdKey ? (
          <div className="key-reveal">
            <div className="callout">
              <Icon name="shield" size={16} />
              <span>Store this value in a secret manager. It grants event ingestion access only.</span>
            </div>
            <code className="code-block key-value">{createdKey.key}</code>
            <div className="key-example">
              <span className="fact-label">Example request</span>
              <pre className="json-block">{`curl -X POST http://127.0.0.1:4000/api/events \\
  -H "content-type: application/json" \\
  -H "x-api-key: ${createdKey.key}" \\
  -d '{
    "service": "checkout-api",
    "eventType": "http.request.failed",
    "severity": "error",
    "message": "Checkout returned 503",
    "idempotencyKey": "manual-${Date.now()}"
  }'`}</pre>
            </div>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        title="Revoke ingestion key?"
        body={`"${revokeTarget?.name ?? ''}" will stop authenticating immediately. Existing events remain intact.`}
        confirmLabel="Revoke key"
        busy={revokeKey.isPending}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => revokeTarget && revokeKey.mutate(revokeTarget.id)}
      />

      <Modal
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        title="Reset password"
        description={resetTarget ? `Set a new password for ${resetTarget.name} (${resetTarget.email}). All of their sessions are revoked.` : undefined}
        footer={
          <>
            <Button variant="secondary" onClick={() => setResetTarget(null)} disabled={resetUserPassword.isPending}>Cancel</Button>
            <Button variant="primary" icon="key" loading={resetUserPassword.isPending} onClick={() => {
              if (resetPasswordValue.length < 12) return setResetError('Password must be at least 12 characters.');
              resetUserPassword.mutate();
            }}>Reset password</Button>
          </>
        }
      >
        <div className="modal-form">
          <Field label="New password" hint="Minimum 12 characters. Share it with the member through a secure channel." htmlFor="admin-reset-password">
            <Input id="admin-reset-password" type="password" autoComplete="new-password" value={resetPasswordValue} onChange={(event) => setResetPasswordValue(event.target.value)} />
          </Field>
          {resetError ? <div className="form-error">{resetError}</div> : null}
        </div>
      </Modal>

      <Modal
        open={passwordOpen}
        onClose={() => setPasswordOpen(false)}
        title="Change password"
        description="All other sessions will be revoked immediately after the change."
        footer={
          <>
            <Button variant="secondary" onClick={() => setPasswordOpen(false)} disabled={changePassword.isPending}>Cancel</Button>
            <Button variant="primary" icon="key" onClick={submitPassword} loading={changePassword.isPending}>Change password</Button>
          </>
        }
      >
        <form onSubmit={submitPassword} className="modal-form">
          <Field label="Current password" htmlFor="current-password">
            <Input id="current-password" type="password" autoComplete="current-password" value={passwordForm.current} onChange={(event) => setPasswordForm({ ...passwordForm, current: event.target.value })} />
          </Field>
          <Field label="New password" hint="Minimum 12 characters." htmlFor="next-password">
            <Input id="next-password" type="password" autoComplete="new-password" value={passwordForm.next} onChange={(event) => setPasswordForm({ ...passwordForm, next: event.target.value })} />
          </Field>
          <Field label="Confirm new password" htmlFor="confirm-password">
            <Input id="confirm-password" type="password" autoComplete="new-password" value={passwordForm.confirm} onChange={(event) => setPasswordForm({ ...passwordForm, confirm: event.target.value })} />
          </Field>
          {passwordError ? <div className="form-error">{passwordError}</div> : null}
        </form>
      </Modal>
    </div>
  );
}
