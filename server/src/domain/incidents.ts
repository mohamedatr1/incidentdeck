import crypto from 'node:crypto';
import type { IncidentStatus } from '../types';

export const INCIDENT_TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  open: ['acknowledged'],
  acknowledged: ['resolved'],
  resolved: ['open'],
};

export class InvalidIncidentTransitionError extends Error {
  readonly from: IncidentStatus;
  readonly to: IncidentStatus;

  constructor(from: IncidentStatus, to: IncidentStatus) {
    super(`Cannot transition incident from ${from} to ${to}`);
    this.name = 'InvalidIncidentTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: IncidentStatus, to: IncidentStatus): boolean {
  return INCIDENT_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: IncidentStatus, to: IncidentStatus): void {
  if (!canTransition(from, to)) throw new InvalidIncidentTransitionError(from, to);
}

/**
 * The automatic reopen window is measured from resolved_at. A window of 0
 * disables automatic reopening; manual reopening remains available.
 */
export function canAutoReopen(
  resolvedAt: string | null,
  now: Date,
  reopenWindowSeconds: number,
): boolean {
  if (!resolvedAt || reopenWindowSeconds <= 0) return false;
  const resolvedMs = new Date(resolvedAt).getTime();
  if (!Number.isFinite(resolvedMs)) return false;
  const elapsed = now.getTime() - resolvedMs;
  return elapsed >= 0 && elapsed <= reopenWindowSeconds * 1000;
}

export function incidentFingerprint(ruleId: string, service: string, environment: string): string {
  return crypto
    .createHash('sha256')
    .update(`${ruleId}\u0000${service.toLowerCase()}\u0000${environment.toLowerCase()}`)
    .digest('hex')
    .slice(0, 32);
}

export function severityRank(severity: string): number {
  switch (severity) {
    case 'critical':
      return 4;
    case 'error':
      return 3;
    case 'warning':
      return 2;
    default:
      return 1;
  }
}
