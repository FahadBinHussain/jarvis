import { useState, type ReactNode } from 'react';
import { requestVaultUnlock, RequestError } from '../api';

interface VaultLockedNoticeProps {
  description: string;
  onRefresh: () => void;
  refreshing?: boolean;
}

export function VaultLockedNotice({ description, onRefresh, refreshing = false }: VaultLockedNoticeProps): ReactNode {
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  const onUnlock = async (): Promise<void> => {
    setSending(true);
    setStatus(null);
    try {
      const res = await requestVaultUnlock();
      setStatus({
        tone: 'info',
        text: res.detail || 'Unlock request sent to Jarvis. Approve it in the floating toast, then click refresh.',
      });
    } catch (err) {
      const e = err as RequestError;
      setStatus({
        tone: 'error',
        text: e.hint ? `${e.message} — ${e.hint}` : e.message,
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="notice" style={{ borderColor: 'var(--amber)' }}>
      <div className="notice-mark" style={{ borderColor: 'var(--amber)' }}>
        <div className="notice-pulse" style={{ borderColor: 'var(--amber)' }} />
      </div>
      <div className="notice-text" style={{ flex: 1 }}>
        <h3 className="notice-title" style={{ color: 'var(--amber)' }}>
          Vault Locked
        </h3>
        <p className="notice-body">{description}</p>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', marginTop: '10px' }}>
          <button
            type="button"
            className="accounts-action"
            onClick={() => void onUnlock()}
            disabled={sending}
          >
            {sending ? 'requesting…' : 'unlock vault'}
          </button>
          <button
            type="button"
            className="accounts-action"
            onClick={onRefresh}
            disabled={refreshing}
          >
            {refreshing ? 'refreshing…' : 'refresh'}
          </button>
          {status && (
            <span
              className="font-xs"
              style={{
                color: status.tone === 'error' ? 'var(--red, #e11d48)' : 'var(--amber)',
                fontWeight: 500,
              }}
            >
              {status.text}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
