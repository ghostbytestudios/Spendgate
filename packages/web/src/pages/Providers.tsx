import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { api } from '../api';

interface KeyStatus {
  provider: string;
  required: boolean;
  set: boolean;
}

export function ProvidersPage() {
  const queryClient = useQueryClient();
  const keys = useQuery({
    queryKey: ['keys'],
    queryFn: () => api<{ keys: KeyStatus[] }>('/api/v1/keys'),
  });
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState('');
  const [message, setMessage] = useState('');

  async function saveKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const provider = String(data.get('provider'));
    await api(`/api/v1/keys/${provider}`, {
      method: 'POST',
      body: JSON.stringify({ key: String(data.get('key') ?? '') }),
    });
    form.reset();
    setMessage(`Stored the ${provider} key in the OS keychain. It is not shown again.`);
    await queryClient.invalidateQueries({ queryKey: ['keys'] });
  }

  async function removeKey() {
    if (!target) return;
    await api(`/api/v1/keys/${target}`, { method: 'DELETE' });
    dialog.current?.close();
    setMessage(`Removed the ${target} key.`);
    await queryClient.invalidateQueries({ queryKey: ['keys'] });
  }

  return (
    <section className="page-pad stack">
      <p className="hint">
        A key is either stored or not. Spndr never sends the key back to this page.
      </p>
      <p role="status" className="hint">
        {message}
      </p>
      <ul className="stack">
        {(keys.data?.keys ?? []).map((item) => (
          <li key={item.provider} className="card">
            <span>
              {item.provider}{' '}
              <strong>
                {item.required ? (item.set ? 'key stored' : 'not set') : 'not required'}
              </strong>
            </span>
            {item.set ? (
              <button
                type="button"
                className="btn-danger"
                onClick={() => {
                  setTarget(item.provider);
                  dialog.current?.showModal();
                }}
              >
                Delete {item.provider} key
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      <form
        method="post"
        action="/api/v1/keys"
        className="card stack"
        aria-labelledby="rotate-title"
        onSubmit={saveKey}
      >
        <h2 id="rotate-title">Store or replace a key</h2>
        <div className="field">
          <label htmlFor="provider">Provider</label>
          <select id="provider" name="provider" required defaultValue="openai">
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="openrouter">OpenRouter</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="key">Provider key</label>
          <input
            id="key"
            name="key"
            type="password"
            required
            minLength={8}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-describedby="key-help"
          />
          <p id="key-help" className="hint">
            Pasted once. Cleared from this form after it is stored.
          </p>
        </div>
        <button type="submit" className="btn">
          Store key
        </button>
      </form>
      <dialog ref={dialog} aria-labelledby="delete-title">
        <h1 id="delete-title">Delete the {target} key?</h1>
        <p className="hint">Apps using this provider will fail until you store a new key.</p>
        <form method="dialog" className="decisions">
          <button type="submit" value="cancel" className="btn-ghost" autoFocus>
            Keep key
          </button>
          <button type="button" className="btn-danger" onClick={() => void removeKey()}>
            Delete key
          </button>
        </form>
      </dialog>
    </section>
  );
}
