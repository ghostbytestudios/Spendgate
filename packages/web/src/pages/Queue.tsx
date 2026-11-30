import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';

interface Approval {
  id: string;
  app: string;
  provider: string;
  model: string;
  estimateUsd: number;
}

export function QueuePage() {
  const queryClient = useQueryClient();
  const pending = useQuery({
    queryKey: ['approvals', 'pending'],
    queryFn: () => api<{ approvals: Approval[] }>('/api/v1/approvals?status=pending'),
    refetchInterval: 2000,
  });

  async function decide(id: string, decision: 'allow' | 'deny') {
    await api(`/api/v1/approvals/${id}`, { method: 'POST', body: JSON.stringify({ decision }) });
    await queryClient.invalidateQueries({ queryKey: ['approvals', 'pending'] });
  }

  const rows = pending.data?.approvals ?? [];
  return (
    <section>
      <h1 className="mb-4 text-3xl">Queue</h1>
      {rows.length === 0 ? <p>Nothing is waiting.</p> : null}
      <ul className="space-y-3">
        {rows.map((row) => (
          <li key={row.id} className="border border-[#1c1915] bg-white p-4">
            <p>
              {row.app} · {row.provider} · {row.model}
            </p>
            <p className="mb-3 text-sm">Estimate ${row.estimateUsd.toFixed(4)}</p>
            <div className="flex gap-2">
              <button
                type="button"
                className="bg-[#1c1915] px-4 text-[#f4f0e6]"
                onClick={() => void decide(row.id, 'allow')}
              >
                Allow
              </button>
              <button
                type="button"
                className="border border-[#8f1d1d] px-4 text-[#8f1d1d]"
                onClick={() => void decide(row.id, 'deny')}
              >
                Deny
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
