import { useEffect } from 'react';

/** Ask only from a click. The dashboard explains why before this runs. */
export async function enableApprovalNotifications(): Promise<NotificationPermission> {
  if (!('Notification' in window)) return 'denied';
  return Notification.requestPermission();
}

export function useApprovalNotifications(): void {
  useEffect(() => {
    if (import.meta.env.VITE_SPNDR_DEMO === 'true') return;
    const source = new EventSource('/api/v1/events');
    source.addEventListener('approval.requested', (event) => {
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const data = JSON.parse((event as MessageEvent<string>).data) as {
        app?: string;
        estimateMicros?: number;
      };
      const dollars = ((data.estimateMicros ?? 0) / 1_000_000).toFixed(4);
      new Notification('Spndr is holding a request', {
        body: `${data.app ?? 'An app'} wants to spend about $${dollars}. Open the queue to allow or deny it.`,
      });
    });
    return () => source.close();
  }, []);
}
