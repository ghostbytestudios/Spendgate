import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, setCsrf } from '../api';

export function SetupPage() {
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) {
      form.querySelector<HTMLInputElement>('input')?.focus();
      return;
    }
    setPending(true);
    setError('');
    const data = new FormData(form);
    try {
      const body = await api<{ csrfToken: string }>('/api/v1/session/pair', {
        method: 'POST',
        body: JSON.stringify({ code: String(data.get('code') ?? '') }),
      });
      setCsrf(body.csrfToken);
      await queryClient.invalidateQueries({ queryKey: ['session'] });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Pairing failed.');
      setPending(false);
    }
  }

  return (
    <main className="setup">
      <div className="card setup-card stack">
        <h1>Pair this browser</h1>
        <p className="hint" id="pair-why">
          Spndr printed a one-time code in the terminal, or you can run <code>spndr pair</code>. The
          code is checked on this computer and is not sent anywhere else.
        </p>
        <form
          method="post"
          action="/api/v1/session/pair"
          aria-labelledby="pair-title"
          onSubmit={onSubmit}
        >
          <h2 id="pair-title" className="sr-only">
            Pairing code
          </h2>
          <div className="field">
            <label htmlFor="code">Pairing code</label>
            <input
              id="code"
              name="code"
              required
              minLength={8}
              maxLength={8}
              autoComplete="one-time-code"
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              aria-describedby={error ? 'pair-error pair-why' : 'pair-why'}
              aria-invalid={error ? true : undefined}
            />
            {error ? (
              <p id="pair-error" role="alert">
                {error}
              </p>
            ) : null}
          </div>
          <button type="submit" disabled={pending} className="btn">
            {pending ? 'Checking…' : 'Pair this browser'}
          </button>
        </form>
      </div>
    </main>
  );
}
