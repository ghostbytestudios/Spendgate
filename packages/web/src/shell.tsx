import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router';
import {
  formatUsd,
  liveLabel,
  matchingToday,
  onUtcDay,
  pageTitle,
  supportsInvoker,
  supportsPopover,
  visibleNav,
  type TodayItem,
} from './console';
import { useDashboard } from './dashboard';
import { AppsPage } from './pages/Apps';
import { LogPage } from './pages/Log';
import { OverviewPage } from './pages/Overview';
import { ProvidersPage } from './pages/Providers';
import { QueuePage } from './pages/Queue';
import { SettingsDialog } from './pages/Settings';

export function Shell() {
  const { app, setApp, apps, live, pending, recent, port, notice, dismissNotice } = useDashboard();
  const location = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const machineRef = useRef<HTMLButtonElement>(null);
  const background = useRef('/');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const filterId = useId();
  const drawerOpen = narrow && navOpen;
  const groups = visibleNav(query);
  const path = location.pathname === '/settings' ? background.current : location.pathname;
  const title = location.pathname === '/settings' ? 'Settings' : pageTitle(path);
  const today = matchingToday(
    todayItems(
      recent.filter((row) => onUtcDay(row.createdAt)),
      pending,
    ),
    query,
    app,
  );
  const pendingCount = pending.length;
  const navHidden = (!narrow && collapsed) || (narrow && !navOpen);

  useEffect(() => {
    if (location.pathname !== '/settings') background.current = location.pathname;
  }, [location.pathname]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || location.pathname !== '/settings' || dialog.open) return;
    if (!opener.current && document.activeElement instanceof HTMLElement) {
      opener.current = document.activeElement;
    }
    dialog.showModal();
    queueMicrotask(() => dialog.querySelector<HTMLInputElement>('#settings-search')?.focus());
  }, [location.pathname]);

  useEffect(() => {
    const width = window.matchMedia('(max-width: 860px)');
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      setNarrow(width.matches);
      setReduceMotion(motion.matches);
    };
    sync();
    width.addEventListener('change', sync);
    motion.addEventListener('change', sync);
    return () => {
      width.removeEventListener('change', sync);
      motion.removeEventListener('change', sync);
    };
  }, []);

  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar || !supportsPopover()) return;
    if (!drawerOpen) {
      if (sidebar.matches(':popover-open')) sidebar.hidePopover();
      sidebar.removeAttribute('popover');
      return;
    }
    sidebar.popover = 'manual';
    if (!sidebar.matches(':popover-open')) sidebar.showPopover();
  }, [drawerOpen]);

  useEffect(() => {
    if (!drawerOpen) return;
    searchRef.current?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      setNavOpen(false);
      queueMicrotask(() => menuRef.current?.focus());
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  function toggleNav() {
    if (narrow) setNavOpen((open) => !open);
    else setCollapsed((value) => !value);
  }

  function go(to: string) {
    if (narrow) setNavOpen(false);
    navigate(to, { viewTransition: !reduceMotion });
  }

  function openSettings(event: MouseEvent<HTMLButtonElement>) {
    opener.current = event.currentTarget;
    if (!supportsInvoker()) dialogRef.current?.showModal();
    navigate('/settings');
    queueMicrotask(() =>
      dialogRef.current?.querySelector<HTMLInputElement>('#settings-search')?.focus(),
    );
  }

  function onSettingsClose() {
    const returnTo = opener.current ?? machineRef.current;
    opener.current = null;
    if (location.pathname === '/settings') navigate(background.current || '/', { replace: true });
    queueMicrotask(() => {
      if (document.activeElement === document.body && returnTo?.isConnected) returnTo.focus();
    });
  }

  return (
    <div
      className="shell"
      data-collapsed={collapsed ? 'true' : 'false'}
      data-nav={navOpen ? 'open' : 'closed'}
    >
      <a className="skip" href="#main">
        Skip to content
      </a>
      {drawerOpen ? (
        <button
          type="button"
          className="backdrop"
          aria-label="Close sidebar"
          onClick={() => setNavOpen(false)}
        />
      ) : null}
      <aside
        id="sidebar"
        ref={sidebarRef}
        className="sidebar"
        aria-label="Sidebar"
        aria-hidden={navHidden ? true : undefined}
        inert={navHidden ? true : undefined}
        role={drawerOpen ? 'dialog' : undefined}
        aria-modal={drawerOpen ? true : undefined}
      >
        <div className="side-top">
          <button
            type="button"
            className="icon-btn"
            aria-label={narrow ? 'Close sidebar' : 'Collapse sidebar'}
            onClick={toggleNav}
          >
            <SidebarIcon />
          </button>
          <div className="brand">Spndr</div>
        </div>
        <div className="sidebar-scroll">
          <search>
            <form
              className="search"
              role="search"
              onSubmit={(event: FormEvent) => event.preventDefault()}
            >
              <SearchIcon />
              <label className="sr-only" htmlFor="nav-search">
                Search the sidebar
              </label>
              <input
                ref={searchRef}
                id="nav-search"
                className="nav-search"
                placeholder="Search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </form>
          </search>
          <NavGroup
            title="Monitor"
            items={groups.monitor}
            pendingCount={pendingCount}
            viewTransition={!reduceMotion}
            onNavigate={() => {
              if (narrow) setNavOpen(false);
            }}
          />
          <NavGroup
            title="Configure"
            items={groups.configure}
            viewTransition={!reduceMotion}
            onNavigate={() => {
              if (narrow) setNavOpen(false);
            }}
          />
          <section className="today" aria-labelledby="today-title">
            <h2 id="today-title">Today</h2>
            {today.length === 0 ? <p className="hint">Nothing recent for this filter.</p> : null}
            {today.map((item) => (
              <button
                key={item.id}
                type="button"
                className="today-item hist"
                onClick={() => go(item.kind === 'approval' ? '/queue' : '/log')}
              >
                <span>{item.title}</span>
                {item.amount ? (
                  <span className={item.kind === 'approval' ? 'amt warn' : 'amt'}>
                    {item.amount}
                  </span>
                ) : null}
              </button>
            ))}
          </section>
        </div>
        <button
          ref={(node) => {
            machineRef.current = node;
            node?.setAttribute('command', 'show-modal');
            node?.setAttribute('commandfor', 'settings-dialog');
          }}
          type="button"
          className="machine user"
          onClick={openSettings}
        >
          <span className="avatar" aria-hidden="true">
            S
          </span>
          <span>
            <strong>This computer</strong>
            <span>localhost:{port}</span>
          </span>
        </button>
      </aside>
      <div className="main-col">
        <header className="topbar" inert={drawerOpen ? true : undefined}>
          <button
            ref={menuRef}
            type="button"
            className="icon-btn menu-btn"
            aria-expanded={narrow ? drawerOpen : !collapsed}
            aria-controls="sidebar"
            aria-label={narrow ? (navOpen ? 'Close sidebar' : 'Open sidebar') : 'Show sidebar'}
            onClick={toggleNav}
          >
            <SidebarIcon />
          </button>
          <h1 className="top-title">{title}</h1>
          <p className="status-pill" data-state={live}>
            {live === 'live' ? 'Live · SSE connected' : live === 'demo' ? 'Demo' : liveLabel(live)}
          </p>
          <div className="top-spacer" />
          <label className="sr-only" htmlFor={filterId}>
            All apps
          </label>
          <select
            id={filterId}
            className="app-filter"
            value={app}
            onChange={(event) => setApp(event.target.value)}
          >
            <option value="">All apps</option>
            {apps.map((item) => (
              <option key={item.name} value={item.name}>
                {item.name}
              </option>
            ))}
          </select>
          <button
            id="alerts-button"
            type="button"
            className="icon-btn bell"
            popoverTarget="alert-popover"
            aria-haspopup="dialog"
            aria-label={
              pendingCount > 0 ? `${pendingCount} pending approvals` : 'No pending approvals'
            }
            onClick={() => {
              if (!supportsPopover()) go('/queue');
            }}
          >
            <BellIcon />
            <span className="pip" data-pending-count={pendingCount} hidden={pendingCount === 0} />
          </button>
          <div id="alert-popover" popover="auto" className="popover">
            <p>{pendingCount === 0 ? 'Nothing is waiting.' : `${pendingCount} waiting.`}</p>
            <ul>
              {pending.slice(0, 4).map((row) => (
                <li key={row.id}>
                  {row.app} · {formatUsd(row.estimateUsd)}
                </li>
              ))}
            </ul>
            <button type="button" className="btn" onClick={() => go('/queue')}>
              Open queue
            </button>
          </div>
        </header>
        <main id="main" className="main" inert={drawerOpen ? true : undefined}>
          <Page path={path} />
        </main>
      </div>
      <SettingsDialog dialogRef={dialogRef} onClose={onSettingsClose} />
      <QueueNotice message={notice} onDismiss={dismissNotice} onOpen={() => go('/queue')} />
    </div>
  );
}

function QueueNotice({
  message,
  onDismiss,
  onOpen,
}: {
  message: string;
  onDismiss: () => void;
  onOpen: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const popover = supportsPopover();

  useEffect(() => {
    const node = ref.current;
    function reveal() {
      const dialogOpen = document.querySelector('dialog[open]');
      const show = Boolean(message) && !dialogOpen;
      setVisible(show);
      if (!node || !popover) return;
      if (show && !node.matches(':popover-open')) node.showPopover();
      if (!show && node.matches(':popover-open')) node.hidePopover();
    }
    reveal();
    document.addEventListener('close', reveal, true);
    return () => document.removeEventListener('close', reveal, true);
  }, [message, popover]);

  function close(returnFocus: boolean) {
    const returnTo = document.getElementById('alerts-button');
    onDismiss();
    if (returnFocus && returnTo instanceof HTMLElement) returnTo.focus();
  }

  return (
    <div
      id="queue-toast"
      ref={ref}
      className="toast"
      role="region"
      aria-label="Notifications"
      data-queue-toast="true"
      popover={popover ? 'manual' : undefined}
      hidden={popover ? undefined : !visible}
      onToggle={(event) => {
        if (event.newState !== 'closed') return;
        if (document.querySelector('dialog[open]')) return;
        onDismiss();
      }}
    >
      <p>{message}</p>
      <div className="toast-actions">
        <button type="button" className="btn" onClick={onOpen}>
          Open queue
        </button>
        <button
          type="button"
          className="btn-ghost"
          popoverTarget="queue-toast"
          popoverTargetAction="hide"
          onClick={(event) => {
            const returnFocus = document.activeElement === event.currentTarget;
            if (!popover) close(returnFocus);
            else if (returnFocus) {
              const returnTo = document.getElementById('alerts-button');
              queueMicrotask(() => {
                if (returnTo instanceof HTMLElement) returnTo.focus();
              });
            }
          }}
        >
          Close
        </button>
      </div>
    </div>
  );
}

function Page({ path }: { path: string }) {
  if (path === '/queue') return <QueuePage />;
  if (path === '/log') return <LogPage />;
  if (path === '/providers') return <ProvidersPage />;
  if (path === '/apps') return <AppsPage />;
  return <OverviewPage />;
}

function NavGroup({
  title,
  items,
  onNavigate,
  pendingCount = 0,
  viewTransition = false,
}: {
  title: string;
  items: { to: string; label: string }[];
  onNavigate: () => void;
  pendingCount?: number;
  viewTransition?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <details className="nav-group sect" open>
      <summary>
        <Chevron />
        {title}
      </summary>
      <nav aria-label={title}>
        {items.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.to === '/'}
            className="nav-link"
            viewTransition={viewTransition}
            onClick={onNavigate}
          >
            <NavIcon to={item.to} />
            {item.label}
            {item.to === '/queue' ? (
              <span className="badge" data-pending-count={pendingCount}>
                {pendingCount}
              </span>
            ) : null}
          </NavLink>
        ))}
      </nav>
    </details>
  );
}

function SidebarIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3-3" />
    </svg>
  );
}

function BellIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8" />
      <path d="M10 19a2 2 0 0 0 4 0" />
    </svg>
  );
}

function Chevron() {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function NavIcon({ to }: { to: string }) {
  const common = {
    width: 15,
    height: 15,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    'aria-hidden': true,
  } as const;
  if (to === '/') {
    return (
      <svg {...common}>
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
      </svg>
    );
  }
  if (to === '/queue') {
    return (
      <svg {...common}>
        <path d="M4 6h16M4 12h10M4 18h16" />
      </svg>
    );
  }
  if (to === '/log') {
    return (
      <svg {...common}>
        <path d="M4 6h16M4 12h16M4 18h10" />
      </svg>
    );
  }
  if (to === '/providers') {
    return (
      <svg {...common}>
        <path d="M8 7h13M8 12h13M8 17h13M3 7h.01M3 12h.01M3 17h.01" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function todayItems(
  recent: {
    id: string;
    app: string;
    provider: string;
    model: string;
    costUsd: number;
    known?: boolean;
  }[],
  pending: { id: string; app: string; model: string; estimateUsd: number; known?: boolean }[],
): TodayItem[] {
  return [
    ...pending.map((row) => ({
      id: `approval-${row.id}`,
      kind: 'approval' as const,
      title: `Pending · ${row.app}`,
      detail: row.model,
      amount: formatUsd(row.estimateUsd),
      app: row.app,
    })),
    ...recent.map((row) => ({
      id: `log-${row.id}`,
      kind: 'request' as const,
      title: `${row.app} · ${row.model}`,
      detail: row.provider,
      amount: `$${row.costUsd.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}`,
      app: row.app,
    })),
  ];
}
