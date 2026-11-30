import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type KeyboardEvent, type RefObject } from 'react';
import { api } from '../api';
import {
  matchingTabs,
  prefsDirty,
  readPrefs,
  supportsInvoker,
  writePrefs,
  type SettingsTab,
} from '../console';
import { useDashboard } from '../dashboard';
import { enableApprovalNotifications } from '../notifications';

export function SettingsDialog({
  dialogRef,
  onClose,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  onClose: () => void;
}) {
  const { port } = useDashboard();
  const status = useQuery({
    queryKey: ['status'],
    queryFn: () => api<{ version: string; pricingVersion: number; port: number }>('/api/v1/status'),
  });
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<SettingsTab['id']>('general');
  const [openQueue, setOpenQueue] = useState(() => readPrefs().openQueue);
  const [savedOpenQueue, setSavedOpenQueue] = useState(() => readPrefs().openQueue);
  const [saved, setSaved] = useState('');
  const [code, setCode] = useState('');
  const [note, setNote] = useState('');
  const tabs = matchingTabs(query);
  const unsaved = prefsDirty({ openQueue: savedOpenQueue }, { openQueue });

  useEffect(() => {
    if (tabs.length > 0 && !tabs.some((item) => item.id === tab)) setTab(tabs[0]!.id);
  }, [tab, tabs]);

  function save() {
    writePrefs({ openQueue });
    setSavedOpenQueue(openQueue);
    setSaved('Saved on this computer.');
  }

  async function newCode() {
    const body = await api<{ code: string }>('/api/v1/session/pairing', { method: 'POST' });
    setCode(body.code);
  }

  return (
    <dialog
      id="settings-dialog"
      ref={dialogRef}
      className="dialog-settings"
      aria-labelledby="settings-title"
      data-unsaved={unsaved ? 'true' : 'false'}
      onClose={onClose}
    >
      <div className="settings-bar">
        <button
          ref={(node) => {
            node?.setAttribute('command', 'close');
            node?.setAttribute('commandfor', 'settings-dialog');
          }}
          type="button"
          className="btn-ghost"
          onClick={() => {
            if (!supportsInvoker()) dialogRef.current?.close();
          }}
        >
          Back
        </button>
        <h1 id="settings-title">Settings</h1>
        <label className="sr-only" htmlFor="settings-search">
          Search settings
        </label>
        <input
          id="settings-search"
          className="settings-search"
          placeholder="Search settings"
          value={query}
          autoFocus
          ref={(node) => node?.setAttribute('autofocus', '')}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button type="button" className="btn" onClick={save}>
          Save
        </button>
        {unsaved ? (
          <p className="unsaved" role="status">
            Unsaved changes
          </p>
        ) : (
          <p className="hint" role="status">
            {saved}
          </p>
        )}
      </div>
      <div className="settings-body">
        <div className="settings-tabs" role="tablist" aria-label="Settings" onKeyDown={onTabKey}>
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`settings-tab-${item.id}`}
              aria-controls={`settings-panel-${item.id}`}
              aria-selected={item.id === tab}
              tabIndex={item.id === tab ? 0 : -1}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {tabs.length === 0 ? (
          <p className="settings-panel">No settings match that search.</p>
        ) : null}
        {tab === 'general' && tabs.some((item) => item.id === 'general') ? (
          <div
            role="tabpanel"
            id="settings-panel-general"
            aria-labelledby="settings-tab-general"
            className="settings-panel"
          >
            <p>
              This computer is localhost:{status.data?.port ?? port}. Spndr only answers on this
              machine.
            </p>
            <label className="field">
              <span>
                <input
                  type="checkbox"
                  checked={openQueue}
                  aria-describedby="queue-pref-hint"
                  onChange={(event) => {
                    setOpenQueue(event.target.checked);
                    setSaved('');
                  }}
                />{' '}
                Open the queue when a request is waiting
              </span>
            </label>
            <p id="queue-pref-hint" className="hint">
              This stays on this computer and applies after Save. Until then the open-queue choice
              is unchanged.
            </p>
          </div>
        ) : null}
        {tab === 'notifications' && tabs.some((item) => item.id === 'notifications') ? (
          <div
            role="tabpanel"
            id="settings-panel-notifications"
            aria-labelledby="settings-tab-notifications"
            className="settings-panel"
          >
            <p id="notify-why">
              Browser notifications are only used when a request is waiting for approval.
            </p>
            <button
              type="button"
              className="btn"
              aria-describedby="notify-why"
              onClick={() =>
                void enableApprovalNotifications().then((permission) => {
                  setNote(
                    permission === 'granted' ? 'Notifications are on.' : 'Notifications stay off.',
                  );
                })
              }
            >
              Allow approval notifications
            </button>
            <p role="status">{note}</p>
          </div>
        ) : null}
        {tab === 'pairing' && tabs.some((item) => item.id === 'pairing') ? (
          <div
            role="tabpanel"
            id="settings-panel-pairing"
            aria-labelledby="settings-tab-pairing"
            className="settings-panel"
          >
            <p id="pair-reason">
              A new pairing code lets another browser on this computer open the dashboard. It is
              shown once and is not written into the usage log.
            </p>
            <button type="button" className="btn" onClick={() => void newCode()}>
              Create a pairing code
            </button>
            {code ? (
              <p aria-describedby="pair-reason">
                Pairing code: <strong>{code}</strong>
              </p>
            ) : null}
          </div>
        ) : null}
        {tab === 'service' && tabs.some((item) => item.id === 'service') ? (
          <div
            role="tabpanel"
            id="settings-panel-service"
            aria-labelledby="settings-tab-service"
            className="settings-panel"
          >
            <p>
              Run <code>spndr service install</code> to start Spndr at login (launchd on macOS,
              systemd --user on Linux). <code>spndr service uninstall</code> removes it. The
              dashboard does not install system services by itself.
            </p>
          </div>
        ) : null}
        {tab === 'about' && tabs.some((item) => item.id === 'about') ? (
          <div
            role="tabpanel"
            id="settings-panel-about"
            aria-labelledby="settings-tab-about"
            className="settings-panel"
          >
            <p>
              Spndr {status.data?.version ?? '…'} · pricing table{' '}
              {status.data?.pricingVersion ?? '…'}. This page does not contact a release server.
              Prompts and completions are not stored.
            </p>
          </div>
        ) : null}
      </div>
    </dialog>
  );
}

function onTabKey(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const index = tabs.findIndex((tab) => tab === document.activeElement);
  if (index < 0) return;
  event.preventDefault();
  const next =
    event.key === 'ArrowRight'
      ? (index + 1) % tabs.length
      : (index - 1 + tabs.length) % tabs.length;
  tabs[next]?.focus();
  tabs[next]?.click();
}
