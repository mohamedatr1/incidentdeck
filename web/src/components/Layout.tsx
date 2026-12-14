import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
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
    // Throttle invalidations per query family: during an ingestion burst the
    // stream fires per event, and refetching aggregates on every event makes
    // the UI lag and the manual Refresh button look dead. Trailing-edge
    // limits keep data fresh (<=5s) without a refetch storm; local mutations
    // still invalidate immediately through their own handlers.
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
    const onIncident = () => {
      schedule('incidents', 2000);
      schedule('incident', 2000);
      schedule('overview', 5000);
      schedule('audit', 5000);
    };
    const onEvent = () => {
      schedule('events', 5000);
      schedule('overview', 5000);
    };
    for (const type of ['incident.created', 'incident.resolved', 'incident.reopened']) {
      source.addEventListener(type, onIncident);
    }
    source.addEventListener('event.created', onEvent);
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
