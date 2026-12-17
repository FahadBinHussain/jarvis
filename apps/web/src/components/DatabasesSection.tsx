import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  fetchNeonUsage,
  fetchSupabaseUsage,
  RequestError,
  type NeonUsagePayload,
  type SupabaseProjectRow,
  type SupabaseUsagePayload,
} from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { NeonIcon, RefreshIcon, SupabaseIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

interface SupabaseAccountGroup {
  account: string;
  projects: SupabaseProjectRow[];
  realProjects: SupabaseProjectRow[];
  totalDiskMb: number;
  totalQuotaMb: number;
  activeCount: number;
  pausedCount: number;
}

export function SupabaseSection({ active }: { active: boolean }): ReactNode {
  const [data, setData] = useState<SupabaseUsagePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; hint: string } | null>(null);

  const load = useCallback(async (fresh = false) => {
    setLoading(true);
    try {
      const res = await fetchSupabaseUsage(fresh);
      setData(res);
      setError(null);
    } catch (err) {
      const e = err as RequestError;
      setError({ message: e.message, hint: e.hint });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load(false);

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void load(false);
    }, 30_000);

    const onVisibility = () => {
      if (!document.hidden) void load(false);
    };
    window.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [active, load]);

  const groups = useMemo<SupabaseAccountGroup[]>(() => {
    if (!data?.projects) return [];
    const map = new Map<string, SupabaseProjectRow[]>();
    for (const p of data.projects) {
      const list = map.get(p.account) ?? [];
      list.push(p);
      map.set(p.account, list);
    }

    return Array.from(map.entries()).map(([account, rows]) => {
      const realProjects = rows.filter((r) => r.project !== '(no projects)' && r.ref !== '-');
      const activeCount = realProjects.filter((r) => {
        const state = (r.projectState ?? r.status ?? '').toUpperCase();
        return state.includes('ACTIVE') || state.includes('HEALTHY');
      }).length;
      const pausedCount = realProjects.length - activeCount;
      const totalDiskMb = Math.round(realProjects.reduce((sum, r) => sum + (r.diskMb || 0), 0) * 10) / 10;
      const totalQuotaMb = realProjects.length * 500;

      return {
        account,
        projects: rows,
        realProjects,
        totalDiskMb,
        totalQuotaMb,
        activeCount,
        pausedCount,
      };
    });
  }, [data?.projects]);

  if (error && !data) {
    return (
      <div className="vault-wrap">
        <Notice kind="bad" title={error.message} body={error.hint} />
        <button type="button" className="retry" onClick={() => void load(true)}>
          try again
        </button>
      </div>
    );
  }

  if (!data && loading) {
    return (
      <div className="vault-wrap">
        <p className="dim sync-note">reading Supabase fleet usage across accounts…</p>
      </div>
    );
  }

  if (!data) return null;

  const pctTotal = data.totalQuotaMb > 0
    ? Math.round((data.totalDiskMb / data.totalQuotaMb) * 1000) / 10
    : 0;

  return (
    <div className="vault-wrap">
      <div className="vault-head">
        <span className="wf-ico"><SupabaseIcon /></span>
        <div className="vault-title-group">
          <div className="vault-title-row">
            <h2 className="vault-title">Supabase Fleet</h2>
            <button
              type="button"
              className="refresh-btn"
              title="Refresh usage directly from Management API"
              onClick={() => void load(true)}
              disabled={loading}
            >
              <RefreshIcon spinning={loading} />
              <span>{loading ? 'syncing…' : 'refresh'}</span>
            </button>
            <LastUpdatedBadge checkedAt={data.checkedAt} loading={loading} ttlMs={180_000} />
          </div>
          <p className="vault-sub">
            500 MB postgres disk quota per project · vault-native tokens · grouped by account
          </p>
        </div>
      </div>

      {error && (
        <div style={{ margin: '8px 0' }}>
          <Notice kind="warn" title={error.message} body={`${error.hint} (retaining cached fleet data)`} />
        </div>
      )}

      {data.vaultLocked ? (
        <div className="notice" style={{ borderColor: 'var(--amber)' }}>
          <div className="notice-mark" style={{ borderColor: 'var(--amber)' }}>
            <div className="notice-pulse" style={{ borderColor: 'var(--amber)' }} />
          </div>
          <div className="notice-text">
            <h3 className="notice-title" style={{ color: 'var(--amber)' }}>Vault Locked</h3>
            <p className="notice-body">
              Supabase tokens are securely stored in your Bitwarden vault. Please unlock the vault from the Vault tab to inspect live fleet usage.
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className="vault-facts">
            <div className="vault-fact">
              <span className="vault-fact-label">Accounts</span>
              <span className="vault-fact-value">{data.totalAccounts}</span>
            </div>
            <div className="vault-fact">
              <span className="vault-fact-label">Projects</span>
              <span className="vault-fact-value">{data.totalProjects}</span>
            </div>
            <div className="vault-fact">
              <span className="vault-fact-label">Active / Paused</span>
              <span className="vault-fact-value">
                <span style={{ color: 'var(--good)' }}>{data.activeProjects}</span>
                <span className="dim"> / </span>
                <span style={{ color: data.pausedProjects > 0 ? 'var(--amber)' : 'inherit' }}>
                  {data.pausedProjects}
                </span>
              </span>
            </div>
            <div className="vault-fact">
              <span className="vault-fact-label">Fleet Disk Used</span>
              <span className="vault-fact-value">
                {data.totalDiskMb} MB <span className="dim">/ {data.totalQuotaMb} MB ({pctTotal}%)</span>
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginTop: '18px' }}>
            {groups.map((group) => {
              const hasProjects = group.realProjects.length > 0;
              const tone = !hasProjects ? 'is-absent' : group.pausedCount > 0 ? 'is-waiting' : 'is-live';

              return (
                <article key={group.account} className={cx('sync-group-card', tone)}>
                  <div className="sync-group-head">
                    <div className="sync-group-brand">
                      <span className="sync-group-title">{group.account}</span>
                      <span className="sync-group-tag">
                        {group.realProjects.length} {group.realProjects.length === 1 ? 'project' : 'projects'}
                      </span>
                    </div>
                    <div className="sync-group-pills">
                      {hasProjects ? (
                        <>
                          <span className={cx('sync-group-pill', group.activeCount > 0 ? 'is-live' : 'is-absent')}>
                            {group.activeCount} active
                          </span>
                          {group.pausedCount > 0 && (
                            <span className="sync-group-pill is-waiting">
                              {group.pausedCount} paused
                            </span>
                          )}
                          <span className="sync-group-pill">
                            {group.totalDiskMb} MB used <span className="dim">/ {group.totalQuotaMb} MB</span>
                          </span>
                        </>
                      ) : (
                        <span className="sync-group-pill is-absent">no projects</span>
                      )}
                    </div>
                  </div>

                  {!hasProjects ? (
                    <div style={{ padding: '8px 4px', color: 'var(--dim)', fontSize: '12px' }}>
                      No database projects found under this Supabase account.
                    </div>
                  ) : (
                    <div className="accounts-table-wrap" style={{ margin: 0, border: 'none' }}>
                      <table className="accounts-table" style={{ width: '100%' }}>
                        <thead>
                          <tr>
                            <th>Project</th>
                            <th>Reference</th>
                            <th>Org</th>
                            <th>Status</th>
                            <th>Disk Usage (500 MB cap)</th>
                            <th>API Reqs</th>
                            <th>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {group.realProjects.map((p, idx) => {
                            const isPaused = p.projectState === 'INACTIVE' || (p.status && p.status.includes('paused'));
                            const isHealthy = p.projectState === 'ACTIVE_HEALTHY';
                            const pct = p.pct ?? 0;
                            const barTone = pct >= 85 ? 'var(--bad)' : pct >= 70 ? 'var(--amber)' : '#3ecf8e';

                            return (
                              <tr key={`${p.account}-${p.ref}-${idx}`}>
                                <td>
                                  <strong>{p.project}</strong>
                                </td>
                                <td className="mono font-xs dim">{p.ref}</td>
                                <td className="mono font-xs dim">{p.org || '—'}</td>
                                <td>
                                  <span
                                    className={cx('sync-chip', isHealthy ? 'is-live' : isPaused ? 'is-blind' : 'is-absent')}
                                  >
                                    {p.projectState ?? p.status}
                                  </span>
                                </td>
                                <td>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '140px' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px' }}>
                                      <span>{p.diskMb} MB</span>
                                      <span className="dim">{p.pct}%</span>
                                    </div>
                                    <div
                                      style={{
                                        height: '6px',
                                        background: 'rgba(255, 255, 255, 0.08)',
                                        borderRadius: '3px',
                                        overflow: 'hidden',
                                      }}
                                    >
                                      <div
                                        style={{
                                          height: '100%',
                                          width: `${Math.min(100, Math.max(0, pct))}%`,
                                          background: barTone,
                                          borderRadius: '3px',
                                          transition: 'width 0.3s ease',
                                        }}
                                      />
                                    </div>
                                  </div>
                                </td>
                                <td className="mono font-sm">{p.apiReqs.toLocaleString()}</td>
                                <td>
                                  {p.ref && p.ref !== '-' ? (
                                    <a
                                      href={`https://supabase.com/dashboard/project/${p.ref}`}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="btn-link"
                                      style={{ fontSize: '11px', textDecoration: 'none', color: '#3ecf8e' }}
                                    >
                                      console ↗
                                    </a>
                                  ) : (
                                    <span className="dim">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

export function NeonSection({ active }: { active: boolean }): ReactNode {
  const [data, setData] = useState<NeonUsagePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; hint: string } | null>(null);

  const load = useCallback(async (fresh = false) => {
    setLoading(true);
    try {
      const res = await fetchNeonUsage(fresh);
      setData(res);
      setError(null);
    } catch (err) {
      const e = err as RequestError;
      setError({ message: e.message, hint: e.hint });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load(false);

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void load(false);
    }, 30_000);

    const onVisibility = () => {
      if (!document.hidden) void load(false);
    };
    window.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [active, load]);

  if (error && !data) {
    return (
      <div className="vault-wrap">
        <Notice kind="bad" title={error.message} body={error.hint} />
        <button type="button" className="retry" onClick={() => void load(true)}>
          try again
        </button>
      </div>
    );
  }

  if (!data && loading) {
    return (
      <div className="vault-wrap">
        <p className="dim sync-note">reading Neon compute hours across orgs…</p>
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="vault-wrap">
      <div className="vault-head">
        <span className="wf-ico"><NeonIcon /></span>
        <div className="vault-title-group">
          <div className="vault-title-row">
            <h2 className="vault-title">Neon Fleet</h2>
            <button
              type="button"
              className="refresh-btn"
              title="Refresh compute-hours directly from Neon Console API"
              onClick={() => void load(true)}
              disabled={loading}
            >
              <RefreshIcon spinning={loading} />
              <span>{loading ? 'syncing…' : 'refresh'}</span>
            </button>
            <LastUpdatedBadge checkedAt={data.checkedAt} loading={loading} ttlMs={300_000} />
          </div>
          <p className="vault-sub">
            100 CU-hours per project monthly quota · period-bounded consumption · neon console API
          </p>
        </div>
      </div>

      {error && (
        <div style={{ margin: '8px 0' }}>
          <Notice kind="warn" title={error.message} body={`${error.hint} (retaining cached fleet data)`} />
        </div>
      )}

      {data.vaultLocked ? (
        <div className="notice" style={{ borderColor: 'var(--amber)' }}>
          <div className="notice-mark" style={{ borderColor: 'var(--amber)' }}>
            <div className="notice-pulse" style={{ borderColor: 'var(--amber)' }} />
          </div>
          <div className="notice-text">
            <h3 className="notice-title" style={{ color: 'var(--amber)' }}>Vault Locked</h3>
            <p className="notice-body">
              Neon API keys are securely stored in your Bitwarden vault. Please unlock the vault from the Vault tab to inspect live CU-hours usage.
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className="vault-facts">
            <div className="vault-fact">
              <span className="vault-fact-label">Accounts</span>
              <span className="vault-fact-value">{data.totalAccounts}</span>
            </div>
            <div className="vault-fact">
              <span className="vault-fact-label">Organizations</span>
              <span className="vault-fact-value">{data.totalOrgs}</span>
            </div>
            <div className="vault-fact">
              <span className="vault-fact-label">Projects</span>
              <span className="vault-fact-value">{data.totalProjects}</span>
            </div>
            <div className="vault-fact">
              <span className="vault-fact-label">CU-Hours Used</span>
              <span className="vault-fact-value">
                <span style={{ color: 'var(--accent)' }}>{data.totalCuHoursUsed}</span>
                <span className="dim"> CU-h ({data.totalCuHoursLeft} CU-h left)</span>
              </span>
            </div>
          </div>

          <div className="accounts-table-wrap" style={{ marginTop: '16px' }}>
            <table className="accounts-table">
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Projects</th>
                  <th>Plan</th>
                  <th>CU-Hours Used (100 CU-h)</th>
                  <th>Active Time</th>
                  <th>Storage</th>
                  <th>Quota Reset</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {data.orgs.map((o, idx) => {
                  const pct = o.pct ?? 0;
                  const barTone = pct >= 85 ? 'var(--bad)' : pct >= 70 ? 'var(--amber)' : '#00e699';
                  const isOk = o.status === 'OK';
                  const isLow = o.status === 'LOW';

                  return (
                    <tr key={`${o.account}-${o.orgId}-${idx}`}>
                      <td className="mono font-sm">{o.account}</td>
                      <td>
                        <strong>{o.project || '(none)'}</strong>
                        {o.projectsCount > 1 && (
                          <span className="dim font-xs" style={{ marginLeft: '6px' }}>
                            ({o.projectsCount} projects)
                          </span>
                        )}
                      </td>
                      <td className="font-xs dim">{o.plan}</td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '140px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px' }}>
                            <span>{o.cuHoursUsed} CU-h</span>
                            <span className="dim">{o.pct}%</span>
                          </div>
                          <div
                            style={{
                              height: '6px',
                              background: 'rgba(255, 255, 255, 0.08)',
                              borderRadius: '3px',
                              overflow: 'hidden',
                            }}
                          >
                            <div
                              style={{
                                height: '100%',
                                width: `${Math.min(100, Math.max(0, pct))}%`,
                                background: barTone,
                                borderRadius: '3px',
                                transition: 'width 0.3s ease',
                              }}
                            />
                          </div>
                        </div>
                      </td>
                      <td className="mono font-sm">{o.activeHours} h</td>
                      <td className="mono font-sm">{o.storageMb} MB</td>
                      <td className="font-xs dim">
                        {o.quotaReset && o.quotaReset !== '-'
                          ? new Date(o.quotaReset).toLocaleDateString()
                          : '—'}
                      </td>
                      <td>
                        <span
                          className={cx(
                            'sync-chip',
                            isOk ? 'is-live' : isLow ? 'is-blind' : 'is-gone',
                          )}
                        >
                          {o.status}
                        </span>
                      </td>
                      <td>
                        {o.projectId && o.projectId !== '-' ? (
                          <a
                            href={`https://console.neon.tech/app/projects/${o.projectId}`}
                            target="_blank"
                            rel="noreferrer"
                            className="btn-link"
                            style={{ fontSize: '11px', textDecoration: 'none', color: '#00e699' }}
                          >
                            console ↗
                          </a>
                        ) : (
                          <span className="dim">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
