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
    <section>
      <h1 className="mb-2 text-3xl">Providers</h1>
      <p className="mb-4 text-sm">
        A key is either stored or not. Spndr never sends the key back to this page.
      </p>
      <p role="status" className="mb-4 min-h-6 text-sm">
        {message}
      </p>
      <ul className="mb-8 space-y-2">
        {(keys.data?.keys ?? []).map((item) => (
          <li
            key={item.provider}
            className="flex items-center justify-between border border-[#1c1915] bg-white px-3 py-2"
          >
            <span>
              {item.provider}{' '}
              <strong>
                {item.required ? (item.set ? 'key stored' : 'not set') : 'not required'}
              </strong>
            </span>
            {item.set ? (
              <button
                type="button"
                className="border border-[#8f1d1d] px-3 text-[#8f1d1d]"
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
      <form method="post" action="/api/v1/keys" aria-labelledby="rotate-title" onSubmit={saveKey}>
        <h2 id="rotate-title" className="mb-3 text-xl">
          Store or replace a key
        </h2>
        <div className="mb-4 flex max-w-md flex-col gap-1">
          <label htmlFor="provider">Provider</label>
          <select id="provider" name="provider" required defaultValue="openai">
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="openrouter">OpenRouter</option>
          </select>
        </div>
        <div className="mb-4 flex max-w-md flex-col gap-1">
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
          <p id="key-help" className="text-sm">
            Pasted once. Cleared from this form after it is stored.
          </p>
        </div>
        <button type="submit" className="bg-[#1c1915] px-4 text-[#f4f0e6]">
          Store key
        </button>
      </form>
      <dialog ref={dialog} aria-labelledby="delete-title">
        <h1 id="delete-title" className="mb-3 text-xl">
          Delete the {target} key?
        </h1>
        <p className="mb-4 text-sm">
          Apps using this provider will fail until you store a new key.
        </p>
        <form method="dialog" className="flex gap-2">
          <button type="submit" value="cancel" autoFocus>
            Keep key
          </button>
          <button
            type="button"
            className="bg-[#8f1d1d] px-3 text-white"
            onClick={() => void removeKey()}
          >
            Delete key
          </button>
        </form>
      </dialog>
    </section>
  );
}
