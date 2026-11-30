import { useQuery } from '@tanstack/react-query';
import { api, ApiError, setCsrf } from './api';
import { DashboardProvider } from './dashboard';
import { SetupPage } from './pages/Setup';
import { Shell } from './shell';

interface SessionResponse {
  csrfToken: string;
}

export function App() {
  const session = useQuery({
    queryKey: ['session'],
    queryFn: async () => {
      const body = await api<SessionResponse>('/api/v1/session');
      if (body.csrfToken) setCsrf(body.csrfToken);
      return body;
    },
  });

  if (session.isLoading) return <p className="main">Checking this browser…</p>;
  if (session.error instanceof ApiError && session.error.status === 401) return <SetupPage />;
  if (session.error) return <p className="main">{session.error.message}</p>;

  return (
    <DashboardProvider>
      <Shell />
    </DashboardProvider>
  );
}
