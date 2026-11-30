import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import {
  capUtilization,
  formatUsd,
  logStatusLabel,
  startOfUtcDay,
  startOfUtcMonth,
  sumCostMicros,
  unknownModelNote,
  usagePath,
  utcDay,
} from '../console';
import { useDashboard, type ApprovalRow, type LogEntry } from '../dashboard';

interface UsageGroup {
  bucket: string;
  requests: number;
  costMicros: number;
}

interface KeyStatus {
  provider: string;
  required: boolean;
  set: boolean;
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
      api<{ entries: LogEntry[] }>(
        `/api/v1/log?tail=8${app ? `&app=${encodeURIComponent(app)}` : ''}`,
      ),
  });
  const keys = useQuery({
    queryKey: ['keys'],
    queryFn: () => api<{ keys: KeyStatus[] }>('/api/v1/keys'),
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
  const days = [...(byDay.data?.groups ?? [])].sort((left, right) =>
    left.bucket.localeCompare(right.bucket),
  );
  const monthDays = days.filter((group) => group.bucket.startsWith(monthSince.slice(0, 7)));
  const monthRequests = monthDays.reduce((sum, group) => sum + group.requests, 0);
  const todayRow = days.find((group) => group.bucket === utcDay());
  const visibleApps = app ? apps.filter((item) => item.name === app) : apps;
  const featured = pending[0];

  async function decide(id: string, decision: 'allow' | 'deny') {
    await api(`/api/v1/approvals/${id}`, { method: 'POST', body: JSON.stringify({ decision }) });
    await queryClient.invalidateQueries({ queryKey: ['approvals', 'pending'] });
  }

  return (
    <div className="overview workspace">
      <section className="kpis" aria-label="Status">
        <article className="card kpi">
          <div className="label">Spend recorded</div>
          <p className="kpi-value num">${monthUsd.toFixed(4)}</p>
          <div className="sub">{monthSubtitle(monthDays, monthRequests)}</div>
        </article>
        <article className="card kpi">
          <div className="label">Today</div>
          <p className="kpi-value num">${todayUsd.toFixed(4)}</p>
          <div className="sub">
            {todayRow?.requests ?? 0} requests · {(todayRow?.bucket ?? utcDay()).slice(5)}
          </div>
        </article>
        <article className="card kpi">
          <div className="label">Apps</div>
          <p className="kpi-value num">{visibleApps.length}</p>
          <div className="sub">
            {visibleApps.map((item) => item.name).join(' · ') || 'None yet'}
          </div>
        </article>
        <article className={`card kpi${pending.length > 0 ? ' warn' : ''}`}>
          <div className="label">Waiting for approval</div>
          <p className="kpi-value num">{pending.length}</p>
          <div className="sub">
            {featured ? `${featured.app} · ${featured.model}` : 'Nothing waiting'}
          </div>
        </article>
      </section>
      <section className="mid">
        <SpendChart groups={days} />
        <PendingCard row={featured} count={pending.length} onDecide={decide} />
      </section>
      <section className="bottom">
        <article className="card">
          <h2>Apps & caps</h2>
          <div className="scroll">
            <table className="apps-table">
              <thead>
                <tr>
                  <th>App</th>
                  <th>Period</th>
                  <th>Daily</th>
                  <th>Monthly</th>
                  <th>Token</th>
                </tr>
              </thead>
              <tbody>
                {visibleApps.map((item) => (
                  <AppCapRow
                    key={item.name}
                    name={item.name}
                    token={item.tokenHint}
                    periodUsd={monthlyByApp.get(item.name) ?? 0}
                    dailyUsd={dailyByApp.get(item.name) ?? 0}
                    dailyCap={item.dailyUsd}
                    monthlyUsd={monthlyByApp.get(item.name) ?? 0}
                    monthlyCap={item.monthlyUsd}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </article>
        <article className="card">
          <h2>
            Audit log
            <span>
              {(recent.data?.entries ?? []).length}{' '}
              {(recent.data?.entries ?? []).length === 1 ? 'entry' : 'entries'} · prompts not stored
            </span>
          </h2>
          <div className="scroll">
            <table className="log-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>App</th>
                  <th>Provider</th>
                  <th>Model</th>
                  <th>Tokens</th>
                  <th>Cost</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {(recent.data?.entries ?? []).map((row) => (
                  <tr key={row.id}>
                    <td>
                      <time dateTime={row.createdAt}>{compactTime(row.createdAt)}</time>
                    </td>
                    <td>{row.app}</td>
                    <td>{row.provider}</td>
                    <td>
                      {row.model}
                      {unknownModelNote(row.known) ? ' · unknown' : ''}
                    </td>
                    <td>
                      {row.inputTokens}/{row.outputTokens}
                    </td>
                    <td className="num">
                      {row.costSource === 'estimate' ? '~' : ''}${row.costUsd.toFixed(4)}
                    </td>
                    <td className={row.status === 'ok' ? 'status-ok' : undefined}>
                      {logStatusLabel(row.status, row.httpStatus)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="provider-row">
              Providers:
              {(keys.data?.keys ?? []).map((item) => (
                <span key={item.provider} className={keyPill(item)}>
                  {item.provider} {keyText(item)}
                </span>
              ))}
            </div>
          </div>
        </article>
      </section>
    </div>
  );
}

function AppCapRow({
  name,
  token,
  periodUsd,
  dailyUsd,
  dailyCap,
  monthlyUsd,
  monthlyCap,
}: {
  name: string;
  token: string;
  periodUsd: number;
  dailyUsd: number;
  dailyCap: number | null;
  monthlyUsd: number;
  monthlyCap: number | null;
}) {
  return (
    <tr>
      <td>{name}</td>
      <td className="num">${periodUsd.toFixed(4)}</td>
      <td>
        <CapTrack name={name} spent={dailyUsd} cap={dailyCap} period="daily" />
      </td>
      <td>
        <CapTrack name={name} spent={monthlyUsd} cap={monthlyCap} period="monthly" />
      </td>
      <td className="hint">{token}</td>
    </tr>
  );
}

function CapTrack({
  name,
  spent,
  cap,
  period,
}: {
  name: string;
  spent: number;
  cap: number | null;
  period: 'daily' | 'monthly';
}) {
  const ratio = capUtilization(spent, cap);
  const pct = ratio === null ? 0 : Math.min(100, Math.round(ratio * 100));
  if (cap === null) return <span className="hint">none</span>;
  return (
    <>
      <div
        className="track meter"
        role="meter"
        aria-label={`${name} ${period} cap`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <span style={{ width: `${pct}%` }} />
      </div>
      <div className="hint">cap ${trimMoney(cap)}</div>
    </>
  );
}

function PendingCard({
  row,
  count,
  onDecide,
}: {
  row: ApprovalRow | undefined;
  count: number;
  onDecide: (id: string, decision: 'allow' | 'deny') => void;
}) {
  return (
    <article className="card">
      <h2>
        Pending approval
        {count > 0 ? <span className="badge">{count}</span> : null}
      </h2>
      {row ? (
        <div className="approval">
          <div>
            <p className="est num">
              ${row.estimateUsd.toFixed(4)} <small>estimate</small>
            </p>
            <div className="meta">
              <b>{row.app}</b> · {row.provider} · {row.model}
              {row.known === false ? ' · unknown model' : ''}
            </div>
            {row.expiresAt ? (
              <div className="hint">Expires {compactTime(row.expiresAt)}</div>
            ) : null}
          </div>
          <div className="actions">
            <button type="button" className="btn allow" onClick={() => onDecide(row.id, 'allow')}>
              Allow
            </button>
            <button type="button" className="btn deny" onClick={() => onDecide(row.id, 'deny')}>
              Deny
            </button>
          </div>
        </div>
      ) : (
        <p className="hint" style={{ padding: '16px' }}>
          Nothing is waiting.
        </p>
      )}
    </article>
  );
}

function SpendChart({ groups }: { groups: UsageGroup[] }) {
  const max = Math.max(...groups.map((group) => group.costMicros), 1);
  const today = utcDay();
  return (
    <article className="card">
      <h2 id="chart-title">
        Spend by day <span>USD</span>
      </h2>
      {groups.length === 0 ? (
        <p className="hint" style={{ padding: '16px' }}>
          No daily spend yet.
        </p>
      ) : (
        <div className="chart-bars" role="img" aria-labelledby="chart-title">
          {groups.map((group) => {
            const height = Math.max(8, Math.round((group.costMicros / max) * 100));
            const peak = group.costMicros === max;
            const isToday = group.bucket === today;
            const tone = peak ? 'col peak' : isToday ? 'col today' : 'col';
            return (
              <div className="bar" key={group.bucket}>
                <div className="amt">{formatUsd(group.costMicros / 1_000_000)}</div>
                <div className={tone} style={{ height: `${height}%` }} />
                <div className="day">{group.bucket.slice(5)}</div>
              </div>
            );
          })}
        </div>
      )}
    </article>
  );
}

function monthSubtitle(days: UsageGroup[], requests: number): string {
  if (days.length === 0) return 'This UTC month';
  const first = utcLabel(days[0]!.bucket);
  const last = utcLabel(days[days.length - 1]!.bucket);
  const range = first === last ? first : `${first}–${last.replace(/^[A-Za-z]+ /, '')}`;
  return `${range} · ${requests} requests`;
}

function utcLabel(bucket: string): string {
  const [year, month, day] = bucket.split('-').map(Number);
  if (!year || !month || !day) return bucket;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

function compactTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

function trimMoney(amount: number): string {
  return amount
    .toFixed(2)
    .replace(/\.00$/, '')
    .replace(/(\.\d)0$/, '$1');
}

function keyPill(item: KeyStatus): string {
  if (!item.required) return 'pill na';
  return item.set ? 'pill ok' : 'pill off';
}

function keyText(item: KeyStatus): string {
  if (!item.required) return 'not required';
  return item.set ? 'stored' : 'not set';
}
