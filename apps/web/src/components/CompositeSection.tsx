import { useEffect, useState, type ReactNode } from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import { cx } from '../cx';
import { readPosition, subtabKey, writePosition } from '../persist';
import AudioHistory from './AudioHistory';
import AdcodeAccounts from './AdcodeAccounts';
import EmbedSection from './EmbedSection';
import GithubProject from './GithubProject';
import MailSection from './MailSection';
import MailsSection from './MailsSection';
import MinimaxAccounts from './MinimaxAccounts';
import TraeAccounts from './TraeAccounts';
import AntigravityAccounts from './AntigravityAccounts';
import FreebuffAccounts from './FreebuffAccounts';
import ChatgptAccounts from './ChatgptAccounts';
import MuseAccounts from './MuseAccounts';
import FacebookAccounts from './FacebookAccounts';
import QoderAccounts from './QoderAccounts';
import WorkBuddyAccounts from './WorkBuddyAccounts';
import { NeonSection, SupabaseSection } from './DatabasesSection';
import { RenderSection, VercelSection } from './DeploymentsSection';
import { renderSectionIcon } from './icons';
import LogPanel from './LogPanel';
import MailsOverviewSection from './MailsOverviewSection';
import PulseSection from './PulseSection';
import ApiKeysSection from './ApiKeysSection';

/**
 * A composite section: several related services behind ONE tab.
 *
 * The strip stays short, but each child keeps its own address, proxy path and
 * health signal -- so a dead workflow still goes red instead of hiding behind
 * a tab that reads "up". Nothing here decides what a workflow is: the manifest
 * does, and this only renders what the api reports.
 *
 * One child is shown at a time and the others are hidden rather than unmounted,
 * so switching back never refetches a gate's backlog. (The AI Studio quizzes
 * poll /state every 2s and open at a few hundred kb.)
 *
 * Most children are framed (an address) or reported (a state file, via
 * StatusPanel). A child whose panel is verbs rather than a readout -- the mail
 * inboxes, the account pool's minimax code tab -- brings its own component and
 * is picked by id here, because a switch button is not something a generic
 * status report can render.
 *
 * A child that declares `logs` is SPLIT in two: its workflow on the left, its
 * live log tail on the right (the file is config, SECTION_<ID>_LOG). A child
 * without the flag stays full width -- the split is manifest intent, never a
 * guess about whether a backend happens to have a log.
 */
export default function CompositeSection({
  section,
  active = true,
}: {
  section: SectionDescriptor;
  active?: boolean;
}): ReactNode {
  const kids = section.children;
  // per-parent key, restored at mount (a reload keeps gmail on gmail and
  // outlook on outlook). the effect below validates against the live kids.
  const [activeId, setActiveId] = useState<string | null>(() => readPosition(subtabKey(section.id)));
  const [mounted, setMounted] = useState<string[]>([]);
  // per-child reload counter. the frame is keyed on it, so bumping one child
  // reloads that frame only and leaves the others mounted.
  const [reloads, setReloads] = useState<Record<string, number>>({});

  // land on the workflow that is actually waiting for a human, so the tab opens
  // on work rather than on an empty gate.
  useEffect(() => {
    if (kids.length === 0) return;
    if (activeId && kids.some((k) => k.id === activeId)) return;
    const waiting = kids.find((k) => k.kind === 'embed' && (k.health.pending ?? 0) > 0);
    setActiveId((waiting ?? kids[0])?.id ?? null);
  }, [kids, activeId]);

  useEffect(() => {
    if (!activeId) return;
    setMounted((prev) => (prev.includes(activeId) ? prev : [...prev, activeId]));
  }, [activeId]);

  // same rule as the section tab: the settled selection (restored, default, or
  // corrected stale id) is what the next reload reads back.
  useEffect(() => {
    if (activeId) writePosition(subtabKey(section.id), activeId);
  }, [activeId, section.id]);

  if (kids.length === 0) {
    return (
      <div className="native-missing">
        <p>
          <strong>{section.label}</strong> is declared composite but the manifest gives it no children.
        </p>
        <p className="dim">
          add its workflows with <code>parent: '{section.id}'</code> in packages/contracts/src/manifest.ts.
        </p>
      </div>
    );
  }

  const activeKid = kids.find((kid) => kid.id === activeId);

  return (
    <>
      {/* ONE strip above the frame, not two: the child's own frame-bar is
          suppressed (bare) and its reload lives here, at the end of the row.
          the chip strip is the only chrome this level needs, and stacking a
          second row under it cost the mail 32px of height for a printed mount
          path. the path is still on the button's title. */}
      <div className="wf-bar">
        <div className="wf-tabs" role="tablist" aria-label={`${section.label} workflows`}>
          {kids.map((kid) => {
            const active = kid.id === activeId;
            const pending = kid.health.pending;
            return (
              <button
                key={kid.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={cx('wf-chip', active && 'is-active', !kid.health.up && 'is-down')}
                onClick={() => setActiveId(kid.id)}
                title={kid.health.detail}
              >
                <span className="wf-ico">{renderSectionIcon(kid.id)}</span>
                <span className="wf-label">{kid.label}</span>
                {pending !== undefined && pending > 0 && <span className="wf-count">{pending}</span>}
                <span className={cx('dot', kid.health.up ? 'is-up' : 'is-down')} aria-hidden="true" />
                <span className="sr-only">{kid.health.up ? 'up' : 'down'}</span>
              </button>
            );
          })}
        </div>
        {activeKid?.embedPath && (
          <button
            type="button"
            className="frame-reload wf-reload"
            title={`reload ${activeKid.embedPath}`}
            onClick={() =>
              setReloads((prev) => ({ ...prev, [activeKid.id]: (prev[activeKid.id] ?? 0) + 1 }))
            }
          >
            reload
          </button>
        )}
      </div>

      {kids
        .filter((kid) => mounted.includes(kid.id))
        .map((kid) => (
          <div className="pane" key={kid.id} hidden={kid.id !== activeId}>
            {/* no per-child notice on purpose: the tab-level banner already
                names every down workflow, and the chip itself is red. a frame
                whose backend is gone renders the proxy's own error page, which
                is louder than a second copy of the same sentence. */}
            <div className={kid.logs ? 'split' : 'split split-solo'}>
              <div className="split-main">
                {kid.id === 'mails-inbox' ? (
                  // the ported mails tab (phase 2): the unified inbox, read
                  // from the engine through apps/api/src/mail.ts. NOT the
                  // mail-* branch below -- that one renders the dead
                  // MailSection (retired 8787 backend).
                  <MailsSection />
                ) : kid.id === 'mails-overview' ? (
                  // overview: the 3d account starfield + watch states + enroll
                  // buttons, over the mail agent's GET /api/mail/accounts.
                  <MailsOverviewSection active={active && kid.id === activeId} />
                ) : kid.id === 'mails-pulse' ? (
                  // pulse: the grafana cloud embed, via GET /api/pulse/config.
                  <PulseSection active={active && kid.id === activeId} />
                ) : kid.id === 'mails-apikeys' ? (
                  // api keys: the session key list + create/revoke, over
                  // /api/apikeys; the /api/v1 machine api has no ui.
                  <ApiKeysSection active={active && kid.id === activeId} />
                ) : kid.id.startsWith('mail-') ? (
                  <MailSection section={kid} reloadKey={reloads[kid.id] ?? 0} active={active && kid.id === activeId} />
                ) : kid.id.startsWith('github-') ? (
                  // a github project: the api probes the project's own health
                  // endpoint and reads its watchdog's report. generic on
                  // purpose -- the next project needs no new panel.
                  <GithubProject project={kid.id.replace(/^github-/, '')} active={active && kid.id === activeId} />
                ) : kid.embedPath ? (
                  <EmbedSection section={kid} bare frameKey={reloads[kid.id] ?? 0} />
                ) : kid.id === 'minimax-code' ? (
                  // the account pool's own panel: like mail, it is not a generic
                  // status report -- switching accounts is a pressed verb, so the
                  // child ships the UI that presses it.
                  <MinimaxAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'adcode' ? (
                  // same contract as minimax-code: the helper owns the file swap
                  // and the Firebase identity, this panel presses its verbs.
                  <AdcodeAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'trae' ? (
                  // same contract again: the helper owns the one token file and
                  // the offline uid decode, this panel presses its verbs. it also
                  // states the hazard out loud -- a switch closes Trae, so opening
                  // this panel inside Trae means the switch closes the window.
                  <TraeAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'antigravity' ? (
                  // same contract once more: the helper owns the one credential
                  // in the windows credential manager and the files that travel
                  // with it, this panel presses its verbs. the hazard is the
                  // same shape -- a switch closes Antigravity.
                  <AntigravityAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'freebuff' ? (
                  // same contract once more: the helper owns the sign-in in
                  // freebuff's own secure store (and the cli's copy of it) and
                  // the app's allowance api, this panel presses its verbs. the
                  // hazard is the same shape -- a switch closes Freebuff.
                  <FreebuffAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'chatgpt' ? (
                  // same contract once more: the helper owns the plaintext
                  // auth.json at ~/.codex/auth.json, the id_token identity
                  // claim and the allowance endpoint, this panel presses its
                  // verbs. the hazard is the same shape -- a switch closes the
                  // ChatGPT app.
                  <ChatgptAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'muse' ? (
                  // same contract once more: the helper owns the cookie
                  // snapshots (DPAPI-encrypted, outside the repo) and the
                  // CDP replay that turns one into the other. the hazard is a
                  // different shape: the Muse tab in the operator's real Edge
                  // IS the thing being switched, so it reloads while they
                  // watch -- no tab is focused, nothing is logged out.
                  <MuseAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'facebook' ? (
                  // same contract once more: the helper owns the cookie
                  // snapshots (DPAPI-encrypted, outside the repo) and the
                  // CDP replay that turns one into the other. the hazard is
                  // the same shape as muse's: the facebook tab in the
                  // operator's real Edge IS the thing being switched, so it
                  // reloads while they watch -- no tab is focused, nothing
                  // is logged out.
                  <FacebookAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'qoder' ? (
                  // qoder is a vs code fork, so the sign-in is a vs code secret
                  // in the state database and the ide holds that database open
                  // while it runs -- which is why a switch closes the ide. the
                  // hazard is the same shape as freebuff's.
                  <QoderAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'workbuddy' ? (
                  // workbuddy keeps one signed-in account in one sealed file and
                  // watches the folder it lives in, so a switch is a file swap
                  // with no restart -- and the live allowance is read through the
                  // running app, because the session token only exists there.
                  <WorkBuddyAccounts active={active && kid.id === activeId} />
                ) : kid.id === 'databases-supabase' ? (
                  <SupabaseSection active={active && kid.id === activeId} />
                ) : kid.id === 'databases-neon' ? (
                  <NeonSection active={active && kid.id === activeId} />
                ) : kid.id === 'deployments-vercel' ? (
                  <VercelSection active={active && kid.id === activeId} />
                ) : kid.id === 'deployments-render' ? (
                  <RenderSection active={active && kid.id === activeId} />
                ) : kid.id === 'aistudio-audio' ? (
                  // the audio workflow's only output IS the transcript, so its
                  // status panel is followed by the history of what it produced.
                  <StatusPanel
                    section={kid}
                    history={<AudioHistory active={active && kid.id === activeId} />}
                  />
                ) : (
                  <StatusPanel section={kid} />
                )}
              </div>
              {kid.logs && (
                <div className="split-side">
                  <LogPanel section={kid} active={active && kid.id === activeId} />
                </div>
              )}
            </div>
          </div>
        ))}
    </>
  );
}

/**
 * A status section has no server, so there is nothing to frame. Rather than
 * render an empty rectangle, it shows the api's own report verbatim -- the
 * same string that drives the red tab, which is the whole point of reading
 * state files instead of probing a port that does not exist.
 *
 * `history` is for the one workflow whose OUTPUT is readable data rather than
 * a queue count (audio: its transcripts). It renders under the report and owns
 * its own scrolling, so the report never scrolls away.
 */
function StatusPanel({
  section,
  history,
}: {
  section: SectionDescriptor;
  history?: ReactNode;
}): ReactNode {
  const pending = section.health.pending;
  return (
    <div className="status-wrap">
      <div className="status-panel">
        <div className="status-head">
          <span className="wf-ico">{renderSectionIcon(section.id)}</span>
          <span className="status-title">{section.label}</span>
          <span className="status-sub">no web ui -- read from this workflow's own state files</span>
        </div>
        <pre className="status-detail">{section.health.detail}</pre>
        {pending !== undefined && (
          <p className="status-pending">
            {pending > 0 ? `${pending} job${pending === 1 ? '' : 's'} waiting in the queue` : 'queue is empty'}
          </p>
        )}
      </div>
      {history}
    </div>
  );
}
