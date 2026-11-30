import { useQuery } from '@tanstack/react-query';
import { NavLink, Route, Routes } from 'react-router';
import { api, ApiError, setCsrf } from './api';
import { AppsPage } from './pages/Apps';
import { LogPage } from './pages/Log';
import { OverviewPage } from './pages/Overview';
import { ProvidersPage } from './pages/Providers';
import { QueuePage } from './pages/Queue';
import { SettingsPage } from './pages/Settings';
import { SetupPage } from './pages/Setup';
import { useApprovalNotifications } from './notifications';

interface SessionResponse {
  csrfToken: string;
}

export function App() {
  const session = useQuery({
    queryKey: ['session'],
    queryFn: async () => {
      const body = await api<SessionResponse>('/api/v1/session');
      setCsrf(body.csrfToken);
      return body;
    },
  });

  if (session.isLoading) return <p className="p-8">Checking this browser…</p>;
  if (session.error instanceof ApiError && session.error.status === 401) return <SetupPage />;
  if (session.error) return <p className="p-8">{session.error.message}</p>;

  return <Shell />;
}

function Shell() {
  useApprovalNotifications();
  const links = [
    ['/', 'Overview'],
    ['/providers', 'Providers'],
    ['/queue', 'Queue'],
    ['/apps', 'Apps & Caps'],
    ['/log', 'Audit log'],
    ['/settings', 'Settings'],
  ] as const;
  return (
    <div className="min-h-screen">
      <header className="border-b border-[#1c1915] bg-[#1c1915] text-[#f4f0e6]">
        <div className="mx-auto flex max-w-5xl flex-wrap items-baseline justify-between gap-4 px-4 py-4">
          <p className="text-2xl tracking-tight">Spndr</p>
          <p className="text-sm">Local only. Keys stay on this computer.</p>
        </div>
        <nav aria-label="Dashboard" className="mx-auto flex max-w-5xl flex-wrap gap-2 px-4 pb-4">
          {links.map(([to, label]) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                `px-3 py-2 text-sm no-underline ${isActive ? 'bg-[#f4f0e6] text-[#1c1915]' : 'text-[#f4f0e6]'}`
              }
            >
              {label}
            </NavLink>
          ))}
        </nav>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">
        <Routes>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/providers" element={<ProvidersPage />} />
          <Route path="/queue" element={<QueuePage />} />
          <Route path="/apps" element={<AppsPage />} />
          <Route path="/log" element={<LogPage />} />
          <Route path="/settings" element={<SettingsPage />} />
        </Routes>
      </main>
    </div>
  );
}
