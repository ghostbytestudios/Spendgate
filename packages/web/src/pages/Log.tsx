import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { formatLocalTime } from '../time';

interface Entry {
  id: string;
  createdAt: string;
  app: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  status: string;
  httpStatus: number;
}

export function LogPage() {
  const [query, setQuery] = useState('tail=50');
  const log = useQuery({
    queryKey: ['log', query],
    queryFn: () => api<{ entries: Entry[] }>(`/api/v1/log?${query}`),
  });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const params = new URLSearchParams();
    params.set('tail', '100');
    for (const key of ['app', 'provider', 'status']) {
      const value = String(data.get(key) ?? '').trim();
      if (value) params.set(key, value);
    }
    setQuery(params.toString());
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

  return (
    <section>
      <h1 className="mb-4 text-3xl">Audit log</h1>
      <search>
        <form
          method="get"
          action="/ui/log"
          className="mb-4 flex flex-wrap items-end gap-3"
          aria-labelledby="filter-title"
          onSubmit={onSubmit}
        >
          <h2 id="filter-title" className="sr-only">
            Filter the log
          </h2>
          <div className="flex flex-col gap-1">
            <label htmlFor="filter-app">App</label>
            <input id="filter-app" name="app" />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="filter-provider">Provider</label>
            <input id="filter-provider" name="provider" />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="filter-status">Status</label>
            <select id="filter-status" name="status" defaultValue="">
              <option value="">Any</option>
              <option value="ok">ok</option>
              <option value="error">error</option>
              <option value="rejected">rejected</option>
            </select>
          </div>
          <button type="submit" className="bg-[#1c1915] px-4 text-[#f4f0e6]">
            Apply filters
          </button>
          <button type="button" className="border border-[#1c1915] px-4" onClick={download}>
            Download CSV
          </button>
        </form>
      </search>
      <div className="overflow-auto border border-[#1c1915] bg-white">
        <table className="w-full text-left text-sm">
          <thead>
            <tr>
              <th className="p-2">Time</th>
              <th className="p-2">App</th>
              <th className="p-2">Provider</th>
              <th className="p-2">Model</th>
              <th className="p-2">Tokens</th>
              <th className="p-2">Cost</th>
              <th className="p-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {(log.data?.entries ?? []).map((row) => (
              <tr key={row.id} className="border-t border-[#d9d3c5]">
                <td className="p-2">
                  <time
                    dateTime={row.createdAt}
                    title={row.createdAt}
                    className="whitespace-nowrap"
                  >
                    {formatLocalTime(row.createdAt)}
                  </time>
                </td>
                <td className="p-2">{row.app}</td>
                <td className="p-2">{row.provider}</td>
                <td className="p-2">{row.model}</td>
                <td className="p-2">
                  {row.inputTokens}/{row.outputTokens}
                </td>
                <td className="p-2">${row.costUsd.toFixed(6)}</td>
                <td className="p-2">
                  {row.status} {row.httpStatus}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
