import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import {
  formatLogCost,
  logPath,
  logRowDeferred,
  logStatusLabel,
  unknownModelNote,
} from '../console';
import { useDashboard, type LogEntry } from '../dashboard';
import { formatLocalTime } from '../time';

export function LogPage() {
  const { app: scopedApp } = useDashboard();
  const [extra, setExtra] = useState('');
  const query = `${logPath(scopedApp, '100')}${extra}`;
  const log = useQuery({
    queryKey: ['log', query],
    queryFn: () => api<{ entries: LogEntry[] }>(query),
  });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const params = new URLSearchParams();
    for (const key of ['provider', 'status']) {
      const value = String(data.get(key) ?? '').trim();
      if (value) params.set(key, value);
    }
    const suffix = params.toString();
    setExtra(suffix ? `&${suffix}` : '');
  }

  function download() {
    const rows = log.data?.entries ?? [];
    const header = [
      'time',
      'app',
      'provider',
      'model',
      'input_tokens',
      'output_tokens',
      'cost_usd',
      'status',
      'http_status',
    ];
    const lines = [
      header.join(','),
      ...rows.map((row) =>
        [
          row.createdAt,
          row.app,
          row.provider,
          row.model,
          row.inputTokens,
          row.outputTokens,
          row.costUsd,
          row.status,
          row.httpStatus,
        ]
          .map((cell) => `"${String(cell).replaceAll('"', '""')}"`)
          .join(','),
      ),
    ];
    const blob = new Blob([`${lines.join('\n')}\n`], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'spndr-log.csv';
    link.click();
    URL.revokeObjectURL(url);
  }

  const rows = log.data?.entries ?? [];
  return (
    <section className="page-pad">
      <search>
        <form className="filters" aria-labelledby="filter-title" onSubmit={onSubmit}>
          <h2 id="filter-title" className="sr-only">
            Filter the log
          </h2>
          <div className="field">
            <label htmlFor="filter-provider">Provider</label>
            <input id="filter-provider" name="provider" />
          </div>
          <div className="field">
            <label htmlFor="filter-status">Status</label>
            <select id="filter-status" name="status" defaultValue="">
              <option value="">Any</option>
              <option value="ok">ok</option>
              <option value="error">error</option>
              <option value="rejected">rejected</option>
            </select>
          </div>
          <button type="submit" className="btn">
            Apply filters
          </button>
          <button type="button" className="btn-ghost" onClick={download}>
            Download CSV
          </button>
        </form>
      </search>
      <div className="log-wrap">
        <table className="log-table">
          <caption>
            {rows.length} rows. Times are shown in your time zone. The ISO value is on each time.
          </caption>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">App</th>
              <th scope="col" className="col-secondary">
                Provider
              </th>
              <th scope="col" className="col-secondary">
                Model
              </th>
              <th scope="col" className="col-secondary">
                Tokens
              </th>
              <th scope="col">Cost</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={row.id} className={logRowDeferred(index) ? 'log-row-deferred' : undefined}>
                <td>
                  <time dateTime={row.createdAt} title={row.createdAt}>
                    {formatLocalTime(row.createdAt)}
                  </time>
                </td>
                <td>{row.app}</td>
                <td className="col-secondary">{row.provider}</td>
                <td className="col-secondary">
                  {row.model}
                  {unknownModelNote(row.known) ? (
                    <span className="hint"> · unknown price</span>
                  ) : null}
                </td>
                <td className="col-secondary">
                  {row.inputTokens}/{row.outputTokens}
                </td>
                <td>{formatLogCost(row.costUsd, row.costSource)}</td>
                <td>{logStatusLabel(row.status, row.httpStatus)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
