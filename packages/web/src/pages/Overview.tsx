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
  const byDay = useQuery({
    queryKey: ['usage', 'day'],
    queryFn: () => api<{ groups: UsageGroup[] }>('/api/v1/usage?by=day'),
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
      <SpendChart groups={byDay.data?.groups ?? []} />
      <p className="mt-6 text-sm" role="status">
        {usage.isLoading
          ? 'Loading spend…'
          : 'Figures come from the local log. Prompts are not stored.'}
      </p>
    </section>
  );
}

function SpendChart({ groups }: { groups: UsageGroup[] }) {
  const max = Math.max(...groups.map((group) => group.costMicros), 1);
  const width = 640;
  const height = 180;
  const barWidth = groups.length > 0 ? Math.min(48, (width - 32) / groups.length - 8) : 32;
  return (
    <figure className="mt-6 border border-[#1c1915] bg-white p-4">
      <figcaption id="chart-title" className="mb-2 text-sm">
        Spend by day
      </figcaption>
      {groups.length === 0 ? (
        <p>No daily spend yet.</p>
      ) : (
        <svg
          role="img"
          aria-labelledby="chart-title"
          viewBox={`0 0 ${width} ${height}`}
          className="w-full"
        >
          {groups.map((group, index) => {
            const bar = (group.costMicros / max) * 120;
            const x = 16 + index * ((width - 32) / groups.length);
            return (
              <g key={group.bucket}>
                <rect x={x} y={140 - bar} width={barWidth} height={bar} fill="#1c1915" />
                <text x={x} y={164} className="fill-[#1c1915] text-[10px]">
                  {group.bucket.slice(5)}
                </text>
              </g>
            );
          })}
        </svg>
      )}
    </figure>
  );
}
