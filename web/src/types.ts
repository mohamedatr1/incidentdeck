export const SEVERITIES = ['info', 'warning', 'error', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

export type IncidentStatus = 'open' | 'acknowledged' | 'resolved';
export type Role = 'admin' | 'responder' | 'viewer';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  disabled?: boolean;
  totpEnabled?: boolean;
  createdAt?: string;
}

export interface Incident {
  id: string;
  title: string;
  description: string;
  severity: Severity;
  service: string;
  environment: string;
  status: IncidentStatus;
  fingerprint: string;
  assignedTo: string | null;
  assignedToName: string | null;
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

export interface Activity {
  id: string;
  incidentId: string;
  type: string;
  actorId: string | null;
  actorLabel: string;
  details: Record<string, unknown>;
  createdAt: string;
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

export interface ServiceSummary {
  id: string;
  name: string;
  displayName: string;
  description: string | null;
  ownerTeam: string | null;
  onCallUserId: string | null;
  onCallUserName: string | null;
  onCallRotation: { userIds: string[]; periodMinutes: number } | null;
  createdAt: string;
  updatedAt: string;
  activeIncidentCount: number;
  eventCount24h: number;
  lastEventAt: string | null;
}

export interface AuditRecord {
  id: string;
  actorLabel: string;
  action: string;
  targetType: string;
  targetId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface Overview {
  generatedAt: string;
  organizationName: string;
  services: number;
  activeIncidents: number;
  countsByStatus: Record<IncidentStatus, number>;
  resolvedLast24h: number;
  activeBySeverity: Record<Severity, number>;
  events24h: number;
  eventsPrevious24h: number;
  eventsBySeverity24h: Record<Severity, number>;
  hourlyEvents: Array<{ hour: string; count: number }>;
  topServices: Array<{ service: string; count: number }>;
  firings24h: number;
  enabledRules: number;
  auditEvents24h: number;
  mttaSeconds: number | null;
  mttrSeconds: number | null;
  recentIncidents: Incident[];
}

export interface Settings {
  reopenWindowSeconds: number;
  organizationName: string;
  webhookUrl: string;
  maxReopens: number;
  suppressionWindowSeconds: number;
  pagingProvider: 'webhook' | 'pagerduty' | 'slack' | 'opsgenie';
  sessionTtlHours: number;
  updatedAt: string | null;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  servicePattern: string | null;
  environment: string | null;
  rateLimitPerMinute: number | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface PublicStatus {
  organizationName: string;
  generatedAt: string;
  status: 'operational' | 'degraded';
  totals: { services: number; activeIncidents: number };
  services: Array<{
    name: string;
    displayName: string;
    status: 'operational' | 'degraded';
    activeIncidents: number;
  }>;
}

export interface MeResponse {
  user: User;
  csrfToken: string;
}
