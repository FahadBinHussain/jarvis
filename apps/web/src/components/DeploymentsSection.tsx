import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  fetchRenderUsage,
  fetchVercelUsage,
  RequestError,
  type RenderServiceRow,
  type RenderUsagePayload,
  type VercelProjectRow,
  type VercelUsagePayload,
} from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { RefreshIcon, RenderIcon, VercelIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

interface VercelAccountGroup {
  account: string;
  team: string;
  teamId: string;
  plan: string;
  status: string;
  softBlock: string;
  prodDeploy30d: number;
  projects: VercelProjectRow[];
  blockedProjects: VercelProjectRow[];
}

function formatRuntime(raw: string): string {
  if (!raw || raw === '-') return '—';
  try {
    const parsed = JSON.parse(raw);
    if (parsed.nodejs) return `Node.js (${parsed.nodejs})`;
    if (parsed.provided) return `Custom (${parsed.provided})`;
    return Object.entries(parsed)
      .map(([k, v]) => `${k}:${v}`)
      .join(', ');
  } catch {
    return raw;
  }
}

export function VercelSection({ active }: { active: boolean }): ReactNode {
  const [data, setData] = useState<VercelUsagePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; hint: string } | null>(null);

  const load = useCallback(async (fresh = false) => {
    setLoading(true);
    try {
      const res = await fetchVercelUsage(fresh);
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

    // Real-time polling every 10 seconds while active
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void load(false);
    }, 10_000);

    const onVisibility = () => {
      if (!document.hidden) void load(true);
    };
    window.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [active, load]);

  const groups = useMemo<VercelAccountGroup[]>(() => {
    if (!data?.accounts || !data?.projects) return [];
    const projMap = new Map<string, VercelProjectRow[]>();
    for (const p of data.projects) {
      const key = `${p.account}::${p.team}`;
      const list = projMap.get(key) ?? [];
      list.push(p);
      projMap.set(key, list);
    }

    return data.accounts.map((acc) => {
      const key = `${acc.account}::${acc.team}`;
      const projs = projMap.get(key) ?? [];
      const blocked = projs.filter((p) => p.readyState === 'BLOCKED');
      return {
        account: acc.account,
        team: acc.team,
        teamId: acc.teamId,
        plan: acc.plan,
        status: acc.status,
        softBlock: acc.softBlock,
        prodDeploy30d: acc.prodDeploy30d,
        projects: projs,
        blockedProjects: blocked,
      };
    });
  }, [data?.accounts, data?.projects]);

  if (error) {
    return (
      <div className="vault-wrap">
        <Notice kind="bad" title={error.message} body={error.hint} />
        <button type="button" className="retry" onClick={() => void load(true)}>
          retry
        </button>
      </div>
    );
  }

  const isVaultLocked = data?.vaultLocked === true;

  return (
    <div className="vault-wrap" style={{ gap: '16px' }}>
      <div className="vault-head">
        <span className="wf-ico" style={{ width: '28px', height: '28px' }}>
          <VercelIcon />
        </span>
        <div className="vault-title-group">
          <div className="vault-title-row">
            <span className="vault-title">VERCEL FLEET</span>
            <span
              className="sync-chip is-live font-xs"
              style={{
                padding: '2px 8px',
                fontSize: '10px',
                fontWeight: 600,
                letterSpacing: '0.08em',
              }}
              title="Real-time automatic background polling active"
            >
              ● LIVE
            </span>
            <button
              type="button"
              className="refresh-btn"
              onClick={() => void load(true)}
              disabled={loading}
              title="Refresh Vercel usage live (?fresh=1)"
            >
              <RefreshIcon spinning={loading} />
              <span>refresh</span>
            </button>
            <LastUpdatedBadge checkedAt={data?.checkedAt} loading={loading} ttlMs={45_000} />
          </div>
          <span className="vault-sub">
            Hobby plan free allowances (100 GB transfer · 1M invocations · 4 CPU-h · 100 deploys/day) · Vercel REST API
          </span>
        </div>
      </div>

      {isVaultLocked && (
        <div
          className="vault-card"
          style={{
            borderLeft: '4px solid var(--accent-warn)',
            background: 'var(--panel-warn, rgba(234, 179, 8, 0.08))',
            padding: '14px 18px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, color: 'var(--accent-warn)' }}>
            <span>⚠ VAULT LOCKED</span>
          </div>
          <p style={{ marginTop: '6px', fontSize: '12px', color: 'var(--text-dim)', lineHeight: 1.5 }}>
            Vercel API tokens are securely stored in your Bitwarden vault. Please unlock the vault from the <strong>Vault</strong> tab to inspect live deployments.
          </p>
        </div>
      )}

      {data && !isVaultLocked && (
        <>
          <div
            style={{
              display: 'flex',
              gap: '12px',
              flexWrap: 'wrap',
              background: 'var(--panel)',
              border: '1px solid var(--line)',
              borderRadius: '8px',
              padding: '12px 16px',
            }}
          >
            <div className="metric-pill">
              <span className="dim">ACCOUNTS</span>
              <strong>{data.totalAccounts}</strong>
            </div>
            <div className="metric-pill">
              <span className="dim">TOTAL PROJECTS</span>
              <strong>{data.totalProjects}</strong>
            </div>
            <div className="metric-pill">
              <span className="dim">30D PROD DEPLOYS</span>
              <strong>{data.totalDeploys30d}</strong>
            </div>
            <div className="metric-pill">
              <span className="dim">BLOCKED PROJECTS</span>
              <strong style={{ color: data.blockedProjects > 0 ? 'var(--bad)' : 'var(--good)' }}>
                {data.blockedProjects}
              </strong>
            </div>
          </div>

          {data.blocked && data.blocked.length > 0 && (
            <div
              style={{
                background: 'rgba(239, 68, 68, 0.08)',
                border: '1px solid rgba(239, 68, 68, 0.25)',
                borderRadius: '8px',
                padding: '12px 16px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--bad)', fontWeight: 600, fontSize: '13px' }}>
                <span>⛔ {data.blocked.length} DEPLOYMENT(S) CURRENTLY BLOCKED</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {data.blocked.map((b) => (
                  <div
                    key={b.deployUid}
                    style={{
                      background: 'var(--panel)',
                      border: '1px solid var(--line)',
                      borderRadius: '6px',
                      padding: '8px 12px',
                      fontSize: '11px',
                      fontFamily: 'var(--mono)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                      <span style={{ fontWeight: 600, color: 'var(--bad)' }}>
                        {b.project} ({b.team})
                      </span>
                      <span className="dim">{b.blockedAt}</span>
                    </div>
                    <div style={{ marginTop: '3px', color: 'var(--text-dim)' }}>
                      <strong>Code:</strong> {b.blockCode} · <strong>Author:</strong> {b.commitAuthor}
                    </div>
                    <div style={{ marginTop: '2px', color: 'var(--text-dim)' }}>
                      {b.reason}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {groups.map((group) => {
              const hasBlocked = group.blockedProjects.length > 0;
              return (
                <div
                  key={`${group.account}::${group.team}`}
                  className={cx('sync-group-card', hasBlocked && 'is-warning')}
                  style={{
                    borderLeftColor: hasBlocked ? 'var(--bad)' : 'var(--line-2)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '8px',
                      borderBottom: '1px solid var(--line)',
                      paddingBottom: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <span style={{ fontWeight: 600, fontSize: '13px' }}>{group.account}</span>
                      <span className="dim" style={{ fontSize: '12px' }}>
                        ({group.team})
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '12px', alignItems: 'center', fontSize: '11px' }}>
                      <span className="dim">plan: <strong style={{ color: 'var(--text)' }}>{group.plan}</strong></span>
                      <span className="dim">status: <strong style={{ color: 'var(--text)' }}>{group.status}</strong></span>
                      <span className="dim">30d deploys: <strong style={{ color: 'var(--text)' }}>{group.prodDeploy30d}</strong></span>
                      <span
                        className={cx(
                          'sync-chip',
                          hasBlocked ? 'is-gone' : 'is-live',
                        )}
                      >
                        {group.projects.length} project(s)
                      </span>
                    </div>
                  </div>

                  <div style={{ overflowX: 'auto' }}>
                    <table className="vault-table" style={{ width: '100%', fontSize: '12px' }}>
                      <thead>
                        <tr>
                          <th>PROJECT</th>
                          <th>READY STATE</th>
                          <th>RUNTIME</th>
                          <th>DOMAINS</th>
                          <th>REPO</th>
                          <th>LAST PROD DEPLOY</th>
                          <th>LINK</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.projects.length === 0 ? (
                          <tr>
                            <td colSpan={7} className="dim" style={{ textAlign: 'center', padding: '12px' }}>
                              No projects under this team.
                            </td>
                          </tr>
                        ) : (
                          group.projects.map((p) => {
                            const isReady = p.readyState === 'READY';
                            const isBlocked = p.readyState === 'BLOCKED';
                            const isBuilding = ['BUILDING', 'INITIALIZING', 'ANALYZING', 'QUEUED', 'DEPLOYING'].includes(p.readyState);
                            const isError = ['ERROR', 'CANCELED'].includes(p.readyState);
                            const firstDomain = p.domains && p.domains !== '-' ? p.domains.split(';')[0] : null;

                            return (
                              <tr key={p.projectId || p.project}>
                                <td style={{ fontWeight: 500 }}>
                                  {p.project}
                                </td>
                                <td>
                                  <span
                                    className={cx(
                                      'sync-chip',
                                      isReady && 'is-live',
                                      isBlocked && 'is-gone',
                                      isBuilding && 'is-waiting',
                                      isError && 'is-gone',
                                      !isReady && !isBlocked && !isBuilding && !isError && 'is-blind',
                                    )}
                                  >
                                    {isBuilding ? `⚡ ${p.readyState}` : p.readyState}
                                  </span>
                                </td>
                                <td className="font-xs dim mono">{formatRuntime(p.runtime)}</td>
                                <td className="font-xs mono">
                                  {firstDomain ? (
                                    <a
                                      href={`https://${firstDomain}`}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="btn-link"
                                      style={{ color: '#0070f3', textDecoration: 'none' }}
                                    >
                                      {firstDomain} ↗
                                    </a>
                                  ) : (
                                    <span className="dim">—</span>
                                  )}
                                </td>
                                <td className="font-xs dim mono">
                                  {p.repo && p.repo !== '-' ? (
                                    <a
                                      href={`https://github.com/${p.repo}`}
                                      target="_blank"
                                      rel="noreferrer"
                                      style={{ color: 'var(--text-dim)', textDecoration: 'none' }}
                                    >
                                      {p.repo} ↗
                                    </a>
                                  ) : (
                                    '—'
                                  )}
                                </td>
                                <td className="font-xs dim mono">{p.lastProdDeploy}</td>
                                <td>
                                  <a
                                    href={`https://vercel.com/${group.team.toLowerCase().replace(/[^a-z0-9]+/g, '-')}/${p.project}`}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="btn-link"
                                    style={{ fontSize: '11px', textDecoration: 'none', color: '#0070f3' }}
                                  >
                                    console ↗
                                  </a>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

interface RenderAccountGroup {
  account: string;
  ownerName: string;
  services: RenderServiceRow[];
  liveCount: number;
  suspendedCount: number;
}

export function RenderSection({ active }: { active: boolean }): ReactNode {
  const [data, setData] = useState<RenderUsagePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; hint: string } | null>(null);

  const load = useCallback(async (fresh = false) => {
    setLoading(true);
    try {
      const res = await fetchRenderUsage(fresh);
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

    // Real-time polling every 10 seconds while active
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void load(false);
    }, 10_000);

    const onVisibility = () => {
      if (!document.hidden) void load(true);
    };
    window.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [active, load]);

  const groups = useMemo<RenderAccountGroup[]>(() => {
    if (!data?.services) return [];
    const map = new Map<string, RenderServiceRow[]>();
    for (const s of data.services) {
      const list = map.get(s.account) ?? [];
      list.push(s);
      map.set(s.account, list);
    }

    return Array.from(map.entries()).map(([account, services]) => {
      const realServices = services.filter((s) => s.service !== '(none)');
      const liveCount = realServices.filter((s) => s.status === 'live').length;
      const suspendedCount = realServices.filter((s) => s.status === 'suspended').length;
      const ownerName = services[0]?.ownerName ?? '-';

      return {
        account,
        ownerName,
        services: realServices,
        liveCount,
        suspendedCount,
      };
    });
  }, [data?.services]);

  if (error) {
    return (
      <div className="vault-wrap">
        <Notice kind="bad" title={error.message} body={error.hint} />
        <button type="button" className="retry" onClick={() => void load(true)}>
          retry
        </button>
      </div>
    );
  }

  const isVaultLocked = data?.vaultLocked === true;

  return (
    <div className="vault-wrap" style={{ gap: '16px' }}>
      <div className="vault-head">
        <span className="wf-ico" style={{ width: '28px', height: '28px' }}>
          <RenderIcon />
        </span>
        <div className="vault-title-group">
          <div className="vault-title-row">
            <span className="vault-title">RENDER FLEET</span>
            <span
              className="sync-chip is-live font-xs"
              style={{
                padding: '2px 8px',
                fontSize: '10px',
                fontWeight: 600,
                letterSpacing: '0.08em',
              }}
              title="Real-time automatic background polling active"
            >
              ● LIVE
            </span>
            <button
              type="button"
              className="refresh-btn"
              onClick={() => void load(true)}
              disabled={loading}
              title="Refresh Render services live (?fresh=1)"
            >
              <RefreshIcon spinning={loading} />
              <span>refresh</span>
            </button>
            <LastUpdatedBadge checkedAt={data?.checkedAt} loading={loading} ttlMs={45_000} />
          </div>
          <span className="vault-sub">
            Individual free web services across registered accounts · Render REST API
          </span>
        </div>
      </div>

      {isVaultLocked && (
        <div
          className="vault-card"
          style={{
            borderLeft: '4px solid var(--accent-warn)',
            background: 'var(--panel-warn, rgba(234, 179, 8, 0.08))',
            padding: '14px 18px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, color: 'var(--accent-warn)' }}>
            <span>⚠ VAULT LOCKED</span>
          </div>
          <p style={{ marginTop: '6px', fontSize: '12px', color: 'var(--text-dim)', lineHeight: 1.5 }}>
            Render API keys are securely stored in your Bitwarden vault. Please unlock the vault from the <strong>Vault</strong> tab to inspect live services.
          </p>
        </div>
      )}

      {data && !isVaultLocked && (
        <>
          <div
            style={{
              display: 'flex',
              gap: '12px',
              flexWrap: 'wrap',
              background: 'var(--panel)',
              border: '1px solid var(--line)',
              borderRadius: '8px',
              padding: '12px 16px',
            }}
          >
            <div className="metric-pill">
              <span className="dim">ACCOUNTS</span>
              <strong>{data.totalAccounts}</strong>
            </div>
            <div className="metric-pill">
              <span className="dim">TOTAL SERVICES</span>
              <strong>{data.totalServices}</strong>
            </div>
            <div className="metric-pill">
              <span className="dim">LIVE SERVICES</span>
              <strong style={{ color: 'var(--good)' }}>{data.liveServices}</strong>
            </div>
            <div className="metric-pill">
              <span className="dim">SUSPENDED</span>
              <strong style={{ color: data.suspendedServices > 0 ? 'var(--bad)' : 'var(--text-dim)' }}>
                {data.suspendedServices}
              </strong>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {groups.map((group) => {
              return (
                <div key={group.account} className="sync-group-card">
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '8px',
                      borderBottom: '1px solid var(--line)',
                      paddingBottom: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <span style={{ fontWeight: 600, fontSize: '13px' }}>{group.account}</span>
                      <span className="dim" style={{ fontSize: '12px' }}>
                        ({group.ownerName})
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '12px', alignItems: 'center', fontSize: '11px' }}>
                      <span className="dim">live: <strong style={{ color: 'var(--good)' }}>{group.liveCount}</strong></span>
                      <span className="dim">suspended: <strong style={{ color: group.suspendedCount > 0 ? 'var(--bad)' : 'var(--text-dim)' }}>{group.suspendedCount}</strong></span>
                      <span className="sync-chip is-live">
                        {group.services.length} service(s)
                      </span>
                    </div>
                  </div>

                  <div style={{ overflowX: 'auto' }}>
                    <table className="vault-table" style={{ width: '100%', fontSize: '12px' }}>
                      <thead>
                        <tr>
                          <th>SERVICE</th>
                          <th>TYPE</th>
                          <th>STATUS</th>
                          <th>REPO</th>
                          <th>BRANCH</th>
                          <th>REGION</th>
                          <th>PLAN</th>
                          <th>LAST DEPLOY</th>
                          <th>LINK</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.services.length === 0 ? (
                          <tr>
                            <td colSpan={9} className="dim" style={{ textAlign: 'center', padding: '12px' }}>
                              No active services under this account.
                            </td>
                          </tr>
                        ) : (
                          group.services.map((s) => {
                            const isLive = s.status === 'live';
                            const isSuspended = s.status === 'suspended';
                            const isBuilding = ['building', 'deploying', 'in_progress', 'update_in_progress'].includes(s.status.toLowerCase());
                            const isError = ['build_failed', 'failed', 'canceled'].includes(s.status.toLowerCase());

                            return (
                              <tr key={s.serviceId || s.service}>
                                <td style={{ fontWeight: 500 }}>
                                  {s.service}
                                </td>
                                <td className="font-xs dim mono">{s.type}</td>
                                <td>
                                  <span
                                    className={cx(
                                      'sync-chip',
                                      isLive && 'is-live',
                                      isSuspended && 'is-gone',
                                      isBuilding && 'is-waiting',
                                      isError && 'is-gone',
                                      !isLive && !isSuspended && !isBuilding && !isError && 'is-blind',
                                    )}
                                  >
                                    {isBuilding ? `⚡ ${s.status}` : s.status}
                                  </span>
                                </td>
                                <td className="font-xs dim mono">
                                  {s.repo && s.repo !== '-' ? (
                                    <a
                                      href={`https://github.com/${s.repo}`}
                                      target="_blank"
                                      rel="noreferrer"
                                      style={{ color: 'var(--text-dim)', textDecoration: 'none' }}
                                    >
                                      {s.repo} ↗
                                    </a>
                                  ) : (
                                    '—'
                                  )}
                                </td>
                                <td className="font-xs dim mono">{s.branch}</td>
                                <td className="font-xs dim mono">{s.region}</td>
                                <td className="font-xs dim mono">{s.plan}</td>
                                <td className="font-xs dim mono">{s.lastDeploy}</td>
                                <td>
                                  {s.serviceId && s.serviceId !== '-' ? (
                                    <a
                                      href={`https://dashboard.render.com/web/${s.serviceId}`}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="btn-link"
                                      style={{ fontSize: '11px', textDecoration: 'none', color: '#46e3b7' }}
                                    >
                                      dashboard ↗
                                    </a>
                                  ) : (
                                    <span className="dim">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
