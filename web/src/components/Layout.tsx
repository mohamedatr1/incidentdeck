import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import type { EventRecord, Incident, Overview, Page } from '../types';
import { Icon, type IconName } from './Icon';

const NAV_SECTIONS: Array<{
  label: string;
  items: Array<{ to: string; label: string; icon: IconName; end?: boolean }>;
}> = [
  {
    label: 'Operate',
    items: [
      { to: '/', label: 'Overview', icon: 'overview', end: true },
      { to: '/incidents', label: 'Incidents', icon: 'incidents' },
      { to: '/events', label: 'Events', icon: 'events' },
      { to: '/services', label: 'Services', icon: 'services' },
    ],
  },
  {
    label: 'Configure',
    items: [
      { to: '/rules', label: 'Alert rules', icon: 'rules' },
      { to: '/audit', label: 'Audit history', icon: 'audit' },
      { to: '/settings', label: 'Settings', icon: 'settings' },
    ],
  },
];

function titleForPath(pathname: string): string {
  if (pathname === '/') return 'Overview';
  if (pathname.startsWith('/incidents/')) return 'Incident detail';
  if (pathname.startsWith('/incidents')) return 'Incidents';
  if (pathname.startsWith('/events')) return 'Event explorer';
  if (pathname.startsWith('/rules')) return 'Alert rules';
  if (pathname.startsWith('/services')) return 'Services';
  if (pathname.startsWith('/audit')) return 'Audit history';
  if (pathname.startsWith('/settings')) return 'Settings';
  return 'IncidentDeck';
}

export function AppShell() {
  const { user, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [mobileOpen, setMobileOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!user) return;
    const source = new EventSource('/api/realtime', { withCredentials: true });

    // Throttled reconciliation: SSE invalidations are coalesced per query
    // family so an ingestion burst cannot become a refetch storm. Local
    // mutations still invalidate immediately through their own handlers.
    const lastRun = new Map<string, number>();
    const pending = new Map<string, number>();
    const schedule = (family: string, intervalMs: number) => {
      const now = Date.now();
      const elapsed = now - (lastRun.get(family) ?? 0);
      if (elapsed >= intervalMs) {
        lastRun.set(family, now);
        void queryClient.invalidateQueries({ queryKey: [family] });
        return;
      }
      if (pending.has(family)) return;
      const timer = window.setTimeout(() => {
        pending.delete(family);
        lastRun.set(family, Date.now());
        void queryClient.invalidateQueries({ queryKey: [family] });
      }, intervalMs - elapsed);
      pending.set(family, timer);
    };

    // Instant delta application: patch cached query data from the SSE
    // payload itself (no round-trip), so counters/lists move within
    // milliseconds of the event landing. The throttled refetch above
    // remains the correctness backstop for anything the patch skips
    // (filtered lists, boundary buckets, count splits).
    const patchOverviewForEvent = (event: EventRecord) => {
      const occurred = new Date(event.occurredAt).getTime();
      if (!Number.isFinite(occurred) || occurred < Date.now() - 86_400_000) return;
      queryClient.setQueriesData<Overview>({ queryKey: ['overview'] }, (old) => {
        if (!old) return old;
        const hourKey = `${event.occurredAt.slice(0, 13)}:00:00Z`;
        const hourlyEvents = old.hourlyEvents.map((bucket) =>
          bucket.hour === hourKey ? { ...bucket, count: bucket.count + 1 } : bucket,
        );
        const topServices = [...old.topServices];
        const index = topServices.findIndex((entry) => entry.service === event.service);
        if (index >= 0) topServices[index] = { ...topServices[index]!, count: topServices[index]!.count + 1 };
        else topServices.push({ service: event.service, count: 1 });
        topServices.sort((a, b) => b.count - a.count || a.service.localeCompare(b.service));
        return {
          ...old,
          events24h: old.events24h + 1,
          eventsBySeverity24h: {
            ...old.eventsBySeverity24h,
            [event.severity]: old.eventsBySeverity24h[event.severity] + 1,
          },
          hourlyEvents: hourlyEvents.some((bucket) => bucket.hour === hourKey) ? hourlyEvents : old.hourlyEvents,
          topServices: topServices.slice(0, 5),
        };
      });
    };

    const patchOverviewForIncident = (type: string, incident: Incident) => {
      queryClient.setQueriesData<Overview>({ queryKey: ['overview'] }, (old) => {
        if (!old) return old;
        const activeBySeverity = { ...old.activeBySeverity };
        const countsByStatus = { ...old.countsByStatus };
        let activeIncidents = old.activeIncidents;
        if (type === 'created') {
          activeIncidents += 1;
          activeBySeverity[incident.severity] += 1;
          countsByStatus.open += 1;
        } else if (type === 'resolved') {
          activeIncidents = Math.max(0, activeIncidents - 1);
          activeBySeverity[incident.severity] = Math.max(0, activeBySeverity[incident.severity] - 1);
          if (incident.acknowledgedAt) countsByStatus.acknowledged = Math.max(0, countsByStatus.acknowledged - 1);
          else countsByStatus.open = Math.max(0, countsByStatus.open - 1);
        } else if (type === 'reopened') {
          activeIncidents += 1;
          activeBySeverity[incident.severity] += 1;
          countsByStatus.resolved = Math.max(0, countsByStatus.resolved - 1);
          countsByStatus.open += 1;
        }
        return {
          ...old,
          activeIncidents,
          activeBySeverity,
          countsByStatus,
          recentIncidents: [incident, ...old.recentIncidents.filter((entry) => entry.id !== incident.id)].slice(0, 6),
        };
      });
    };

    const patchEventsList = (event: EventRecord) => {
      for (const [key, data] of queryClient.getQueriesData<Page<EventRecord>>({ queryKey: ['events'] })) {
        if (!data || data.page !== 1) continue;
        const queryString = String(key[1] ?? '');
        if (/(service|severity|eventType|environment|from|to)=/.test(queryString) || /[?&]q=/.test(queryString)) continue;
        if (data.items.some((entry) => entry.id === event.id)) continue;
        queryClient.setQueryData(key, {
          ...data,
          items: [event, ...data.items].slice(0, data.pageSize),
          total: data.total + 1,
          totalPages: Math.max(1, Math.ceil((data.total + 1) / data.pageSize)),
        });
      }
    };

    const patchIncidentsList = (incident: Incident) => {
      for (const [key, data] of queryClient.getQueriesData<Page<Incident>>({ queryKey: ['incidents'] })) {
        if (!data || data.page !== 1) continue;
        const params = new URLSearchParams(String(key[1] ?? '').replace(/^\?/, ''));
        if (params.has('q') || params.has('assignedTo')) continue;
        const matches = (entry: Incident) =>
          (!params.get('status') || entry.status === params.get('status')) &&
          (!params.get('severity') || entry.severity === params.get('severity')) &&
          (!params.get('service') || entry.service === params.get('service'));
        const exists = data.items.some((entry) => entry.id === incident.id);
        if (exists && !matches(incident)) {
          const items = data.items.filter((entry) => entry.id !== incident.id);
          queryClient.setQueryData(key, {
            ...data,
            items,
            total: Math.max(0, data.total - 1),
            totalPages: Math.max(1, Math.ceil(Math.max(0, data.total - 1) / data.pageSize)),
          });
        } else if (matches(incident)) {
          const items = exists
            ? data.items.map((entry) => (entry.id === incident.id ? incident : entry))
            : [incident, ...data.items];
          items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
          const total = exists ? data.total : data.total + 1;
          queryClient.setQueryData(key, {
            ...data,
            items: items.slice(0, data.pageSize),
            total,
            totalPages: Math.max(1, Math.ceil(total / data.pageSize)),
          });
        }
      }
    };

    const parse = (raw: string): Record<string, unknown> | null => {
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return null;
      }
    };
    const onEventCreated = (message: MessageEvent) => {
      const payload = parse(message.data);
      const event = payload?.event as EventRecord | undefined;
      if (event?.id) {
        patchOverviewForEvent(event);
        patchEventsList(event);
      }
      schedule('events', 2000);
      schedule('overview', 2000);
    };
    const onIncidentEvent = (type: string) => (message: MessageEvent) => {
      const payload = parse(message.data);
      const incident = payload?.incident as Incident | undefined;
      if (incident?.id) {
        patchOverviewForIncident(type.replace('incident.', ''), incident);
        patchIncidentsList(incident);
      }
      schedule('incidents', 1000);
      schedule('incident', 1000);
      schedule('incident-activity', 1000);
      schedule('incident-events', 1000);
      schedule('overview', 2000);
      schedule('audit', 2000);
    };
    for (const type of ['incident.created', 'incident.resolved', 'incident.reopened', 'incident.updated']) {
      source.addEventListener(type, onIncidentEvent(type));
    }
    source.addEventListener('event.created', onEventCreated);
    return () => {
      for (const timer of pending.values()) window.clearTimeout(timer);
      source.close();
    };
  }, [user, queryClient]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable;
      if (event.key === '/' && !typing) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  const initials = user?.name
    ?.split(/\s+/)
    .map((part) => part[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <div
        className={`sidebar-scrim${mobileOpen ? ' visible' : ''}`}
        onClick={() => setMobileOpen(false)}
        aria-hidden="true"
      />
      <aside className={`sidebar${mobileOpen ? ' sidebar-open' : ''}`} aria-label="Primary navigation">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="brand-word">
            Incident<span>Deck</span>
          </span>
          <button
            type="button"
            className="icon-button sidebar-close"
            onClick={() => setMobileOpen(false)}
            aria-label="Close navigation"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="environment-chip">
          <span className="environment-dot" />
          LOCAL · SINGLE NODE
        </div>

        <nav className="nav">
          {NAV_SECTIONS.map((section) => (
            <div className="nav-section" key={section.label}>
              <div className="nav-label">{section.label}</div>
              {section.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  className={({ isActive }) => `nav-item${isActive ? ' nav-active' : ''}`}
                >
                  <Icon name={item.icon} size={17} />
                  <span>{item.label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        <div className="sidebar-foot">
          <div className="operator">
            <span className="avatar">{initials || 'ID'}</span>
            <div className="operator-copy">
              <strong>{user?.name ?? 'Unknown operator'}</strong>
              <span>{user?.role ?? 'viewer'} · {user?.email}</span>
            </div>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => void logout()}
            aria-label="Sign out"
            title="Sign out"
          >
            <Icon name="logout" size={16} />
          </button>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-button mobile-menu"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
            >
              <Icon name="menu" size={18} />
            </button>
            <div className="breadcrumb">
              <span>IncidentDeck</span>
              <span aria-hidden="true">/</span>
              <strong>{titleForPath(location.pathname)}</strong>
            </div>
          </div>
          <div className="topbar-right">
            <form
              className="global-search"
              onSubmit={(event) => {
                event.preventDefault();
                const query = search.trim();
                if (query) navigate(`/incidents?q=${encodeURIComponent(query)}`);
              }}
              role="search"
            >
              <Icon name="search" size={15} />
              <input
                ref={searchRef}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search incidents"
                aria-label="Search incidents"
              />
              <kbd>/</kbd>
            </form>
            <div className="live-chip" title="Data is served by the local backend">
              <span className="live-dot" />
              LIVE
            </div>
          </div>
        </header>
        <main id="main-content" className="main-content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

export function BrandMark({ large = false }: { large?: boolean }) {
  return (
    <span className={`brand-mark${large ? ' brand-mark-large' : ''}`} aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

export function LoginLink() {
  return <Link to="/login">Sign in</Link>;
}
