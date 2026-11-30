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
      className="dialog-settings settings"
      aria-labelledby="settings-title"
      data-unsaved={unsaved ? 'true' : 'false'}
      onClose={onClose}
    >
      <div className="settings-shell">
        <nav className="settings-nav">
          <button
            ref={(node) => {
              node?.setAttribute('command', 'close');
              node?.setAttribute('commandfor', 'settings-dialog');
            }}
            type="button"
            className="back"
            onClick={() => {
              if (!supportsInvoker()) dialogRef.current?.close();
            }}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <path d="M15 18 9 12l6-6" />
            </svg>
            Back
          </button>
          <label className="sr-only" htmlFor="settings-search">
            Search settings
          </label>
          <input
            id="settings-search"
            className="settings-search"
            placeholder="Search"
            value={query}
            autoFocus
            ref={(node) => node?.setAttribute('autofocus', '')}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="group-label">General</div>
          <div className="settings-tabs" role="tablist" aria-label="Settings" onKeyDown={onTabKey}>
            {tabs
              .filter((item) => item.id === 'general' || item.id === 'notifications')
              .map((item) => (
                <SettingsTabButton key={item.id} item={item} tab={tab} onSelect={setTab} />
              ))}
            <div className="group-label">Access</div>
            {tabs
              .filter((item) => item.id !== 'general' && item.id !== 'notifications')
              .map((item) => (
                <SettingsTabButton key={item.id} item={item} tab={tab} onSelect={setTab} />
              ))}
          </div>
        </nav>
        <div className="settings-main">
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
              <h2 id="settings-title">General</h2>
              <div className="settings-row">
                <div>
                  <h3>Theme</h3>
                  <p>
                    Follows this computer. The dashboard uses the system light or dark appearance.
                  </p>
                </div>
                <div className="fake-select">System</div>
              </div>
              <div className="settings-row">
                <div>
                  <h3>Open the queue</h3>
                  <p id="queue-pref-hint">
                    Jump to a waiting request. This stays on this computer and applies after Save.
                  </p>
                </div>
                <button
                  type="button"
                  className={openQueue ? 'toggle on' : 'toggle'}
                  aria-pressed={openQueue}
                  aria-describedby="queue-pref-hint"
                  onClick={() => {
                    setOpenQueue((value) => !value);
                    setSaved('');
                  }}
                >
                  <i />
                </button>
              </div>
              <div className="settings-row">
                <div>
                  <h3>Local only</h3>
                  <p>
                    This computer is localhost:{status.data?.port ?? port}. Provider keys stay in
                    the OS keychain and never reach the browser.
                  </p>
                </div>
              </div>
            </div>
          ) : null}
          {tab === 'notifications' && tabs.some((item) => item.id === 'notifications') ? (
            <div
              role="tabpanel"
              id="settings-panel-notifications"
              aria-labelledby="settings-tab-notifications"
              className="settings-panel"
            >
              <h2>Notifications</h2>
              <div className="settings-row">
                <div>
                  <h3>Approval notifications</h3>
                  <p id="notify-why">
                    Browser notifications are only used when a request is waiting for approval.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn allow"
                  aria-describedby="notify-why"
                  onClick={() =>
                    void enableApprovalNotifications().then((permission) => {
                      setNote(
                        permission === 'granted'
                          ? 'Notifications are on.'
                          : 'Notifications stay off.',
                      );
                    })
                  }
                >
                  Allow
                </button>
              </div>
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
              <h2>Pairing</h2>
              <div className="settings-row">
                <div>
                  <h3>Pairing code</h3>
                  <p id="pair-reason">
                    A new pairing code lets another browser on this computer open the dashboard. It
                    is shown once and is not written into the usage log.
                  </p>
                </div>
                <button type="button" className="btn allow" onClick={() => void newCode()}>
                  Create a pairing code
                </button>
              </div>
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
              <h2>Service</h2>
              <div className="settings-row">
                <div>
                  <h3>Start at login</h3>
                  <p>
                    Run <code>spndr service install</code> to start Spndr at login (launchd on
                    macOS, systemd --user on Linux). <code>spndr service uninstall</code> removes
                    it. The dashboard does not install system services by itself.
                  </p>
                </div>
              </div>
            </div>
          ) : null}
          {tab === 'about' && tabs.some((item) => item.id === 'about') ? (
            <div
              role="tabpanel"
              id="settings-panel-about"
              aria-labelledby="settings-tab-about"
              className="settings-panel"
            >
              <h2>About</h2>
              <div className="settings-row">
                <div>
                  <h3>Spndr {status.data?.version ?? '…'}</h3>
                  <p>
                    Pricing table {status.data?.pricingVersion ?? '…'}. This page does not contact a
                    release server. Prompts and completions are not stored.
                  </p>
                </div>
              </div>
            </div>
          ) : null}
          <div className="settings-foot">
            {unsaved ? (
              <p className="unsaved" role="status">
                Unsaved changes
              </p>
            ) : (
              <p className="hint" role="status">
                {saved}
              </p>
            )}
            <button type="button" className="btn allow" onClick={save}>
              Save
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}

function SettingsTabButton({
  item,
  tab,
  onSelect,
}: {
  item: SettingsTab;
  tab: SettingsTab['id'];
  onSelect: (id: SettingsTab['id']) => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      id={`settings-tab-${item.id}`}
      aria-controls={`settings-panel-${item.id}`}
      aria-selected={item.id === tab}
      tabIndex={item.id === tab ? 0 : -1}
      onClick={() => onSelect(item.id)}
    >
      {item.label}
    </button>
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
