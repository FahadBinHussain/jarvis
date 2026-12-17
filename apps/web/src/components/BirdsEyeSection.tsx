import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import {
  fetchProtonHistory,
  fetchVaultStatus,
  type ProtonHistoryPayload,
  type VaultPayload,
} from '../api';
import { cx } from '../cx';
import { useLiveSync } from '../hooks/useLiveSync';
import { BirdsEyeIcon } from './icons';

interface BirdsEyeSectionProps {
  active: boolean;
  sections?: readonly SectionDescriptor[];
  onNavigate?: (sectionId: string) => void;
}

export default function BirdsEyeSection({
  active,
  sections = [],
  onNavigate,
}: BirdsEyeSectionProps): ReactNode {
  // Vault State
  const [vault, setVault] = useState<VaultPayload | null>(null);
  const [vaultError, setVaultError] = useState<string | null>(null);

  // Proton State
  const [proton, setProton] = useState<ProtonHistoryPayload | null>(null);
  const [protonError, setProtonError] = useState<string | null>(null);

  // Load all overview data in parallel
  const loadOverview = useCallback(async (): Promise<void> => {
    setVaultError(null);
    setProtonError(null);

    await Promise.allSettled([
      // 1. Vault Status
      (async () => {
        try {
          const v = await fetchVaultStatus();
          setVault(v);
        } catch (err) {
          setVaultError((err as Error).message);
        }
      })(),

      // 2. Proton History
      (async () => {
        try {
          const p = await fetchProtonHistory();
          setProton(p);
        } catch (err) {
          setProtonError((err as Error).message);
        }
      })(),
    ]);
  }, []);

  useLiveSync(
    ['vault', 'proton', 'health'],
    () => {
      if (active) void loadOverview();
    },
    20_000,
  );

  useEffect(() => {
    if (!active) return;
    void loadOverview();
  }, [active, loadOverview]);

  // System Services Health
  const downSections = sections.filter((s) => !s.health?.up);
  const upCount = sections.length - downSections.length;

  return (
    <div className="birdseye-shell">
      {/* Top Banner & Refresh */}
      <header className="birdseye-head">
        <div className="birdseye-title-group">
          <span className="birdseye-icon-badge">
            <BirdsEyeIcon />
          </span>
          <div>
            <h1 className="birdseye-title">Dashboard</h1>
            <p className="birdseye-subtitle">
              High-priority actions &amp; real-time ecosystem command center
            </p>
          </div>
        </div>

        <div className="birdseye-actions">
        </div>
      </header>

      {/* Down Services Alert (if any down) */}
      {downSections.length > 0 && (
        <div className="birdseye-alert-banner" role="alert">
          <span className="birdseye-alert-title">
            ⚠️ {downSections.length} of {sections.length} services currently degraded:
          </span>
          <div className="birdseye-alert-list">
            {downSections.map((s) => (
              <button
                key={s.id}
                type="button"
                className="birdseye-tag is-down"
                onClick={() => onNavigate?.(s.id)}
                title={`Jump to ${s.label}: ${s.health.detail}`}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* QUICK VITALS & ECOSYSTEM CARDS */}
      <div className="birdseye-grid-vitals">
        {/* Bitwarden Vault Status */}
        <div className="birdseye-card">
          <div className="birdseye-card-header">
            <h3 className="birdseye-card-title">Bitwarden Vault</h3>
            <button
              type="button"
              className="btn-jump"
              onClick={() => onNavigate?.('vault')}
            >
              open vault ↗
            </button>
          </div>
          {vaultError ? (
            <div className="birdseye-vitals-err">{vaultError}</div>
          ) : vault ? (
            <div className="birdseye-vitals-content">
              <div className="vitals-row">
                <span className="vitals-k">CLI State</span>
                <span className={cx('vitals-v-badge', vault.state === 'unlocked' ? 'is-up' : 'is-warn')}>
                  {vault.state}
                </span>
              </div>
              <div className="vitals-row">
                <span className="vitals-k">Session TTL</span>
                <span className="vitals-v">
                  {vault.session.expiresInSeconds && vault.session.expiresInSeconds > 0
                    ? `${Math.round(vault.session.expiresInSeconds / 60)} min`
                    : 'none / locked'}
                </span>
              </div>
              <div className="vitals-row">
                <span className="vitals-k">User</span>
                <span className="vitals-v dim">{vault.account.email ?? 'not signed in'}</span>
              </div>
            </div>
          ) : (
            <div className="dim">checking vault…</div>
          )}
        </div>

        {/* Proton VPN Status */}
        <div className="birdseye-card">
          <div className="birdseye-card-header">
            <h3 className="birdseye-card-title">Proton VPN</h3>
            <button
              type="button"
              className="btn-jump"
              onClick={() => onNavigate?.('proton')}
            >
              open proton ↗
            </button>
          </div>
          {protonError ? (
            <div className="birdseye-vitals-err">{protonError}</div>
          ) : proton && proton.sessions.length > 0 && proton.sessions[0] ? (
            <div className="birdseye-vitals-content">
              <div className="vitals-row">
                <span className="vitals-k">Latest Server</span>
                <span className="vitals-v-badge is-up">
                  {proton.sessions[0].server} {proton.sessions[0].target ? `(${proton.sessions[0].target})` : ''}
                </span>
              </div>
              <div className="vitals-row">
                <span className="vitals-k">Connected At</span>
                <span className="vitals-v">{proton.sessions[0].connectedAt}</span>
              </div>
              <div className="vitals-row">
                <span className="vitals-k">Recorded</span>
                <span className="vitals-v dim">{proton.sessions.length} sessions logged</span>
              </div>
            </div>
          ) : (
            <div className="dim">no sessions or client log unavailable</div>
          )}
        </div>

        {/* Mail Status */}
        <div className="birdseye-card">
          <div className="birdseye-card-header">
            <h3 className="birdseye-card-title">Mail Feeds</h3>
            <button
              type="button"
              className="btn-jump"
              onClick={() => onNavigate?.('mail')}
            >
              open mail ↗
            </button>
          </div>
          <div className="birdseye-vitals-content">
            <div className="vitals-row">
              <span className="vitals-k">Gmail</span>
              <span className="vitals-v">OAuth2 + Stars + Threads</span>
            </div>
            <div className="vitals-row">
              <span className="vitals-k">Outlook</span>
              <span className="vitals-v">Microsoft Graph API</span>
            </div>
            <div className="vitals-row">
              <span className="vitals-k">Navigation</span>
              <span className="vitals-v dim">Unified multi-provider view</span>
            </div>
          </div>
        </div>

        {/* Overall Ecosystem Services */}
        <div className="birdseye-card">
          <div className="birdseye-card-header">
            <h3 className="birdseye-card-title">Ecosystem Health</h3>
            <span className="vitals-badge-overall">
              {upCount}/{sections.length} online
            </span>
          </div>
          <div className="birdseye-vitals-content">
            <div className="vitals-row">
              <span className="vitals-k">All Services</span>
              <span className={cx('vitals-v-badge', downSections.length === 0 ? 'is-up' : 'is-warn')}>
                {downSections.length === 0 ? 'All Systems Operational' : `${downSections.length} Degraded`}
              </span>
            </div>
            <div className="vitals-chips-list">
              {sections.slice(0, 8).map((sec) => (
                <button
                  key={sec.id}
                  type="button"
                  className={cx('vital-chip', sec.health?.up ? 'is-up' : 'is-down')}
                  onClick={() => onNavigate?.(sec.id)}
                  title={`${sec.label}: ${sec.health?.detail ?? ''}`}
                >
                  <span className="chip-dot" />
                  <span>{sec.label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
