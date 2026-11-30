import { useQuery } from '@tanstack/react-query';
import { api } from '../api';

interface UsageGroup {
  bucket: string;
  requests: number;
  costMicros: number;
}

export function OverviewPage() {
  const usage = useQuery({
    queryKey: ['usage', 'app'],
    queryFn: () => api<{ groups: UsageGroup[] }>('/api/v1/usage?by=app'),
  });
  const pending = useQuery({
    queryKey: ['approvals', 'pending'],
    queryFn: () => api<{ approvals: unknown[] }>('/api/v1/approvals?status=pending'),
  });
  const groups = usage.data?.groups ?? [];
  const spent = groups.reduce((sum, group) => sum + group.costMicros, 0);
  return (
    <section>
      <h1 className="mb-4 text-3xl">Overview</h1>
      <div className="grid gap-4 sm:grid-cols-3">
        <article className="border border-[#1c1915] bg-white p-4">
          <h2 className="text-sm">Spend recorded</h2>
          <p className="text-2xl">${(spent / 1_000_000).toFixed(4)}</p>
        </article>
        <article className="border border-[#1c1915] bg-white p-4">
          <h2 className="text-sm">Apps</h2>
          <p className="text-2xl">{groups.length}</p>
        </article>
        <article className="border border-[#1c1915] bg-white p-4">
          <h2 className="text-sm">Waiting for approval</h2>
          <p className="text-2xl">{pending.data?.approvals.length ?? 0}</p>
        </article>
      </div>
      <p className="mt-6 text-sm" role="status">
        {usage.isLoading
          ? 'Loading spend…'
          : 'Figures come from the local log. Prompts are not stored.'}
      </p>
    </section>
  );
}
