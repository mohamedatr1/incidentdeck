import { Link } from 'react-router-dom';
import type { Incident } from '../types';
import { incidentReference, timeAgo } from '../lib/format';
import { StatusBadge } from './ui';

export function IncidentRow({ incident, compact = false }: { incident: Incident; compact?: boolean }) {
  return (
    <Link
      to={`/incidents/${incident.id}`}
      className={`incident-row severity-rail severity-rail-${incident.severity}${compact ? ' incident-row-compact' : ''}`}
    >
      <div className="incident-row-main">
        <span className="incident-ref">{incidentReference(incident.id)}</span>
        <strong>{incident.title}</strong>
        <span className="incident-meta">
          {incident.service} · {incident.environment}
        </span>
      </div>
      <div className="incident-row-side">
        <StatusBadge status={incident.status} />
        <span className="incident-owner">{incident.assignedToName ?? 'Unassigned'}</span>
        <span className="incident-time">{timeAgo(incident.updatedAt)}</span>
      </div>
    </Link>
  );
}
