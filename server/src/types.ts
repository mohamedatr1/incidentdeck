export const SEVERITIES = ['info', 'warning', 'error', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const INCIDENT_STATUSES = ['open', 'acknowledged', 'resolved'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const ROLES = ['admin', 'responder', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export interface UserIdentity {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export type Actor =
  | { kind: 'user'; id: string; label: string }
  | { kind: 'system'; label: string }
  | { kind: 'apiKey'; label: string; keyId?: string };

export const ACTIVITY_TYPES = [
  'incident_created',
  'alert_triggered',
  'incident_acknowledged',
  'responder_assigned',
  'responder_unassigned',
  'severity_changed',
  'incident_updated',
  'note_added',
  'incident_resolved',
  'incident_reopened',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export interface AlertRule {
  id: string;
  name: string;
  description: string | null;
  servicePattern: string;
  severities: Severity[];
  eventTypes: string[] | null;
  environments: string[] | null;
  threshold: number;
  windowSeconds: number;
  cooldownSeconds: number;
  reopenWindowSeconds: number | null;
  priority: number;
  incidentSeverity: Severity;
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface EventRecord {
  id: string;
  service: string;
  eventType: string;
  severity: Severity;
  message: string;
  occurredAt: string;
  environment: string;
  metadata: Record<string, unknown> | null;
  idempotencyKey: string;
  receivedAt: string;
}

export interface IncidentRecord {
  id: string;
  title: string;
  description: string;
  severity: Severity;
  service: string;
  environment: string;
  status: IncidentStatus;
  fingerprint: string;
  assignedTo: string | null;
  assignedToName?: string | null;
  ruleId: string | null;
  createdAt: string;
  updatedAt: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  resolutionSummary: string | null;
  firstEventAt: string;
  lastEventAt: string;
  reopenCount: number;
  version: number;
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
}

export function incidentReference(id: string): string {
  return `INC-${id.replace(/^inc_/, '').slice(0, 8).toUpperCase()}`;
}

export function nowIso(clock: { now(): Date } = { now: () => new Date() }): string {
  return clock.now().toISOString();
}

export function parseJsonArray(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}
