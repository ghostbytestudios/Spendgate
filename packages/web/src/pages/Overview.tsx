import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import {
  capUtilization,
  formatUsd,
  startOfUtcDay,
  startOfUtcMonth,
  sumCostMicros,
  usagePath,
} from '../console';
import { useDashboard, type ApprovalRow } from '../dashboard';

interface UsageGroup {
  bucket: string;
  requests: number;
  costMicros: number;
}

export function OverviewPage() {
  const { app, apps, pending } = useDashboard();
  const queryClient = useQueryClient();
  const daySince = startOfUtcDay();
  const monthSince = startOfUtcMonth();
  const daily = useQuery({
    queryKey: ['usage', 'app', 'day', app, daySince],
    queryFn: () => api<{ groups: UsageGroup[] }>(usagePath('app', app, { since: daySince })),
  });
  const monthly = useQuery({
    queryKey: ['usage', 'app', 'month', app, monthSince],
    queryFn: () => api<{ groups: UsageGroup[] }>(usagePath('app', app, { since: monthSince })),
  });
  const byDay = useQuery({
    queryKey: ['usage', 'day', app],
    queryFn: () => api<{ groups: UsageGroup[] }>(usagePath('day', app)),
  });
  const recent = useQuery({
    queryKey: ['log', 'overview', app],
    queryFn: () =>
      api<{
        entries: {
          id: string;
          createdAt: string;
          app: string;
          model: string;
          costUsd: number;
          status: string;
        }[];
      }>(`/api/v1/log?tail=6${app ? `&app=${encodeURIComponent(app)}` : ''}`),
  });
  const dailyGroups = daily.data?.groups ?? [];
  const monthlyGroups = monthly.data?.groups ?? [];
  const todayUsd = sumCostMicros(dailyGroups) / 1_000_000;
  const monthUsd = sumCostMicros(monthlyGroups) / 1_000_000;
  const dailyByApp = new Map(
    dailyGroups.map((group) => [group.bucket, group.costMicros / 1_000_000]),
  );
  const monthlyByApp = new Map(
    monthlyGroups.map((group) => [group.bucket, group.costMicros / 1_000_000]),
  );

  async function decide(id: string, decision: 'allow' | 'deny') {
    await api(`/api/v1/approvals/${id}`, { method: 'POST', body: JSON.stringify({ decision }) });
    await queryClient.invalidateQueries({ queryKey: ['approvals', 'pending'] });
  }

  return (
    <div className="overview">
      <div className="kpis">
        <article className="card">
          <h2 className="eyebrow">This month (UTC)</h2>
          <p className="kpi">${monthUsd.toFixed(4)}</p>
        </article>
        <article className="card">
          <h2 className="eyebrow">Today (UTC)</h2>
          <p className="kpi">${todayUsd.toFixed(4)}</p>
        </article>
        <article className="card">
          <h2 className="eyebrow">Apps</h2>
          <p className="kpi">{app ? 1 : apps.length}</p>
        </article>
        <article className="card">
          <h2 className="eyebrow">Pending</h2>
          <p className="kpi">{pending.length}</p>
        </article>
      </div>
      <SpendChart groups={byDay.data?.groups ?? []} />
      <PendingStrip rows={pending} onDecide={(id, decision) => void decide(id, decision)} />
      <section className="card" aria-labelledby="caps-title">
        <h2 id="caps-title" className="eyebrow">
          Caps
        </h2>
        <ul className="stack">
          {(app ? apps.filter((item) => item.name === app) : apps).map((item) => (
            <li key={item.name} className="stack">
              <CapLine
                name={item.name}
                spentUsd={dailyByApp.get(item.name) ?? 0}
                capUsd={item.dailyUsd}
                period="today (UTC)"
                capName="daily"
              />
              <CapLine
                name={item.name}
                spentUsd={monthlyByApp.get(item.name) ?? 0}
                capUsd={item.monthlyUsd}
                period="this month (UTC)"
                capName="monthly"
              />
            </li>
          ))}
        </ul>
      </section>
      <section className="card" aria-labelledby="recent-title">
        <h2 id="recent-title" className="eyebrow">
          Recent audit
        </h2>
        <ul className="stack">
          {(recent.data?.entries ?? []).map((row) => (
            <li key={row.id}>
              {row.app} · {row.model} · ${row.costUsd.toFixed(4)} · {row.status}
            </li>
          ))}
        </ul>
        <p className="hint">Figures come from the local log. Prompts are not stored.</p>
      </section>
    </div>
  );
}

function CapLine({
  name,
  spentUsd,
  capUsd,
  period,
  capName,
}: {
  name: string;
  spentUsd: number;
  capUsd: number | null;
  period: string;
  capName: 'daily' | 'monthly';
}) {
  const ratio = capUtilization(spentUsd, capUsd);
  const pct = ratio === null ? 0 : Math.min(100, Math.round(ratio * 100));
  return (
    <div>
      <div>
        {name}{' '}
        <span className="hint">
          {formatUsd(spentUsd)} {period}
          {capUsd === null ? ` · no ${capName} cap` : ` / ${formatUsd(capUsd)} ${capName}`}
        </span>
      </div>
      {ratio === null ? null : (
        <div
          className="meter"
          role="meter"
          aria-label={`${name} ${capName} cap, ${period}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <span style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

function PendingStrip({
  rows,
  onDecide,
}: {
  rows: ApprovalRow[];
  onDecide: (id: string, decision: 'allow' | 'deny') => void;
}) {
  return (
    <section className="card" aria-labelledby="pending-title">
      <h2 id="pending-title" className="eyebrow">
        Pending
      </h2>
      {rows.length === 0 ? <p className="hint">Nothing is waiting.</p> : null}
      <ul className="stack">
        {rows.slice(0, 3).map((row) => (
          <li key={row.id} className="queue-card">
            <p>
              {row.app} · {row.provider} · {row.model}
            </p>
            <p className="hint">
              Estimate ${row.estimateUsd.toFixed(4)}
              {row.known === false ? ' · Unknown model' : ''}
            </p>
            <div className="decisions">
              <button type="button" className="btn" onClick={() => onDecide(row.id, 'allow')}>
                Allow
              </button>
              <button type="button" className="btn-danger" onClick={() => onDecide(row.id, 'deny')}>
                Deny
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function SpendChart({ groups }: { groups: UsageGroup[] }) {
  const max = Math.max(...groups.map((group) => group.costMicros), 1);
  const width = 640;
  const height = 180;
  const barWidth = groups.length > 0 ? Math.min(48, (width - 32) / groups.length - 8) : 32;
  return (
    <figure className="card chart">
      <figcaption id="chart-title">Spend by day (UTC)</figcaption>
      {groups.length === 0 ? (
        <p>No daily spend yet.</p>
      ) : (
        <svg role="img" aria-labelledby="chart-title" viewBox={`0 0 ${width} ${height}`}>
          {groups.map((group, index) => {
            const bar = (group.costMicros / max) * 120;
            const x = 16 + index * ((width - 32) / groups.length);
            return (
              <g key={group.bucket}>
                <rect x={x} y={140 - bar} width={barWidth} height={bar} fill="currentColor" />
                <text x={x} y={164} fill="currentColor" fontSize="12">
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
