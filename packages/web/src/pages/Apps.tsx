import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { CopyButton } from '../copy';

interface AppRow {
  name: string;
  tokenHint: string;
  dailyUsd: number | null;
  monthlyUsd: number | null;
}

export function AppsPage() {
  const queryClient = useQueryClient();
  const apps = useQuery({
    queryKey: ['apps'],
    queryFn: () => api<{ apps: AppRow[] }>('/api/v1/apps'),
  });
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [message, setMessage] = useState('');

  async function addApp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get('name') ?? '');
    const body = await api<{ app: string; token: string }>('/api/v1/apps', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    setCreated({ name: body.app, token: body.token });
    form.reset();
    await queryClient.invalidateQueries({ queryKey: ['apps'] });
  }

  async function saveCaps(event: FormEvent<HTMLFormElement>, name: string) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const daily = String(data.get('daily') ?? '');
    const monthly = String(data.get('monthly') ?? '');
    const dailyUsd =
      data.get('dailyNone') === 'on' ? null : daily === '' ? undefined : Number(daily);
    const monthlyUsd =
      data.get('monthlyNone') === 'on' ? null : monthly === '' ? undefined : Number(monthly);
    await api(`/api/v1/apps/${encodeURIComponent(name)}/caps`, {
      method: 'PUT',
      body: JSON.stringify({
        ...(dailyUsd === undefined ? {} : { dailyUsd }),
        ...(monthlyUsd === undefined ? {} : { monthlyUsd }),
      }),
    });
    setMessage(`Updated caps for ${name}.`);
    await queryClient.invalidateQueries({ queryKey: ['apps'] });
  }

  const snippet = created
    ? `OPENAI_BASE_URL=http://127.0.0.1:8787/openai/v1\nOPENAI_API_KEY=${created.token}`
    : '';

  return (
    <section>
      <h1 className="mb-4 text-3xl">Apps and caps</h1>
      <p role="status" className="mb-4 min-h-6 text-sm">
        {message}
      </p>
      <ul className="mb-8 space-y-4">
        {(apps.data?.apps ?? []).map((app) => (
          <li key={app.name} className="border border-[#1c1915] bg-white p-4">
            <h2 className="text-xl">{app.name}</h2>
            <p className="mb-3 text-sm">
              Token hint {app.tokenHint}. Daily {app.dailyUsd ?? 'none'}. Monthly{' '}
              {app.monthlyUsd ?? 'none'}.
            </p>
            <form
              method="post"
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => void saveCaps(event, app.name)}
            >
              <div className="flex flex-col gap-1">
                <label htmlFor={`${app.name}-daily`}>Daily USD</label>
                <input
                  id={`${app.name}-daily`}
                  name="daily"
                  inputMode="decimal"
                  defaultValue={app.dailyUsd ?? ''}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={`${app.name}-monthly`}>Monthly USD</label>
                <input
                  id={`${app.name}-monthly`}
                  name="monthly"
                  inputMode="decimal"
                  defaultValue={app.monthlyUsd ?? ''}
                />
              </div>
              <label>
                <input type="checkbox" name="dailyNone" /> No daily cap
              </label>
              <label>
                <input type="checkbox" name="monthlyNone" /> No monthly cap
              </label>
              <button type="submit" className="bg-[#1c1915] px-4 text-[#f4f0e6]">
                Save caps
              </button>
            </form>
          </li>
        ))}
      </ul>
      <form
        method="post"
        action="/api/v1/apps"
        className="mb-6 max-w-md"
        onSubmit={(event) => void addApp(event)}
      >
        <h2 className="mb-2 text-xl">Add an app</h2>
        <div className="mb-3 flex flex-col gap-1">
          <label htmlFor="app-name">Name</label>
          <input
            id="app-name"
            name="name"
            required
            pattern="[a-z0-9][a-z0-9_-]{0,63}"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        <button type="submit" className="bg-[#1c1915] px-4 text-[#f4f0e6]">
          Create app
        </button>
      </form>
      {created ? (
        <section aria-labelledby="snippet-title" className="border border-[#1c1915] bg-white p-4">
          <h2 id="snippet-title" className="mb-2 text-xl">
            Env snippet for {created.name}
          </h2>
          <p className="mb-2 text-sm">Shown once. Spndr cannot show this token again.</p>
          <pre id="env-snippet" className="mb-3 overflow-auto bg-[#f4f0e6] p-3 text-sm">
            {snippet}
          </pre>
          <CopyButton targetId="env-snippet" label="Copy env snippet" />
        </section>
      ) : null}
    </section>
  );
}
