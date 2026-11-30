import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { enableApprovalNotifications } from '../notifications';

export function SettingsPage() {
  const status = useQuery({
    queryKey: ['status'],
    queryFn: () => api<{ version: string; pricingVersion: number; port: number }>('/api/v1/status'),
  });
  const [code, setCode] = useState('');
  const [note, setNote] = useState('');

  async function newCode() {
    const body = await api<{ code: string }>('/api/v1/session/pairing', { method: 'POST' });
    setCode(body.code);
  }

  return (
    <section className="space-y-8">
      <h1 className="text-3xl">Settings</h1>
      <section aria-labelledby="service-title" className="border border-[#1c1915] bg-white p-4">
        <h2 id="service-title" className="mb-2 text-xl">
          Service
        </h2>
        <p className="text-sm">
          Run <code>spndr service install</code> to start Spndr at login (launchd on macOS, systemd
          --user on Linux). <code>spndr service uninstall</code> removes it. The dashboard does not
          install system services by itself.
        </p>
      </section>
      <section aria-labelledby="access-title" className="border border-[#1c1915] bg-white p-4">
        <h2 id="access-title" className="mb-2 text-xl">
          Access
        </h2>
        <p className="mb-3 text-sm" id="pair-reason">
          A new pairing code lets another browser on this computer open the dashboard. It is shown
          once and is not written into the usage log.
        </p>
        <button
          type="button"
          className="bg-[#1c1915] px-4 text-[#f4f0e6]"
          onClick={() => void newCode()}
        >
          Create a pairing code
        </button>
        {code ? (
          <p className="mt-3" aria-describedby="pair-reason">
            Pairing code: <strong>{code}</strong>
          </p>
        ) : null}
      </section>
      <section aria-labelledby="updates-title" className="border border-[#1c1915] bg-white p-4">
        <h2 id="updates-title" className="mb-2 text-xl">
          Updates
        </h2>
        <p className="text-sm">
          Spndr {status.data?.version ?? '…'} is running on port {status.data?.port ?? '…'}. Pricing
          table version {status.data?.pricingVersion ?? '…'}. This page does not contact a release
          server.
        </p>
        <p className="mt-3 text-sm" id="notify-why">
          Browser notifications are only used when a request is waiting for approval.
        </p>
        <button
          type="button"
          className="mt-2 border border-[#1c1915] px-4"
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
        <p role="status" className="mt-2 text-sm">
          {note}
        </p>
      </section>
    </section>
  );
}
