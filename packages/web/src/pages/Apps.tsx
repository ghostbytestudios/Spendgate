import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { capUpdateBody } from '../console';
import { CopyButton } from '../copy';
import { useDashboard } from '../dashboard';

interface AppRow {
  name: string;
  tokenHint: string;
  dailyUsd: number | null;
  monthlyUsd: number | null;
}

export function AppsPage() {
  const { app: scopedApp } = useDashboard();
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

  const snippet = created
    ? `OPENAI_BASE_URL=http://127.0.0.1:8787/openai/v1\nOPENAI_API_KEY=${created.token}`
    : '';

  return (
    <section className="page-pad stack">
      <p role="status" className="hint">
        {message}
      </p>
      <ul className="stack">
        {(apps.data?.apps ?? [])
          .filter((item) => !scopedApp || item.name === scopedApp)
          .map((app) => (
            <CapForm key={app.name} app={app} onSaved={setMessage} />
          ))}
      </ul>
      <form
        method="post"
        action="/api/v1/apps"
        className="card stack"
        onSubmit={(event) => void addApp(event)}
      >
        <h2>Add an app</h2>
        <div className="field">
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
        <button type="submit" className="btn">
          Create app
        </button>
      </form>
      {created ? (
        <section aria-labelledby="snippet-title" className="card">
          <h2 id="snippet-title">Env snippet for {created.name}</h2>
          <p className="hint">Shown once. Spndr cannot show this token again.</p>
          <pre id="env-snippet" className="card">
            {snippet}
          </pre>
          <CopyButton targetId="env-snippet" label="Copy env snippet" />
        </section>
      ) : null}
    </section>
  );
}

function CapForm({ app, onSaved }: { app: AppRow; onSaved: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [dailyNoCap, setDailyNoCap] = useState(app.dailyUsd === null);
  const [monthlyNoCap, setMonthlyNoCap] = useState(app.monthlyUsd === null);
  const capsDirty =
    dailyNoCap !== (app.dailyUsd === null) || monthlyNoCap !== (app.monthlyUsd === null);

  useEffect(() => {
    setDailyNoCap(app.dailyUsd === null);
    setMonthlyNoCap(app.monthlyUsd === null);
  }, [app.dailyUsd, app.monthlyUsd]);

  async function saveCaps(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const data = new FormData(form);
    const body = capUpdateBody({
      daily: String(data.get('daily') ?? ''),
      monthly: String(data.get('monthly') ?? ''),
      dailyNoCap,
      monthlyNoCap,
    });
    if (!body) return;
    await api(`/api/v1/apps/${encodeURIComponent(app.name)}/caps`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    onSaved(`Updated caps for ${app.name}.`);
    await queryClient.invalidateQueries({ queryKey: ['apps'] });
  }

  return (
    <li className="card">
      <h2>{app.name}</h2>
      <p className="hint">
        Token hint {app.tokenHint}. Daily {app.dailyUsd ?? 'none'}. Monthly{' '}
        {app.monthlyUsd ?? 'none'}.
      </p>
      <form
        method="post"
        className="filters"
        key={`${app.dailyUsd ?? 'none'}-${app.monthlyUsd ?? 'none'}`}
        data-unsaved={capsDirty ? 'true' : undefined}
        onSubmit={(event) => void saveCaps(event)}
      >
        <CapField
          id={`${app.name}-daily`}
          name="daily"
          label="Daily USD"
          noCapLabel="No daily cap"
          amount={app.dailyUsd}
          noCap={dailyNoCap}
          onNoCap={setDailyNoCap}
        />
        <CapField
          id={`${app.name}-monthly`}
          name="monthly"
          label="Monthly USD"
          noCapLabel="No monthly cap"
          amount={app.monthlyUsd}
          noCap={monthlyNoCap}
          onNoCap={setMonthlyNoCap}
        />
        <button type="submit" className="btn">
          Save caps
        </button>
      </form>
    </li>
  );
}

function CapField({
  id,
  name,
  label,
  noCapLabel,
  amount,
  noCap,
  onNoCap,
}: {
  id: string;
  name: string;
  label: string;
  noCapLabel: string;
  amount: number | null;
  noCap: boolean;
  onNoCap: (value: boolean) => void;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        inputMode="decimal"
        min={0}
        step="any"
        defaultValue={amount ?? ''}
        key={amount ?? 'none'}
        disabled={noCap}
        required={!noCap}
      />
      <label className="choice">
        <input
          type="checkbox"
          data-cap-toggle="true"
          checked={noCap}
          onChange={(event) => onNoCap(event.target.checked)}
        />{' '}
        {noCapLabel}
      </label>
    </div>
  );
}
