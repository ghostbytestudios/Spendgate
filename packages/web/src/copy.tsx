import { useState } from 'react';

export function CopyButton({ targetId, label }: { targetId: string; label: string }) {
  const [status, setStatus] = useState('');

  async function copy() {
    const target = document.getElementById(targetId);
    const text = target?.innerText.trim() ?? '';
    if (!text) {
      setStatus('Copy failed');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setStatus(status === 'Copied' ? 'Copied\u00A0' : 'Copied');
    } catch {
      setStatus('Copy failed');
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" className="border border-[#1c1915] px-3" onClick={() => void copy()}>
        {label}
      </button>
      <span role="status">{status}</span>
    </span>
  );
}
