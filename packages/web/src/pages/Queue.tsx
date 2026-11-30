import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { moveSelectedId, queueKeyAction, queueShortcutsBlocked, selectedRowId } from '../console';
import { useDashboard } from '../dashboard';

export function QueuePage() {
  const { pending } = useDashboard();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const activeId = selectedRowId(
    pending.map((row) => row.id),
    selectedId,
  );

  async function decide(id: string, decision: 'allow' | 'deny') {
    await api(`/api/v1/approvals/${id}`, { method: 'POST', body: JSON.stringify({ decision }) });
    await queryClient.invalidateQueries({ queryKey: ['approvals', 'pending'] });
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const action = queueKeyAction({
        key: event.key,
        repeat: event.repeat,
        blocked: event.metaKey || event.ctrlKey || event.altKey || queueShortcutsBlocked(document),
      });
      if (!action) return;
      const ids = pending.map((row) => row.id);
      if (action === 'up' || action === 'down') {
        event.preventDefault();
        setSelectedId(moveSelectedId(ids, activeId, action));
        return;
      }
      const row = pending.find((item) => item.id === activeId);
      if (!row) return;
      event.preventDefault();
      void decide(row.id, action);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeId, pending, queryClient]);

  return (
    <section className="page-pad" aria-keyshortcuts="A D" aria-label="Queue">
      <p className="hint">
        A allows the selected request. D denies it. Arrow keys move the selection.
      </p>
      {pending.length === 0 ? <p>Nothing is waiting.</p> : null}
      <ul className="stack">
        {pending.map((row) => (
          <li key={row.id}>
            <article
              className={row.id === activeId ? 'card queue-card is-selected' : 'card queue-card'}
              aria-current={row.id === activeId ? 'true' : undefined}
              onClick={() => setSelectedId(row.id)}
            >
              <h2>
                {row.app} · {row.provider} · {row.model}
              </h2>
              <p className="hint">
                Estimate ${row.estimateUsd.toFixed(4)}
                {row.known === false ? ' · Unknown model' : ''}
              </p>
              <div className="decisions">
                <button
                  type="button"
                  className="btn allow"
                  onClick={() => void decide(row.id, 'allow')}
                >
                  Allow
                </button>
                <button
                  type="button"
                  className="btn deny"
                  onClick={() => void decide(row.id, 'deny')}
                >
                  Deny
                </button>
              </div>
            </article>
          </li>
        ))}
      </ul>
    </section>
  );
}
