import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  approveVaultLeaseRow,
  fetchDevices,
  fetchVaultLeases,
  lockVaultLeaseWindow,
  openVaultLeaseWindow,
  RequestError,
  revokeVaultLeaseRow,
  type DeviceRow,
  type VaultAccessMode,
  type VaultLeasesSnapshot,
} from '../api';
import Notice from './Notice';

function formatCountdown(iso: string | null): string {
  if (!iso) return '—';
  const diff = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  if (diff <= 0) return 'expired';
  const h = Math.floor(diff / 3600);
  const m = Math.floor((diff % 3600) / 60);
  if (h > 0) return `${h}h ${m}m left`;
  return `${m}m left`;
}

export default function VaultLeasesPanel({ active }: { active: boolean }): ReactNode {
  const [snap, setSnap] = useState<VaultLeasesSnapshot | null>(null);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [err, setErr] = useState<RequestError | null>(null);
  const [busy, setBusy] = useState(false);

  const [mode, setMode] = useState<VaultAccessMode>('read');
  const [ttlMinutes, setTtlMinutes] = useState<number>(720);
  const [autoApprove, setAutoApprove] = useState<boolean>(true);
  const [targetDeviceId, setTargetDeviceId] = useState<string>('');
  const [patterns, setPatterns] = useState<string>('*');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [leasesData, devData] = await Promise.all([
        fetchVaultLeases(),
        fetchDevices().catch(() => ({ devices: [] as DeviceRow[] })),
      ]);
      setSnap(leasesData);
      setDevices(devData.devices ?? []);
      setErr(null);
    } catch (e) {
      setErr(e as RequestError);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
    const t = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 10_000);
    return () => window.clearInterval(t);
  }, [active, load]);

  const handleOpenWindow = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const dev = devices.find((d) => d.id === targetDeviceId);
      const res = await openVaultLeaseWindow({
        mode,
        ttlMinutes: Math.max(1, Math.min(1440, Number(ttlMinutes) || 60)),
        autoApprove,
        targetDeviceId: targetDeviceId || null,
        targetDeviceName: dev?.name ?? null,
        allowedPatterns: patterns,
      });
      setStatusMsg(
        `Central window opened (${res.window.mode === 'read_write' ? 'read + write' : 'read only'}) · ${formatCountdown(res.window.expiresAt)}`,
      );
      await load();
    } catch (e) {
      const re = e as RequestError;
      setStatusMsg(`Failed: ${re.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleLockNow = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await lockVaultLeaseWindow();
      setStatusMsg(`Vault locked immediately · revoked ${res.revokedLeases} lease(s)`);
      await load();
    } catch (e) {
      const re = e as RequestError;
      setStatusMsg(`Failed: ${re.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = async (leaseId: string, leaseMode: VaultAccessMode) => {
    setBusy(true);
    try {
      await approveVaultLeaseRow(leaseId, leaseMode, Math.max(1, Math.min(1440, Number(ttlMinutes) || 60)));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (leaseId: string) => {
    setBusy(true);
    try {
      await revokeVaultLeaseRow(leaseId);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const win = snap?.window;
  const activeLeases = (snap?.leases ?? []).filter((l) => l.status === 'active' || l.status === 'pending');

  return (
    <div className="vault-card mb-3">
      <div className="flex flex-wrap items-center gap-2.5 mb-3">
        <span className={`vault-badge ${win?.active ? 'is-unlocked' : 'is-locked'}`}>
          {win?.active ? (win.mode === 'read_write' ? 'WINDOW: READ + WRITE' : 'WINDOW: READ ONLY') : 'WINDOW: LOCKED'}
        </span>
        <span className="font-mono text-xs font-semibold">central timed vault controller</span>
        {win?.active && (
          <span className="font-mono text-xs opacity-80">
            {formatCountdown(win.expiresAt)} · {win.targetDeviceName ?? 'all devices'} ·{' '}
            {win.autoApprove ? 'auto-approve ON' : 'manual approve'}
          </span>
        )}
        <span className="grow" />
        <button
          type="button"
          className="sync-btn"
          onClick={() => void handleLockNow()}
          disabled={busy}
          title="Close window, disable auto-approve, and revoke all active device leases"
        >
          lock now
        </button>
      </div>

      {err && <Notice kind="bad" title={err.message} body={err.hint} />}

      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="flex gap-1">
          <button
            type="button"
            className={`sync-subtab ${mode === 'read' ? 'is-active' : ''}`}
            onClick={() => setMode('read')}
          >
            read only
          </button>
          <button
            type="button"
            className={`sync-subtab ${mode === 'read_write' ? 'is-active' : ''}`}
            onClick={() => setMode('read_write')}
          >
            read + write
          </button>
        </div>

        <div className="flex items-center gap-1">
          {[30, 120, 720].map((preset) => (
            <button
              key={preset}
              type="button"
              className={`sync-subtab ${ttlMinutes === preset ? 'is-active' : ''}`}
              onClick={() => setTtlMinutes(preset)}
            >
              {preset >= 60 ? `${preset / 60}h` : `${preset}m`}
            </button>
          ))}
          <input
            type="number"
            min={1}
            max={1440}
            value={ttlMinutes}
            onChange={(e) => setTtlMinutes(Number(e.target.value))}
            className="sync-input sync-input-sm w-20"
            title="Custom duration in minutes (1-1440)"
          />
          <span className="font-mono text-xs opacity-70">min</span>
        </div>

        <select
          value={targetDeviceId}
          onChange={(e) => setTargetDeviceId(e.target.value)}
          className="sync-input sync-input-sm"
          title="Scope window to a specific device or all devices"
        >
          <option value="">all devices</option>
          {devices.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>

        <input
          type="text"
          value={patterns}
          onChange={(e) => setPatterns(e.target.value)}
          placeholder="item filter (* or github.com/*)"
          className="sync-input sync-input-sm min-w-44"
          title="Comma-separated item name patterns allowed"
        />

        <label className="sync-editor-check">
          <input
            type="checkbox"
            checked={autoApprove}
            onChange={(e) => setAutoApprove(e.target.checked)}
          />
          auto-approve while window open
        </label>

        <button
          type="button"
          className="sync-btn"
          onClick={() => void handleOpenWindow()}
          disabled={busy}
        >
          {busy ? 'saving…' : win?.active ? 'update window' : 'open timed window'}
        </button>
      </div>

      {statusMsg && <p className="font-mono text-xs mb-2 opacity-85">{statusMsg}</p>}

      {activeLeases.length > 0 && (
        <div className="mb-3">
          <div className="font-mono text-xs opacity-75 mb-1.5">active & pending device leases ({activeLeases.length})</div>
          <div className="flex flex-col gap-1.5">
            {activeLeases.map((l) => (
              <div
                key={l.id}
                className="flex flex-wrap items-center gap-2 px-2.5 py-1.5 rounded border border-white/10 font-mono text-xs"
              >
                <span className={`vault-badge ${l.status === 'active' ? 'is-unlocked' : 'is-locked'}`}>
                  {l.status}
                </span>
                <span className="font-semibold">{l.deviceName}</span>
                {l.agentLabel && <span className="opacity-70">({l.agentLabel})</span>}
                <span className="opacity-80">{l.mode === 'read_write' ? 'read+write' : 'read'}</span>
                <span className="opacity-65">items: {l.allowedPatterns.join(', ')}</span>
                <span className="opacity-75">{l.expiresAt ? formatCountdown(l.expiresAt) : 'awaiting approval'}</span>
                <span className="grow" />
                {l.status === 'pending' && (
                  <>
                    <button
                      type="button"
                      className="sync-btn"
                      onClick={() => void handleApprove(l.id, 'read')}
                      disabled={busy}
                    >
                      approve read
                    </button>
                    <button
                      type="button"
                      className="sync-btn"
                      onClick={() => void handleApprove(l.id, 'read_write')}
                      disabled={busy}
                    >
                      approve read+write
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="sync-btn"
                  onClick={() => void handleRevoke(l.id)}
                  disabled={busy}
                >
                  revoke
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {(snap?.audit?.length ?? 0) > 0 && (
        <details className="font-mono text-xs opacity-80">
          <summary className="cursor-pointer select-none">vault broker audit log ({snap!.audit.length})</summary>
          <div className="mt-2 flex flex-col gap-1 max-h-48 overflow-auto">
            {snap!.audit.map((a) => (
              <div key={a.id} className="flex flex-wrap gap-2 py-0.5 border-b border-white/5">
                <span className="opacity-60">{new Date(a.at).toLocaleTimeString()}</span>
                <span className={a.outcome === 'denied' ? 'text-red-400' : 'text-emerald-400'}>{a.outcome}</span>
                <span className="font-semibold">{a.action}</span>
                <span>{a.deviceName}</span>
                {a.itemRef && <span className="opacity-75">[{a.itemRef}]</span>}
                <span className="opacity-70">{a.detail}</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
