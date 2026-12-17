import { createReadStream } from 'node:fs';
import { appendFile, mkdir, open, readdir, readFile, rename, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

/**
 * The patch monitor: every vendor binary on this machine that carries a
 * hand-made byte patch, and whether that patch is still in the file.
 *
 * why this exists: a patch lives inside the vendor's own file, so the first
 * automatic app update rewrites it and the patch is simply gone -- no error, no
 * prompt, the app just stops doing the thing it was patched to do. this module
 * notices that by itself instead of waiting for someone to click a button that
 * has quietly vanished.
 *
 * how a verdict is reached -- one rule for every target: the patch is proven by
 * bytes in the live file. a marker present means the patch is live; a marker
 * absent means the file was replaced; the vendor's own pristine string being back
 * means the apply is mixed. nothing is inferred from versions, file dates or the
 * app's own claims, because all three can lie about a byte.
 *
 * Two consequences shape the code below:
 *  - the files are enormous (ai_agent.dll is 218 mb, MiniMax's app.asar is 353
 *    mb), so a scan must never slurp a whole archive -- and must not run at all
 *    unless the file actually changed. hence the (size, mtimeMs) fingerprint: a
 *    steady-state check is ONE stat per file, and bytes are re-read only on the
 *    poll after a vendor rewrite. that fingerprint is also what proves "the app
 *    updated", which is why it and its verdict are persisted -- an update that
 *    landed while the api was stopped must still be caught.
 *  - where the patch injects no literal because it replaces the whole file
 *    (sethc.exe IS cmd.exe, a fork build is a fork build), the check is sha256
 *    identity against the file it was copied from. every row therefore still
 *    rests on bytes; none of them rests on a guess.
 *
 * Paths are configuration (PATCH_<APP>_<SLOT> in apps/api/.env), never manifest
 * content: scoop's `current` junction, a content-hashed bundle name and a
 * per-user install dir all move without a code edit. the re-apply commands are
 * built from MONITOR_AUTOMATA_ROOT for the same reason.
 */

/** dir holding patches-state.json + patch-history.jsonl (the vault/minimax state dir). */
export const PATCH_STATE_ENV = 'PATCH_STATE';
/** the automata repo root, so a re-apply command names a real path on this machine. */
export const AUTOMATA_ROOT_ENV = 'MONITOR_AUTOMATA_ROOT';

const CHUNK_BYTES = 8 * 1024 * 1024;
/** how many drift rows the panel shows; the log file itself is never truncated. */
const HISTORY_LIMIT = 80;

export class PatchError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'PatchError';
  }
}

/** thrown by the glob resolver when the directory it was pointed at does not
 *  exist at all. its own type because "nothing at this path" has to be told
 *  apart from "the path is there but holds the wrong files" -- see classifyAbsent. */
class AbsentError extends PatchError {
  constructor(
    message: string,
    hint: string,
    /** the path that could not be found, which may be a directory. */
    readonly absent: string,
  ) {
    super(message, hint);
    this.name = 'AbsentError';
  }
}

// ---- verdicts ---------------------------------------------------------------

export type PatchVerdict =
  | 'live'
  /** a marker is gone: the vendor replaced the file underneath the patch. */
  | 'reverted'
  /** present-but-wrong: a count under its floor, or a pristine string that
   *  should have disappeared came back. a mixed state, never called healthy. */
  | 'partial'
  /** the env var is unset, so there is no path to look at. */
  | 'unconfigured'
  /** the target is gone from a folder that still stands: moved, renamed, or
   *  half-uninstalled underneath an install we still expect to watch. a blind
   *  spot under a live app, so it stays loud. */
  | 'missing'
  /** the file exists but cannot be read or parsed. */
  | 'unreadable'
  /** the folder that should hold the target is gone too, so the app simply is
   *  not installed here any more. nothing was overwritten and no patch was
   *  lost -- there is nothing left to watch -- which is a different finding and
   *  deliberately not one that turns the tab red. */
  | 'uninstalled';

/** the states that make the tab red. every registered target has a provable
 *  check, so a row here means a patch is gone, wrong, or unreachable -- never
 *  "this one we cannot look at". `uninstalled` is excluded on purpose: an app
 *  that is not on the machine did not lose anything, and shouting PATCH GONE at
 *  it sends the user hunting for a patch that is not there to find. */
const ATTENTION: readonly PatchVerdict[] = ['reverted', 'partial', 'unconfigured', 'missing', 'unreadable'];

/** lower rank = more urgent, so one bad slot decides an app: a live asar behind a
 *  re-enabled fuse is a dead install, not an average of the two. an app whose
 *  files are all simply not installed ranks below every real finding, so a
 *  reverted patch in one slot is never quieted by an absent binary in another. */
const VERDICT_RANK: readonly PatchVerdict[] = [
  'unreadable',
  'unconfigured',
  'missing',
  'reverted',
  'partial',
  'uninstalled',
  'live',
];

function worst(...verdicts: readonly PatchVerdict[]): PatchVerdict {
  let chosen: PatchVerdict = 'live';
  let chosenRank = VERDICT_RANK.length;
  for (const verdict of verdicts) {
    const rank = VERDICT_RANK.indexOf(verdict);
    if (rank !== -1 && rank < chosenRank) {
      chosenRank = rank;
      chosen = verdict;
    }
  }
  return chosen;
}

// ---- registry ---------------------------------------------------------------

/** one literal to count in one file, one fuse byte to read, or one whole file
 *  that has to be byte-identical to another.
 *
 *  `patch` is the name of OUR patch this sentinel proves -- one row per patch
 *  is what the reader sees, and the file breakdown hangs under it. `note` is
 *  the optional hint that tells two sentinels of the SAME patch apart. */
type Check =
  | { readonly kind: 'marker'; readonly patch: string; readonly note?: string; readonly needle: string; readonly min: number }
  | {
      /** the vendor's own pristine string -- it must be GONE. this is the half
       *  that catches a partial or mixed apply, which a marker count alone
       *  would happily read as healthy. */
      readonly kind: 'absent';
      readonly patch: string;
      readonly note?: string;
      readonly needle: string;
    }
  | { readonly kind: 'fuse'; readonly patch: string; readonly note?: string; readonly expectState: string }
  | {
      /** for patches that replace a file wholesale, so no injected literal
       *  exists: the only honest proof is that this file and the file it was
       *  copied from still hash the same. `otherEnv` names the env var holding
       *  the other path, so the pair stays configuration, not code. */
      readonly kind: 'identity';
      readonly patch: string;
      readonly note?: string;
      readonly otherEnv: string;
    };

/** one file a patch lives in. */
interface Slot {
  /** env var holding the path, named the way sectionEnvName() names section vars. */
  readonly env: string;
  readonly label: string;
  /** absent = the var holds a file path. present = the var holds a DIRECTORY
   *  containing exactly one file shaped `prefix*suffix`, because the vendor
   *  names that file by content hash and the name changes every release. */
  readonly glob?: { readonly prefix: string; readonly suffix: string };
  readonly checks: readonly Check[];
}

export interface PatchApp {
  readonly id: string;
  readonly label: string;
  /** one line: what the patch buys, for someone reading the tab cold. */
  readonly what: string;
  /** the command that puts it back, built from MONITOR_AUTOMATA_ROOT at check time. */
  readonly reapply: (root: string) => string;
  readonly slots: readonly Slot[];
}

/** a slot with no check would read green without ever looking at a byte, which
 *  is the one thing this module is not allowed to do. */
const fileSlot = (env: string, label: string, checks: readonly Check[]): Slot => {
  if (checks.length === 0) throw new PatchError(`slot ${env} has no checks`, 'give it a marker/absent/fuse/identity check, or drop the slot from the registry');
  return { env, label, checks };
};

/** the registry is read-only; typing each entry through PatchApp is also what
 *  keeps a check's `kind` a literal instead of widening to string. */
const app = (spec: PatchApp): PatchApp => Object.freeze(spec);

export const PATCH_APPS: readonly PatchApp[] = Object.freeze([
  app({
    id: 'trae',
    label: 'Trae',
    what: 'your own rules always apply, your account id is pinned to one value, and you can fork and export a chat',
    // single-patch re-apply is NOT order-safe: patches 1 and 3 both write the same dll, and
    // the cross-account one refuses to overwrite an existing .orig - that .orig is the
    // pristine vendor file and belongs to the framing patcher. revert order is the
    // reverse: cross-account first, framing second.
    reapply: (root) =>
      `python ${join(root, 'trae.ai', 'patch-user-rules-binding.py')} && python ${join(root, 'trae.ai', 'patch-local-uid.py')} && python ${join(root, 'trae.ai', 'patch-fork-chat.py')} && python ${join(root, 'trae.ai', 'patch-export-chat.py')}    # Trae must be fully closed for the dll patch; the uid pin and the fork/export JS need a restart/reload to load`,
    slots: [
      fileSlot('PATCH_TRAE_DLL', 'resources/app/modules/ai-agent/ai_agent.dll', [
        {
          kind: 'marker',
          patch: 'your rules always apply',
          needle: '<user_rules description="These are rules set by the user that you must always follow. (binding)">',
          min: 1,
        },
        {
          kind: 'absent',
          patch: 'your rules always apply', note: 'the old only-if-relevant rule is gone',
          needle: '<user_rules description="These are rules set by the user that you should follow if appropriate.">',
        },
        // --- cross-account patch: REVERTED on the dll half (2026-10-31).
        // with the renderer pin the agent's uid AND its token are the owner of
        // those rows, so every uid predicate passes on its own and the
        // neutralised form was buying nothing - while making the project
        // update uid-blind, i.e. able to write another account's project row.
        // the markers now pin the vendor form back in place, and the absence
        // checks are what catch a re-patch: a surviving `? IS NOT 0` means
        // some copy of that query is uid-blind again.
        {
          kind: 'marker',
          patch: 'your projects stay under your account', note: 'looking a project up by folder',
          needle: "absolute_path FROM project WHERE user_id = ? AND workspace_type = 'single_root'",
          min: 5,
        },
        {
          kind: 'marker',
          patch: 'your projects stay under your account', note: 'writing a project',
          needle: 'updated_at = ? WHERE project_id = ? AND user_id = ?',
          min: 5,
        },
        {
          kind: 'marker',
          patch: 'your files stay under your account',
          needle: 'AND (p.deleted_at IS NULL OR p.deleted_at = 0)\n  AND p.user_id = ?',
          min: 2,
        },
        {
          kind: 'marker',
          patch: 'search only looks in your account',
          needle: 'AND cs2.hidden_status IS NULL\n          AND p2.user_id = ?',
          min: 1,
        },
        {
          kind: 'marker',
          patch: 'turns only count your own chats',
          needle: 'AND turn.deleted_at = 0\nWHERE project.user_id = ?',
          min: 1,
        },
        {
          kind: 'marker',
          patch: 'scheduled tasks only find your own',
          needle: 'WHERE ftn.name MATCH ?\n  AND st.user_id = ?',
          min: 1,
        },
        {
          kind: 'marker',
          patch: 'work sessions only find your own files',
          needle: 'WHERE st.deleted_at = 0\n  AND st.user_id = ?',
          min: 1,
        },
        {
          kind: 'marker',
          patch: 'the account filter is applied everywhere',
          needle: 'AND p.user_id IN (SELECT value FROM json_each(?))',
          min: 1,
        },
        {
          kind: 'absent',
          patch: 'your projects stay under your account', note: 'looking a project up by folder (the open one is gone)',
          needle: "absolute_path FROM project WHERE ? IS NOT 0  AND workspace_type = 'single_root'",
        },
        {
          kind: 'absent',
          patch: 'your projects stay under your account', note: 'writing a project (the open one is gone)',
          needle: 'updated_at = ? WHERE project_id = ? AND ? IS NOT 0',
        },
      ]),
      fileSlot('PATCH_TRAE_CHAT_JS', 'resources/app/node_modules/@byted-icube/ai-modules-chat/dist/index.mjs', [
        {
          kind: 'marker',
          patch: 'new projects are created under your account',
          needle: 'l={biz_project_id:t,user_id:"7511339020871336967",absolute_path:o,prev_biz_project_id:e,',
          min: 1,
        },
        {
          kind: 'marker',
          patch: 'moving a project keeps it under your account',
          needle: 'return{biz_project_id:t,user_id:"7511339020871336967",absolute_path:i,prev_biz_project_id:n,',
          min: 1,
        },
        {
          kind: 'absent',
          patch: 'new projects are created under your account', note: 'the signed-in account does not take over',
          needle: 'l={biz_project_id:t,user_id:i.userId,absolute_path:o,prev_biz_project_id:e,',
        },
        {
          kind: 'absent',
          patch: 'moving a project keeps it under your account', note: 'the signed-in account does not take over',
          needle: 'return{biz_project_id:t,user_id:e.userId,absolute_path:i,prev_biz_project_id:n,',
        },
        // --- fork/"Duplicate Chat" gates (2026-11-01). the IDE chat panel reads
        // its own A/B flag; both gates are forced open. Solo mode has separate
        // gates in the solo-lite chunk - see the PATCH_TRAE_SOLO_DIR slot below.
        {
          kind: 'marker',
          patch: 'you can fork a chat',
          needle: 'if(!1)return!1;',
          min: 2,
        },
        {
          kind: 'absent',
          patch: 'you can fork a chat', note: 'forking from one message',
          needle: 'if(!e?.enable_v2||!e?.enable_create_from_message)return!1;',
        },
        {
          kind: 'absent',
          patch: 'you can fork a chat', note: 'duplicating a whole chat',
          needle: 'if(!e?.enable_v2||!e?.enable_create_from_session)return!1;',
        },
      ]),
      {
        env: 'PATCH_TRAE_SOLO_DIR',
        label: 'the chunk with the catch-all project (3268.<hash>.mjs)',
        glob: { prefix: '3268.', suffix: '.mjs' },
        checks: [
          {
            kind: 'marker',
            patch: 'the catch-all project stays under your account',
            needle: 'name:"ungrouped",created_at:r,last_active_at:r,updated_at:r,user_id:"7511339020871336967"',
            min: 1,
          },
          {
            kind: 'absent',
            patch: 'the catch-all project stays under your account', note: 'the signed-in account does not take over',
            needle: 'name:"ungrouped",created_at:r,last_active_at:r,updated_at:r,user_id:e?.userId||""',
          },
          // --- the Solo fork gates (2026-11-01), same chunk as the uid pin.
          // solo mode never reads the IDE A/B flag: it reads the dynamic config
          // store (which ships no fork_chat here) and then narrows to local Code
          // sessions. both gates open, and the hydration validator is repaired,
          // or the freshly forked session is deleted by its own compensation step.
          {
            kind: 'marker',
            patch: 'duplicate chat and fork always show up',
            needle: 'getConfig(){return{enable_v2:!0,enable_create_from_message:!0,enable_create_from_session:!0}}',
            min: 1,
          },
          {
            kind: 'marker',
            patch: 'a chat from another account can be forked',
            needle: 'isEligible(e){let t=a.sessionStore.sessionById.get(e);return!!t}',
            min: 1,
          },
          {
            kind: 'marker',
            patch: 'a forked chat lands in the right project',
            needle: 'return r?(r.mode=o.SoloMode.Code,r.env=i.nN.Local,r.localProjectId=t,this.getGroupDataSource',
            min: 1,
          },
          {
            kind: 'absent',
            patch: 'duplicate chat and fork always show up', note: 'the hidden-for-your-account rule is gone',
            needle: 'a.useDynamicConfigStore.getState()?.fork_chat}',
          },
          {
            kind: 'absent',
            patch: 'a chat from another account can be forked', note: 'the own-chats-only rule is gone',
            needle: 'return!!(t&&t.mode===a.SoloMode.Code&&t.env===u.nN.Local',
          },
          {
            kind: 'absent',
            patch: 'a forked chat is not deleted by itself',
            needle: 'r&&r.mode===o.SoloMode.Code&&r.env===i.nN.Local&&r.localProjectId===t?',
          },
        ],
      },
      // --- the "Export Chat" row (2026-11-02). same chunk family as the solo
      // slot above but a DIFFERENT file (the sidebar chunk, 1660.<hash>.mjs,
      // holds the session row menu), hence its own env var: two glob slots
      // sharing one var would collide in the slot state map.
      //
      // the patch is purely additive - the exporter, the prop, the row and the
      // click handler are all insertions, and no vendor literal is removed - so
      // there is no upstream-only string to look for and this is honestly a
      // marker-only row, like Ditto. every marker is one of the patch's own
      // literals; a vendor rewrite drops all four to 0 and the row reads
      // `reverted`, which is exactly the "the row disappeared" case.
      {
        env: 'PATCH_TRAE_SOLO_EXPORT_DIR',
        label: 'the chunk with the chat row menu (1660.<hash>.mjs)',
        glob: { prefix: '1660.', suffix: '.mjs' },
        checks: [
          {
            kind: 'marker',
            patch: 'export a chat', note: 'the row is in the menu',
            needle: 'onExportChatHandler?i.default.createElement(',
            min: 1,
          },
          {
            kind: 'marker',
            patch: 'export a chat', note: 'the click is wired',
            needle: 'onExportChat:ti&&ti.sessionId?',
            min: 1,
          },
          {
            kind: 'marker',
            patch: 'export a chat', note: 'the exporter is bound',
            needle: 'let __traeExportChat=',
            min: 1,
          },
          {
            kind: 'marker',
            patch: 'export a chat', note: 'the result message',
            needle: 'let __traeToast=r(20949).oR;',
            min: 1,
          },
        ],
      },
      // --- the patch that DOES deliver cross-account chats. the renderer hands
      // the agent a userInfo envelope on every request; the agent takes its local
      // owner id from `user_id` in that envelope. pinning that one string makes
      // the project/session lists resolve to the pinned account's rows, so the
      // chats follow the machine while the token (and so the hub identity,
      // quota and entitlements) stays with whoever is signed in.
      fileSlot('PATCH_TRAE_WB_MAIN', 'resources/app/out/vs/workbench/workbench.desktop.main.js', [
        {
          kind: 'marker',
          patch: 'the agent works as your own account',
          needle: 'user_id:"7511339020871336967"',
          min: 1,
        },
        {
          kind: 'absent',
          patch: 'the agent works as your own account', note: 'the signed-in account does not take over',
          needle: 'user_id:e?.userId||""',
        },
        // 2026-10-31, later: pinning the token as well was TRIED AND REVERTED.
        // a live owner token in the envelope got 1001 ("not able to authenticate
        // you") while the same turn carrying the signed-in token got past auth
        // and died later at the risk stage (4015). the hub only accepts the
        // credential of the account this install is signed in as, so the token
        // has to stay the vendor value; a pinned token is a broken install.
        {
          kind: 'absent',
          patch: 'the agent keeps your own session token',
          needle: 'token:"eyJ',
        },
      ]),
      fileSlot('PATCH_TRAE_WB_SOLO', 'resources/app/out/vs/workbench/workbench.desktop.main.solo-lite.js', [
        {
          kind: 'marker',
          patch: 'the agent works as your own account',
          needle: 'user_id:"7511339020871336967"',
          min: 1,
        },
        {
          kind: 'absent',
          patch: 'the agent works as your own account', note: 'the signed-in account does not take over',
          needle: 'user_id:e?.userId||""',
        },
        // 2026-10-31, later: pinning the token as well was TRIED AND REVERTED.
        // a live owner token in the envelope got 1001 ("not able to authenticate
        // you") while the same turn carrying the signed-in token got past auth
        // and died later at the risk stage (4015). the hub only accepts the
        // credential of the account this install is signed in as, so the token
        // has to stay the vendor value; a pinned token is a broken install.
        {
          kind: 'absent',
          patch: 'the agent keeps your own session token',
          needle: 'token:"eyJ',
        },
      ]),
      fileSlot('PATCH_TRAE_WB_SOLO_SLIM', 'resources/app/out/vs/workbench/workbench.desktop.main.solo-lite-slim.js', [
        {
          kind: 'marker',
          patch: 'the agent works as your own account',
          needle: 'user_id:"7511339020871336967"',
          min: 1,
        },
        {
          kind: 'absent',
          patch: 'the agent works as your own account', note: 'the signed-in account does not take over',
          needle: 'user_id:e?.userId||""',
        },
        // 2026-10-31, later: pinning the token as well was TRIED AND REVERTED.
        // a live owner token in the envelope got 1001 ("not able to authenticate
        // you") while the same turn carrying the signed-in token got past auth
        // and died later at the risk stage (4015). the hub only accepts the
        // credential of the account this install is signed in as, so the token
        // has to stay the vendor value; a pinned token is a broken install.
        {
          kind: 'absent',
          patch: 'the agent keeps your own session token',
          needle: 'token:"eyJ',
        },
      ]),
    ],
  }),
  app({
    id: 'antigravity',
    label: 'Antigravity',
    what: 'fork a chat, reorder your pinned chats, and export a chat as markdown',
    reapply: (root) =>
      `pwsh -File ${join(root, 'antigravity.google', 'agy-patcher.ps1')}    # builds app.asar.patched, applies it once Antigravity is closed`,
    slots: [
      // never point this var at the preload.js / ipcHandlers.js sitting in the
      // INSTALL ROOT: those are clean decoy copies of the same two files and
      // carry zero markers (antigravity.google/AGENTS.md).
      fileSlot('PATCH_ANTIGRAVITY_ASAR', 'resources/app.asar', [
        { kind: 'marker', patch: 'fork a chat and reorder your pins', needle: 'conversation:pin-order', min: 1 },
        { kind: 'marker', patch: 'export a chat as markdown', needle: 'agy-export-btn', min: 1 },
        { kind: 'marker', patch: 'export a chat as markdown', note: 'the export handler is wired', needle: 'conversation:md-build', min: 1 },
      ]),
    ],
  }),
  app({
    id: 'minimax-code',
    label: 'MiniMax Code',
    what: 'export a chat as markdown, the Recycle Bin check fixed, the agent can work anywhere on your machine, and it never downloads files on its own',
    reapply: (root) =>
      `python ${join(root, 'minimax.io', 'build-mm-patched-asar.py')} && pwsh -File ${join(root, 'minimax.io', 'mm-apply-patch.ps1')}`,
    slots: [
      fileSlot('PATCH_MINIMAX_CODE_ASAR', 'resources/app.asar', [
        { kind: 'marker', patch: 'export a chat as markdown', needle: 'mm-export-md', min: 1 },
        { kind: 'marker', patch: 'export a chat as markdown', note: 'the export hook is loaded at startup', needle: 'require("./export-md/mm-export-markdown-hook.js")', min: 1 },
        { kind: 'marker', patch: 'the agent can work anywhere on your machine', note: '7 modules', needle: '/* mm-safety-gate-patch */', min: 7 },
        { kind: 'marker', patch: 'it never downloads files on its own', needle: '/* mm-no-autodownload */', min: 1 },
      ]),
    ],
  }),
  app({
    id: 'workbuddy',
    label: 'WorkBuddy AI',
    what: 'export a chat as markdown, plus the built-in file check that would reject the patched app, switched off',
    reapply: (root) =>
      `python ${join(root, 'workbuddy.ai', 'wb-fuses.py')} --disable-embedded-asar-integrity    # app closed` +
      ` && pwsh -File ${join(root, 'workbuddy.ai', 'wb-apply-patch.ps1')}`,
    slots: [
      fileSlot('PATCH_WORKBUDDY_ASAR', 'resources/app.asar', [
        // the whole-archive count of this literal is 2, because the payload also
        // defines a "wb-export-md-pill" id -- which is why these are floors and
        // not exacts: an exact would be a claim about the payload's naming.
        { kind: 'marker', patch: 'export a chat as markdown', needle: 'wb-export-md', min: 1 },
        { kind: 'marker', patch: 'export a chat as markdown', note: 'the export hook is loaded at startup', needle: 'require("./export-md/wb-export-markdown-hook.js")', min: 1 },
      ]),
      fileSlot('PATCH_WORKBUDDY_EXE', 'WorkBuddyAI.exe', [
        {
          kind: 'fuse',
          patch: 'the app accepts the patched file', note: 'the integrity check is off',
          // '1' is the vendor default -- and with a patched archive that is a
          // dead install: electron exits -36861 before it paints a window.
          expectState: '0',
        },
      ]),
    ],
  }),
  app({
    id: 'kilo',
    label: 'Kilo Code',
    what: 'export a chat as markdown, added inside the app with its own small export window',
    // the fuse has to go off FIRST: kilo's exe pins the sha256 of the asar
    // header, so adding the payload rewrites that header and electron would
    // abort the main process with exit -36861 before it paints a window.
    reapply: (root) =>
      `python ${join(root, 'kilo.ai', 'kilo-fuses.py')} --disable-embedded-asar-integrity    # app closed` +
      ` && python ${join(root, 'kilo.ai', 'build-kilo-patched-asar.py')}` +
      ` && pwsh -File ${join(root, 'kilo.ai', 'kilo-apply-patch.ps1')}`,
    slots: [
      // the paths carry one '*': kilo is a squirrel install, so the app lives
      // in a versioned folder (app-0.1.15) and the real path changes on every
      // update while the shape stays the same.
      fileSlot('PATCH_KILO_ASAR', 'resources/app.asar (in the versioned app- folder)', [
        { kind: 'marker', patch: 'export a chat as markdown', needle: 'kilo-export-md', min: 1 },
        {
          kind: 'marker',
          patch: 'export a chat as markdown', note: 'the export hook is loaded at startup',
          needle: '__kiloExportRequire(import.meta.url)("./kilo-export-md/kilo-export-markdown-hook.cjs")',
          min: 1,
        },
      ]),
      fileSlot('PATCH_KILO_EXE', 'kilo-desktop.exe (in the versioned app- folder)', [
        {
          kind: 'fuse',
          patch: 'the app accepts the patched file', note: 'the integrity check is off',
          // '1' is the vendor default, and kilo's exe pins the sha256 of the
          // asar header: with the fuse on, a patched archive is a dead install
          // (electron exits -36861 before it paints a window).
          expectState: '0',
        },
      ]),
    ],
  }),
  app({
    id: 'adcode',
    label: 'ADCode',
    what: 'the account mismatch check and the referral reporting are switched off, and auto update is off for good so an update cannot quietly undo it',
    reapply: (root) => `pwsh -File ${join(root, 'adcode.bluethenics.com', 'patches', 'adcode-patcher.ps1')}`,
    slots: [
      fileSlot('PATCH_ADCODE_ASAR', 'resources/app.asar', [
        { kind: 'marker', patch: 'the account mismatch check is off', needle: 'bypass account mismatch', min: 1 },
        { kind: 'marker', patch: 'the referral reporting is off', note: 'the earlier-user reporting', needle: 'bypass reporting earlier local uids', min: 1 },
        // the guard sits in two places in the bundle, so >=1 and never ==1.
        { kind: 'marker', patch: 'auto update is off for good', needle: 'hard disable electron auto-update', min: 1 },
        { kind: 'absent', patch: 'the account mismatch check is off', needle: 'account2 !== void 0 && account2 !== identity' },
        { kind: 'absent', patch: 'the referral reporting is off', needle: 'local.heldUids.filter((held) => held !== uid)' },
        { kind: 'absent', patch: 'auto update is off for good', needle: 'process.env["ADCODE_DISABLE_UPDATES"] === "1"' },
      ]),
    ],
  }),
  app({
    id: 'freebuff',
    label: 'Freebuff Desktop',
    what: 'the agent can use the whole machine, your home AGENTS.md always loads, a live cost meter, pinned chats stay out of the chat list, the chats on this machine can be pinned, exported as markdown and reordered, a chat can be sent without picking a project, and auto update is switched off',
    // the app was rebuilt on 2026-10-31: the chat UI moved to the vendor's
    // servers, so the old renderer-bundle patch died with that bundle. the live
    // patches live in app.asar (the hosted overlay + the updater) and in the
    // orchestrator (machine access + the global AGENTS.md).
    // re-apply is ONE ordered run: the two orchestrator patches first, then the
    // asar rebuild, which stages the archive and lets the watcher swap it in
    // once Freebuff closes.
    reapply: (root) =>
      `python ${join(root, 'freebuff.com', 'make-freebuff-free-access-patch.py')} --apply && python ${join(root, 'freebuff.com', 'make-freebuff-agents-md-patch.py')} --apply && python ${join(root, 'freebuff.com', 'make-freebuff-rebuild-asar.py')}    # all four, in order; close Freebuff first - the rebuilt archive is swapped in when it closes`,
    slots: [
      // the archive holds its members uncompressed, so a byte scan finds the
      // patcher's own markers inside it.
      fileSlot('PATCH_FREEBUFF_ASAR', 'resources/app.asar', [
        { kind: 'marker', patch: 'the cost meter and the extra chat tools are loaded', needle: '__FREEBUFF_HOSTED_OVERLAY__', min: 1 },
        {
          kind: 'marker',
          patch: 'you can pin, export and reorder the chats on this machine',
          needle: '__FREEBUFF_LOCAL_STORE__',
          min: 1,
        },
        {
          kind: 'marker',
          patch: 'you can chat without picking a project',
          needle: 'the workspace switched to Chat mode',
          min: 1,
        },
        { kind: 'marker', patch: 'auto update is off', needle: '[freebuff patch] auto update disabled', min: 1 },
        {
          kind: 'absent',
          patch: 'auto update is off',
          needle: 'const autoChecksEnabled = isPackaged && !process.env.FREEBUFF_DISABLE_UPDATE_CHECK',
        },
        {
          kind: 'absent',
          patch: 'auto update is off',
          needle: "if (process.platform !== 'win32' || !isPackaged || process.env.FREEBUFF_DISABLE_UPDATE_CHECK)",
        },
      ]),
      fileSlot('PATCH_FREEBUFF_ORCHESTRATOR', 'resources/orchestrator/orchestrator.js', [
        {
          kind: 'marker',
          patch: 'your home AGENTS.md is always loaded',
          needle: 'homeDir ? KNOWLEDGE_FILE_NAMES.map((name28) => join54(homeDir, name28)).find(isFile) : void 0',
          min: 1,
        },
        { kind: 'marker', patch: 'the agent can use the whole machine', needle: '- You have free rein over the whole machine.', min: 1 },
        { kind: 'absent', patch: 'the agent can use the whole machine', needle: 'Stay inside the project folder' },
      ]),
    ],
  }),
  app({
    id: 'commandcode',
    label: 'Command Code',
    what: 'you can start a chat and send a message without opening a project first, and the app never updates itself',
    // Command Code ships as a plain folder (resources/app, no asar), so the
    // renderer bundle is patched in place. the bundle is named after its own
    // hash, so the slot is a glob over the assets directory and the patcher
    // finds the bundle the same way.
    reapply: (root) =>
      `python ${join(root, 'commandcode.ai', 'make-commandcode-chat-without-project-patch.py')} --apply && python ${join(root, 'commandcode.ai', 'make-commandcode-stop-auto-update-patch.py')} --apply    # close Command Code first - both files are read when the app starts`,
    slots: [
      {
        env: 'PATCH_COMMANDCODE_RENDERER_DIR',
        label: 'the workspace screen bundle (workspace-screen-<hash>.js)',
        glob: { prefix: 'workspace-screen-', suffix: '.js' },
        checks: [
          {
            kind: 'marker',
            patch: 'you can start a chat without opening a project first',
            needle: '__CC_CHAT_WITHOUT_PROJECT__',
            min: 1,
          },
          {
            kind: 'absent',
            patch: 'you can start a chat without opening a project first',
            needle: 'on||Rt?s.jsxs("div",{ref:wr,',
          },
        ],
      },
      {
        env: 'PATCH_COMMANDCODE_MAIN',
        label: 'the main process bundle',
        checks: [
          {
            kind: 'marker',
            patch: 'it never updates itself',
            needle: '__CMD_NO_AUTO_UPDATE__',
            min: 1,
          },
          {
            kind: 'absent',
            patch: 'it never updates itself',
            needle: 'function isAutoUpdateEnabled() {\n  if (desktopFlagOn(DISABLE_FLAG$4)) return false;',
          },
        ],
      },
    ],
  }),
  app({
    id: 'ditto',
    label: 'Ditto',
    what: 'a special build with starred clips: the filter row and the extra shortcut, both features the official app never released',
    // the fork is strictly additive over master, so there is no vendor string that
    // must be gone: every needle below is 1 in this exe and 0 in the pristine
    // Ditto.exe.bak beside it. never use version info as a witness here --
    // FileVersion and ProductVersion are empty strings on BOTH builds.
    reapply: (root) =>
      `powershell -ExecutionPolicy Bypass -File ${join(root, 'github.com', 'sabrogden', 'Ditto', 'ditto-fork-build.ps1')}    # rebuilds the fork on CI and copies the unsigned exe over scoop's`,
    slots: [
      fileSlot('PATCH_DITTO_EXE', 'scoop/apps/ditto/current/Ditto.exe', [
        { kind: 'marker', patch: 'starred clips', note: 'the filter row', needle: 'Show Starred Clips', min: 1 },
        { kind: 'marker', patch: 'starred clips', note: 'the entry in the tree', needle: '[Starred clips]', min: 1 },
        { kind: 'marker', patch: 'starred clips', note: 'the empty-state message', needle: 'NoStarredClips', min: 1 },
      ]),
    ],
  }),
]);

// ---- byte scanning ----------------------------------------------------------

interface NeedleHit {
  count: number;
  /** absolute file offset of the first match, -1 when never matched. */
  first: number;
}

/** Count non-overlapping occurrences of every needle in a file of any size, one
 *  8 mb window at a time, re-reading just enough of the previous window that a
 *  needle straddling an edge is still found. Never holds the whole file. */
async function scanNeedles(path: string, needles: readonly Buffer[]): Promise<NeedleHit[]> {
  const hits: NeedleHit[] = needles.map(() => ({ count: 0, first: -1 }));
  const overlap = needles.reduce((max, n) => Math.max(max, n.length - 1), 0);
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const readSize = CHUNK_BYTES + overlap;
    const buffer = Buffer.alloc(readSize);
    /** per needle: the absolute offset up to which matches are already counted. */
    const decided = needles.map(() => 0);
    let base = 0;
    while (base < size) {
      const wanted = Math.min(readSize, size - base);
      const { bytesRead } = await handle.read(buffer, 0, wanted, base);
      if (bytesRead === 0) break;
      const region = buffer.subarray(0, bytesRead);
      for (let i = 0; i < needles.length; i++) {
        const needle = needles[i]!;
        if (needle.length === 0 || needle.length > bytesRead) continue;
        // restart at the overlap edge, never before `decided`: a match starting
        // there is one this non-overlapping scan already chose to skip.
        let from = Math.max(0, decided[i]! - base);
        for (;;) {
          const at = region.indexOf(needle, from);
          if (at === -1) break;
          hits[i]!.count += 1;
          if (hits[i]!.first === -1) hits[i]!.first = base + at;
          decided[i] = base + at + needle.length;
          from = at + needle.length;
        }
      }
      if (bytesRead < wanted) break; // the end of the file: everything left is counted
      const advance = bytesRead - overlap;
      if (advance <= 0) break; // a window shorter than the overlap cannot progress
      base += advance;
    }
  } finally {
    await handle.close();
  }
  return hits;
}

/** sha256 of a file, streamed. the two files this is used on (sethc.exe and
 *  cmd.exe) are small, but a slot must not be able to turn the poll into a
 *  whole-file read by pointing its var at something big. */
async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

// ---- the electron fuse wire -------------------------------------------------
const FUSE_MAGIC = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1');
/** electron's own order, so the integrity fuse is named rather than assumed --
 *  and the wire's own count is checked against it before any byte is read.
 *  electron APPENDS fuses and never reorders, so the first N names always hold
 *  their index: this table only ever grows at the end, and a wire with fewer
 *  fuses than the table is an older electron, not a wrong answer.
 *  WasmTrapHandlers (index 8) is what electron 45 ships; workbuddy's electron
 *  37 has eight. */
const FUSE_ORDER = [
  'RunAsNode',
  'EnableCookieEncryption',
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
  'EnableEmbeddedAsarIntegrityValidation',
  'OnlyLoadAppFromAsar',
  'LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges',
  'WasmTrapHandlers',
] as const;
const INTEGRITY_FUSE = 'EnableEmbeddedAsarIntegrityValidation';
const FUSE_STATE_NAMES: Readonly<Record<string, string>> = { '0': 'disabled', '1': 'enabled', '2': 'unset', '3': 'removed' };

interface FuseWire {
  readonly wireVersion: number;
  readonly count: number;
  /** the ASCII digit string, one char per fuse. */
  readonly states: string;
  /** the name of each fuse IN THIS WIRE - a wire with more fuses than the
   *  table names reports the extra ones by index rather than guessing. */
  readonly names: readonly string[];
  readonly integrityIndex: number;
  readonly integrityState: string;
  /** where the magic sits in this build -- informational, never an expectation. */
  readonly offset: number;
}

/** Read the fuse wire out of the exe. Every offset is recomputed from the magic
 *  on each call: they belong to one build of one version, and a self-update
 *  moves all three of them (workbuddy.ai is 5.9.4-specific already). */
async function readFuseWire(path: string): Promise<FuseWire> {
  const [magic] = await scanNeedles(path, [FUSE_MAGIC]);
  if (!magic || magic.count === 0) {
    throw new PatchError(
      `${path} carries no electron fuse wire (magic ${FUSE_MAGIC.toString('latin1')} not found)`,
      'the wire is what lets electron switch asar integrity off, so this is either not an electron binary or its layout moved -- re-point PATCH_WORKBUDDY_EXE at the exe that ships the wire',
    );
  }
  if (magic.count > 1) {
    throw new PatchError(
      `${path} carries ${magic.count} fuse wires, so nothing can say which one the loader reads`,
      'flipping a fuse needs exactly one wire -- refuse to guess, the same rule workbuddy.ai/wb-fuses.py follows',
    );
  }

  const handle = await open(path, 'r');
  let version: number;
  let count: number;
  let states: string;
  try {
    const preamble = Buffer.alloc(2);
    const read = await handle.read(preamble, 0, 2, magic.first + FUSE_MAGIC.length);
    if (read.bytesRead < 2) {
      throw new PatchError(`${path}: the fuse wire runs past the end of the file`, 'the exe is truncated -- reinstall it, then re-apply the patch');
    }
    version = preamble[0]!;
    count = preamble[1]!;
    const body = Buffer.alloc(count);
    const bodyRead = await handle.read(body, 0, count, magic.first + FUSE_MAGIC.length + 2);
    if (bodyRead.bytesRead < count) {
      throw new PatchError(
        `${path}: the fuse wire claims ${count} states but the file ends after ${bodyRead.bytesRead}`,
        'the exe is truncated -- reinstall it, then re-apply the patch',
      );
    }
    states = body.toString('latin1');
  } finally {
    await handle.close();
  }

  if (version !== 1) {
    throw new PatchError(
      `${path} carries fuse wire version ${version}, and this monitor only reads version 1`,
      'update the parser in apps/api/src/patches.ts to the layout electron uses now, rather than reading a v1 answer out of a newer file',
    );
  }
  if (count <= FUSE_ORDER.indexOf(INTEGRITY_FUSE)) {
    throw new PatchError(
      `${path} declares only ${count} fuses, so ${INTEGRITY_FUSE} (index ${FUSE_ORDER.indexOf(INTEGRITY_FUSE)}) is not in this wire`,
      'this electron build predates asar integrity validation, so there is no fuse to flip and no pinned header to defeat -- drop this slot rather than reading an answer out of a wire that has none',
    );
  }
  for (const char of states) {
    if (!(char in FUSE_STATE_NAMES)) {
      throw new PatchError(
        `${path} has a fuse state byte "${char}" that is not one of 0/1/2/3`,
        'the wire is damaged or the layout moved -- nothing can be concluded from a non-ASCII digit here',
      );
    }
  }
  const index = FUSE_ORDER.indexOf(INTEGRITY_FUSE);
  return {
    wireVersion: version,
    count,
    states,
    names: fuseNames(count),
    integrityIndex: index,
    integrityState: states[index]!,
    offset: magic.first,
  };
}

/**
 * The names for THIS wire.
 *
 * Electron APPENDS fuses and never reorders them, so the first N names always
 * hold their index. A wire with fewer fuses than the table is an older electron
 * (workbuddy's electron 37 has eight); one with more is a newer electron whose
 * extra fuses this table does not name yet (kilo's electron 45 has nine). NEITHER
 * moves the integrity fuse's index, and an earlier version of this reader threw
 * on any count mismatch -- which turned workbuddy's row unreadable the moment
 * kilo's fuse was added to the table.
 */
function fuseNames(count: number): string[] {
  const names: string[] = [];
  for (let i = 0; i < count; i += 1) {
    names.push(FUSE_ORDER[i] ?? `fuse-${i} (newer than this table)`);
  }
  return names;
}

/** the fuse only blocks a patched archive when it reads '1' (enabled). '0' is
 *  off, '3' is removed, and a build with no such fuse at all cannot pin one. */
function fuseEnforced(state: string): boolean {
  return state === '1';
}

function stateName(state: string): string {
  return FUSE_STATE_NAMES[state] ?? `unknown state "${state}"`;
}

// ---- view + persisted shapes ------------------------------------------------

export interface PatchDriftEvent {
  readonly at: string;
  readonly app: string;
  readonly kind: 'file-changed' | 'verdict-changed';
  readonly detail: string;
}

export interface PatchCheckView {
  /** what kind of proof this is: a counted literal, a literal that must be
   *  gone, a fuse byte, or a whole-file hash. */
  readonly kind: 'marker' | 'absent' | 'fuse' | 'identity';
  /** the patch this sentinel proves -- the row the reader sees. */
  readonly patch: string;
  /** optional hint that tells two sentinels of the same patch apart. */
  readonly note: string;
  readonly needle: string;
  readonly ok: boolean;
  readonly expect: string;
  /** what was measured. never blank, and never a guess. */
  readonly found: string;
}

export interface PatchFuseView {
  readonly states: string;
  readonly names: readonly string[];
  readonly offset: number;
  readonly wireVersion: number;
  readonly count: number;
}

export interface PatchSlotView {
  readonly key: string;
  readonly label: string;
  readonly env: string;
  readonly file: string | null;
  readonly size: number | null;
  readonly modifiedAt: string | null;
  readonly checks: readonly PatchCheckView[];
  readonly fuse: PatchFuseView | null;
  readonly error: string | null;
  /** true when no byte was re-read because the file's fingerprint had not moved. */
  readonly reused: boolean;
  readonly verifiedAt: string | null;
}

/** ONE of our patches, with the files it lives in under it. the reader sees a
 *  row per patch; the file breakdown is what hangs below that row. */
export interface PatchGroupView {
  readonly name: string;
  readonly verdict: PatchVerdict;
  readonly slots: readonly PatchSlotView[];
}

export interface PatchAppView {
  readonly id: string;
  readonly label: string;
  readonly what: string;
  readonly reapply: string | null;
  readonly verdict: PatchVerdict;
  readonly detail: string;
  /** every patch we did to this app, one entry each. */
  readonly patches: readonly PatchGroupView[];
  /** the flat file list -- the scan counters and the fingerprint cache speak
   *  in files, not in patches. */
  readonly slots: readonly PatchSlotView[];
}

export interface PatchReport {
  readonly checkedAt: string;
  readonly apps: readonly PatchAppView[];
  readonly summary: { readonly total: number; readonly live: number; readonly attention: number; readonly uninstalled: number };
  readonly history: readonly PatchDriftEvent[];
  readonly historyFile: string | null;
  readonly historyError: string | null;
  readonly stateError: string | null;
  readonly scanned: number;
  readonly replayed: number;
}

/** what one slot's last real scan left behind -- kept whole, so a replayed row
 *  shows the same counts it was judged from rather than a reconstruction. */
interface SlotState {
  readonly fingerprint: string;
  readonly verdict: PatchVerdict;
  readonly verifiedAt: string;
  readonly checks: readonly PatchCheckView[];
  readonly fuse: PatchFuseView | null;
  readonly error: string | null;
}

interface PatchState {
  readonly slots: Record<string, SlotState>;
  readonly apps: Record<string, { readonly verdict: PatchVerdict; readonly at: string }>;
}

let state: PatchState = { slots: {}, apps: {} };
let stateWrite: Promise<void> = Promise.resolve();
let historyWrite: Promise<void> = Promise.resolve();
let inflight: Promise<PatchReport> | null = null;

const statePath = (dir: string): string => join(dir, 'patches-state.json');
const historyPath = (dir: string): string => join(dir, 'patch-history.jsonl');

async function loadState(file: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new PatchError(
      `the fingerprint file at ${file} exists but cannot be read -- ${(err as Error).message}`,
      'fix or delete it: without it the monitor cannot tell a vendor rewrite from an unchanged binary, and every poll has to re-read every byte',
    );
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`expected { slots, apps }, got ${JSON.stringify(parsed)?.slice(0, 80)}`);
    const shape = parsed as { slots?: unknown; apps?: unknown };
    if (typeof shape.slots !== 'object' || shape.slots === null || typeof shape.apps !== 'object' || shape.apps === null) {
      throw new Error('it carries no slots object or no apps object');
    }
    state = { slots: shape.slots as PatchState['slots'], apps: shape.apps as PatchState['apps'] };
  } catch (err) {
    throw new PatchError(
      `${file} is not readable as fingerprint state -- ${(err as Error).message}`,
      'delete it and let the next check rebuild it from a full scan',
    );
  }
}

/** written whole into a temp and renamed: a crash mid-write must not leave half
 *  a json file that the next boot has to call corrupt. */
async function saveState(file: string): Promise<void> {
  const snapshot = JSON.stringify(state, null, 2);
  stateWrite = stateWrite.then(async () => {
    const tmp = `${file}.writing`;
    const handle = await open(tmp, 'w');
    try {
      await handle.writeFile(snapshot, 'utf8');
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  });
  return stateWrite;
}

async function readHistory(file: string): Promise<PatchDriftEvent[]> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new PatchError(
      `the drift log at ${file} exists but cannot be read -- ${(err as Error).message}`,
      'fix or delete it; the live verdicts above do not depend on it',
    );
  }
  const out: PatchDriftEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as PatchDriftEvent;
      if (parsed && typeof parsed.at === 'string' && typeof parsed.app === 'string' && typeof parsed.detail === 'string') out.push(parsed);
    } catch {
      // one corrupt line must not hide the rest of the history
    }
  }
  return out;
}

/** one line per real change -- never per poll, or the log stops saying anything. */
function appendHistory(file: string, event: PatchDriftEvent): Promise<void> {
  historyWrite = historyWrite.then(async () => {
    const existing = await readHistory(file).catch(() => [] as PatchDriftEvent[]);
    const last = existing.at(-1);
    if (last && last.app === event.app && last.kind === event.kind && last.detail === event.detail) return;
    await appendFile(file, `${JSON.stringify(event)}\n`, 'utf8');
  });
  return historyWrite;
}

// ---- path resolution --------------------------------------------------------

/** `.orig`, `.bak-*` and `.patch-tmp.*` are not the live bundle: freebuff's own
 *  generators glob `index-*.js` and abort when two files match, so a stale temp
 *  or backup has to be filtered here instead of silently chosen. */
const NOT_LIVE_FILE = /(\.orig$|\.bak|\.patch-tmp)/i;

async function resolveSlotFile(slot: Slot, raw: string | null): Promise<string> {
  if (!raw) {
    throw new PatchError(
      `${slot.env} is not set`,
      `set ${slot.env} in apps/api/.env to the ${slot.label} ${slot.glob ? 'directory' : 'path'} and restart the api`,
    );
  }
  if (!slot.glob) return raw.includes('*') ? resolveWildcardPath(raw) : raw;

  let names: string[];
  try {
    names = await readdir(raw);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new AbsentError(
        `${slot.env} points at ${raw}, which does not exist`,
        'the app moved or was uninstalled -- re-point the var in apps/api/.env, or drop the target from PATCH_APPS',
        raw,
      );
    }
    throw new PatchError(`${slot.env} points at ${raw}, which cannot be listed -- ${(err as Error).message}`, 'check the directory is readable and the app is still installed');
  }

  const matches = names.filter((n) => n.startsWith(slot.glob!.prefix) && n.endsWith(slot.glob!.suffix) && !NOT_LIVE_FILE.test(n));
  if (matches.length === 0) {
    throw new PatchError(
      `no ${slot.glob.prefix}*${slot.glob.suffix} bundle in ${raw} (ignoring .orig / .bak / .patch-tmp)`,
      'the vendor changed its asset naming, or the install is gone -- list the directory and update the glob in apps/api/src/patches.ts if the naming moved',
    );
  }
  if (matches.length > 1) {
    throw new PatchError(
      `${raw} holds ${matches.length} candidate bundles (${matches.join(', ')}), so nothing can say which one the app loads`,
      'freebuff patches require exactly one: clear the leftovers -- a stale .patch-tmp is one -- before a verdict here means anything',
    );
  }
  return join(raw, matches[0]!);
}

/**
 * A path may carry one `*` segment: `...\KiloDesktop\app-*\resources\app.asar`.
 *
 * Kilo Desktop is a Squirrel install, so the app lives in a versioned folder
 * (`app-0.1.15`) and the file's own path changes on every update while the
 * shape stays the same. Pointing the env var at one fixed version would be
 * worse than useless: after an update the old folder can still be on disk, and
 * the monitor would keep reading the OLD archive and report a green for a
 * patch that the running app no longer has.
 *
 * When several versions are present the newest one wins - that is the one the
 * app launches. The path stays configuration; nothing about it is hardcoded
 * here.
 */
async function resolveWildcardPath(raw: string): Promise<string> {
  const sep = raw.includes('\\') ? '\\' : '/';
  const segments = raw.split(/[\\/]+/).filter(Boolean);
  const starIdx = segments.findIndex((s) => s.includes('*'));
  if (starIdx < 0) return raw;
  const head = segments.slice(0, starIdx);
  const pattern = segments[starIdx]!;
  const tail = segments.slice(starIdx + 1);

  const dir = head.join(sep) || sep;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    throw new PatchError(
      `${raw} cannot be resolved: ${dir} cannot be listed -- ${(err as Error).message}`,
      'the app moved or was uninstalled -- re-point the var in apps/api/.env, or drop the target from PATCH_APPS',
    );
  }

  const prefix = pattern.slice(0, pattern.indexOf('*'));
  const suffix = pattern.slice(pattern.indexOf('*') + 1);
  const matches = names
    .filter((n) => n.startsWith(prefix) && n.endsWith(suffix) && !NOT_LIVE_FILE.test(n))
    // newest first: app-0.1.15 sorts before app-0.1.9 only if the digits are
    // compared as numbers, which is what numeric:true does
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!matches.length) {
    throw new PatchError(
      `nothing in ${dir} matches ${pattern}`,
      'the vendor changed its install layout, or the app is gone -- list the directory and update the path in apps/api/.env',
    );
  }
  return join(dir, matches[matches.length - 1]!, ...tail);
}

// ---- the check --------------------------------------------------------------

export async function readPatches(force = false): Promise<PatchReport> {
  if (inflight && !force) return inflight;
  const run = runCheck(force);
  inflight = run;
  try {
    return await run;
  } finally {
    if (inflight === run) inflight = null;
  }
}

async function runCheck(force: boolean): Promise<PatchReport> {
  const checkedAt = new Date().toISOString();
  stamp = '';
  const dir = process.env[PATCH_STATE_ENV]?.trim() || null;
  const root = process.env[AUTOMATA_ROOT_ENV]?.trim().replace(/[\\/]+$/, '') || null;

  let historyFile: string | null = null;
  let stateError: string | null = null;
  let historyError: string | null = null;
  let history: PatchDriftEvent[] = [];

  if (!dir) {
    stateError = `${PATCH_STATE_ENV} is not set in apps/api/.env, so the fingerprints live in memory only and no drift history is written: a vendor update that lands while this api is stopped is noticed on the next start as a fresh baseline, not as drift`;
  } else {
    try {
      await mkdir(dir, { recursive: true });
      await loadState(statePath(dir));
    } catch (err) {
      if (!(err instanceof PatchError)) throw err;
      state = { slots: {}, apps: {} };
      stateError = `${err.message} -- ${err.hint}`;
    }
    historyFile = historyPath(dir);
  }

  const reapplyOf = (app: PatchApp): string | null =>
    root ? app.reapply(root) : `${AUTOMATA_ROOT_ENV} is not set in apps/api/.env, so this monitor cannot name the command that puts the patch back`;

  const apps: PatchAppView[] = [];
  const events: PatchDriftEvent[] = [];
  let scanned = 0;
  let replayed = 0;

  // sequential on purpose: the cold path reads close to a gigabyte, and two 8 mb
  // windows in flight would only make the disk seek more.
  for (const app of PATCH_APPS) {
    const slots: PatchSlotView[] = [];
    const outcomes: SlotOutcome[] = [];
    for (const slot of app.slots) {
      const outcome = await checkSlot(app, slot, force);
      slots.push(outcome.view);
      outcomes.push(outcome);
      if (outcome.view.reused) replayed += 1;
      else scanned += 1;
      if (outcome.fileChanged) {
        events.push({
          at: checkedAt,
          app: app.id,
          kind: 'file-changed',
          detail: `${outcome.view.file} was rewritten since the last look (${outcome.fileChanged}) -- after re-scanning, the patch is ${outcome.verdict}`,
        });
      }
    }

    // ONE row per patch we did -- the file breakdown hangs under it. the patch
    // names come from the registry, in the order it lists them, so the reader
    // sees the same order every poll.
    const patchNames: string[] = [];
    for (const slot of app.slots) {
      for (const check of slot.checks) {
        if (!patchNames.includes(check.patch)) patchNames.push(check.patch);
      }
    }
    const patches: PatchGroupView[] = patchNames.map((name) => {
      const groupSlots: PatchSlotView[] = [];
      const groupVerdicts: PatchVerdict[] = [];
      app.slots.forEach((slot, index) => {
        if (!slot.checks.some((check) => check.patch === name)) return;
        const outcome = outcomes[index]!;
        const checks = outcome.view.checks.filter((check) => check.patch === name);
        groupSlots.push({ ...outcome.view, checks });
        // a file that could not be read is the file's own verdict; otherwise the
        // group's verdict is its own sentinels only -- a patch must not inherit
        // the failure of a different patch that happens to share the file.
        groupVerdicts.push(outcome.view.error ? outcome.verdict : worst(...checks.map(checkVerdict)));
      });
      return { name, verdict: worst(...groupVerdicts), slots: groupSlots };
    });

    const verdict = worst(...patches.map((patch) => patch.verdict));
    const detail = describePatches(patches, verdict);
    const reapply = reapplyOf(app);

    const previous = state.apps[app.id];
    if (previous && previous.verdict !== verdict) {
      // a drift row is read months later out of context, so unlike the banner it
      // carries the command with it -- except for an install that is simply gone,
      // where nothing was lost and the sentence would be a lie.
      let command = '';
      if (verdict === 'uninstalled') command = ' -- the install itself is gone, so no patch was lost';
      else if (verdict !== 'live' && reapply) command = ` -- put it back: ${reapply}`;
      events.push({ at: checkedAt, app: app.id, kind: 'verdict-changed', detail: `${previous.verdict} -> ${verdict}: ${detail}${command}` });
    }
    state.apps[app.id] = { verdict, at: checkedAt };

    apps.push({ id: app.id, label: app.label, what: app.what, reapply, verdict, detail, patches, slots });
  }

  if (dir) {
    try {
      await saveState(statePath(dir));
    } catch (err) {
      stateError = `${stateError ?? ''} ${statePath(dir)} could not be written -- ${(err as Error).message}`.trim();
    }
  }

  if (historyFile) {
    for (const event of events) {
      try {
        await appendHistory(historyFile, event);
      } catch (err) {
        historyError = `${historyFile} could not be written -- ${(err as Error).message}`;
      }
    }
    try {
      // the queued appends above resolve inside historyWrite; awaiting it keeps a
      // read of this poll's own rows honest.
      await historyWrite;
      history = (await readHistory(historyFile)).slice(-HISTORY_LIMIT).reverse();
    } catch (err) {
      if (err instanceof PatchError) historyError = `${err.message} -- ${err.hint}`;
      else if (!historyError) historyError = `${historyFile} could not be read -- ${(err as Error).message}`;
    }
  }

  return {
    checkedAt,
    apps,
    summary: {
      total: apps.length,
      live: apps.filter((a) => a.verdict === 'live').length,
      attention: apps.filter((a) => ATTENTION.includes(a.verdict)).length,
      uninstalled: apps.filter((a) => a.verdict === 'uninstalled').length,
    },
    history,
    historyFile,
    historyError,
    stateError,
    scanned,
    replayed,
  };
}

const DESCRIBE_VERDICT: Readonly<Record<PatchVerdict, string>> = {
  live: 'live',
  reverted: 'GONE -- the vendor file no longer carries the patch',
  partial: 'only partly applied',
  missing: 'the file is gone from a folder that still exists',
  unconfigured: 'no path configured',
  unreadable: 'could not be read',
  uninstalled: 'not installed on this machine any more',
};

const describeVerdict = (v: PatchVerdict): string => DESCRIBE_VERDICT[v];

/** one sentinel's own verdict: a counted literal that is gone is `reverted`,
 *  a literal that came back is `partial` (the patch is half applied), and a
 *  fuse or a whole-file hash has no in-between. */
function checkVerdict(check: PatchCheckView): PatchVerdict {
  if (check.ok) return 'live';
  switch (check.kind) {
    case 'marker':
      return check.found === 'x0' ? 'reverted' : 'partial';
    case 'absent':
      return 'partial';
    default:
      return 'reverted';
  }
}

/** the sentence under the app's name: which PATCH moved and what it reads
 *  now. the command that puts it back is NOT folded in here -- it travels as its
 *  own field, so the health banner stays scannable and the panel can render the
 *  command as one copyable line. */
function describePatches(patches: readonly PatchGroupView[], verdict: PatchVerdict): string {
  if (verdict === 'live') {
    return `all ${patches.length} patch(es) live`;
  }
  const broken = patches.filter((patch) => patch.verdict !== 'live');
  const unreadable = broken.filter((patch) => patch.slots.some((slot) => slot.error));
  if (unreadable.length > 0) {
    // the same missing file can sit under several patches -- name it once.
    const names = [...new Set(unreadable.flatMap((patch) => patch.slots.filter((slot) => slot.error).map((slot) => slot.label.split('/').pop() || slot.label)))];
    return `${unreadable.length} patch(es) cannot be checked (${names.join(', ')})`;
  }
  const failed = broken.reduce((n, patch) => n + patch.slots.reduce((m, slot) => m + slot.checks.filter((c) => !c.ok).length, 0), 0);
  return `${broken.length} patch(es) need attention (${failed} sentinel(s) missing) · e.g. ${broken[0]?.name ?? ''}`;
}

interface SlotOutcome {
  readonly verdict: PatchVerdict;
  readonly view: PatchSlotView;
  /** set when the fingerprint moved, so a drift row can be written. */
  readonly fileChanged: string | null;
}

/** one resolved counterpart of an identity check, stat'ed at scan time. */
interface IdentityPartner {
  readonly check: Extract<Check, { kind: 'identity' }>;
  readonly path: string | null;
  readonly fingerprint: string | null;
  readonly error: string | null;
}

function errorOutcome(key: string, slot: Slot, verdict: PatchVerdict, file: string | null, error: string): SlotOutcome {
  return {
    verdict,
    fileChanged: null,
    view: { key, label: slot.label, env: slot.env, file, size: null, modifiedAt: null, checks: [], fuse: null, error, reused: false, verifiedAt: null },
  };
}

/** 'here' / 'gone' / 'blocked' -- blocked means the directory might well exist and
 *  we simply were not allowed to find out, which must never be read as gone. */
type DirProbe = 'here' | 'gone' | 'blocked';

async function probeDir(dir: string): Promise<DirProbe> {
  try {
    return (await stat(dir)).isDirectory() ? 'here' : 'gone';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'blocked';
  }
}

/** ENOENT means two unrelated things here, and telling them apart is the whole
 *  difference between "a vendor ate my patch" and "i uninstalled this app last
 *  week":
 *    - the folder that should hold the target still stands -> something was
 *      removed or renamed underneath a live install. that is a blind spot and
 *      stays loud.
 *    - that folder is gone too -> the install itself is gone. nothing was
 *      overwritten; there is simply nothing left to watch.
 * `absent` may be a file or, for a glob slot, the directory being listed. walks
 * up to the deepest surviving ancestor so the row can name what is actually left
 * on disk instead of guessing at the user's intent. */
async function classifyAbsent(absent: string): Promise<{ verdict: PatchVerdict; left: string | null }> {
  const parent = dirname(absent);
  const probe = await probeDir(parent);
  if (probe !== 'gone') return { verdict: 'missing', left: probe === 'here' ? parent : null };
  let dir = parent;
  for (let hop = 0; hop < 24; hop += 1) {
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
    if ((await probeDir(dir)) === 'here') return { verdict: 'uninstalled', left: dir };
  }
  return { verdict: 'uninstalled', left: null };
}

async function absentOutcome(key: string, slot: Slot, absent: string): Promise<SlotOutcome> {
  const { verdict, left } = await classifyAbsent(absent);
  const parent = dirname(absent);
  const error =
    verdict === 'uninstalled'
      ? `${absent} is gone and so is the folder that held it (${parent})${left ? `; the deepest part of that path still on disk is ${left}` : '; no part of that path exists any more'} -- the install itself is gone, so this is NOT a lost patch: there is nothing left to watch. re-point ${slot.env} in apps/api/.env if it reinstalled somewhere else, or drop the target from the registry in apps/api/src/patches.ts if it is gone for good`
      : `${absent} is not there${left ? ` but ${left} still is` : ' and the folder above it could not be checked'} -- ${left ? 'the app is installed and this file is not, so it moved, was renamed or was half-uninstalled' : 'so either the file moved or the folder check was denied'}: that is a blind spot, not a clean bill of health. re-point ${slot.env} in apps/api/.env, or re-apply the patch`;
  return errorOutcome(key, slot, verdict, absent, error);
}

async function checkSlot(app: PatchApp, slot: Slot, force: boolean): Promise<SlotOutcome> {
  const key = `${app.id}/${slot.env}`;
  const raw = process.env[slot.env]?.trim() || null;

  let resolved: string;
  try {
    resolved = await resolveSlotFile(slot, raw);
  } catch (err) {
    if (err instanceof AbsentError) return absentOutcome(key, slot, err.absent);
    if (!(err instanceof PatchError)) throw err;
    return errorOutcome(key, slot, raw ? 'missing' : 'unconfigured', raw, `${err.message} -- ${err.hint}`);
  }

  let size: number;
  let mtimeMs: number;
  try {
    const info = await stat(resolved);
    size = info.size;
    mtimeMs = info.mtimeMs;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return await absentOutcome(key, slot, resolved);
    return errorOutcome(key, slot, 'unreadable', resolved, `${resolved} cannot be read -- ${(err as Error).message}`);
  }

  // an identity check compares this file against ANOTHER path, so the other
  // file's fingerprint belongs in this slot's fingerprint too: if cmd.exe moves
  // underneath a copied sethc.exe the pair is no longer identical, and the row
  // has to notice even though sethc.exe itself was never touched.
  const partners: IdentityPartner[] = [];
  for (const check of slot.checks) {
    if (check.kind !== 'identity') continue;
    const otherRaw = process.env[check.otherEnv]?.trim() || null;
    if (!otherRaw) {
      partners.push({ check, path: null, fingerprint: null, error: `${check.otherEnv} is not set in apps/api/.env, so there is nothing to compare ${resolved} against` });
      continue;
    }
    try {
      const info = await stat(otherRaw);
      partners.push({ check, path: otherRaw, fingerprint: `${info.size}:${Math.round(info.mtimeMs)}`, error: null });
    } catch (err) {
      partners.push({ check, path: otherRaw, fingerprint: null, error: `${otherRaw} cannot be read -- ${(err as Error).message}` });
    }
  }

  const fingerprint = `${size}:${Math.round(mtimeMs)}${partners.map((p) => `|${p.fingerprint ?? 'unreachable'}`).join('')}`;
  const modifiedAt = new Date(mtimeMs).toISOString();
  const previous = state.slots[key] ?? null;

  // the cheap path, and the whole reason this can sit in a 20s poll loop: nobody
  // wrote to this file since the last scan, so that scan's verdict -- counts and
  // all -- is still the truth and not one byte is re-read.
  //
  // a replay is only trustworthy while the registry still asks the same
  // questions, so a stored row whose needles no longer match this slot's is
  // discarded and the file is properly re-scanned.
  if (!force && previous && previous.fingerprint === fingerprint && matchesRegistry(previous, slot)) {
    return {
      verdict: previous.verdict,
      fileChanged: null,
      view: {
        key,
        label: slot.label,
        env: slot.env,
        file: resolved,
        size,
        modifiedAt,
        checks: previous.checks,
        fuse: previous.fuse,
        error: previous.error,
        reused: true,
        verifiedAt: previous.verifiedAt,
      },
    };
  }

  const verifiedAt = checkedAt();
  const checks: PatchCheckView[] = [];
  let verdict: PatchVerdict = 'live';
  let fuse: PatchFuseView | null = null;
  let error: string | null = null;

  const markers = slot.checks.filter(isNeedleCheck);
  if (markers.length > 0) {
    let hits: NeedleHit[] = [];
    try {
      hits = await scanNeedles(resolved, markers.map((m) => Buffer.from(m.needle, 'latin1')));
    } catch (err) {
      error = `${resolved} could not be scanned -- ${(err as Error).message}`;
      verdict = worst(verdict, 'unreadable');
    }
    markers.forEach((marker, i) => {
      const count = hits[i]?.count ?? -1;
      if (marker.kind === 'marker') {
        const ok = count >= marker.min;
        checks.push({ kind: 'marker', patch: marker.patch, note: marker.note ?? '', needle: marker.needle, ok, expect: `x>=${marker.min}`, found: count < 0 ? 'not read' : `x${count}` });
        if (!ok) verdict = worst(verdict, count === 0 ? 'reverted' : 'partial');
      } else {
        const ok = count === 0;
        checks.push({ kind: 'absent', patch: marker.patch, note: marker.note ?? '', needle: marker.needle, ok, expect: 'absent', found: count < 0 ? 'not read' : `x${count}` });
        if (!ok) verdict = worst(verdict, 'partial');
      }
    });
  }

  for (const check of slot.checks) {
    if (check.kind !== 'fuse') continue;
    if (error) {
      checks.push({ kind: 'fuse', patch: check.patch, note: check.note ?? '', needle: INTEGRITY_FUSE, ok: false, expect: `'${check.expectState}'`, found: 'not read' });
      continue;
    }
    try {
      const wire = await readFuseWire(resolved);
      fuse = { states: wire.states, names: wire.names, offset: wire.offset, wireVersion: wire.wireVersion, count: wire.count };
      // the fuse only blocks a patched archive while it is ENABLED. '0' is off,
      // '3' is removed, and a build with no such fuse cannot pin a header at
      // all -- all three mean the archive can boot.
      const ok = check.expectState === '0'
        ? !fuseEnforced(wire.integrityState)
        : wire.integrityState === check.expectState;
      checks.push({
        kind: 'fuse',
        patch: check.patch,
        note: check.note ?? '',
        needle: `${INTEGRITY_FUSE} (fuse ${wire.integrityIndex} of ${wire.count})`,
        ok,
        expect: `'${check.expectState}' (${stateName(check.expectState)})`,
        found: `'${wire.integrityState}' (${stateName(wire.integrityState)}) in ${wire.states} at offset ${wire.offset}`,
      });
      if (!ok) verdict = worst(verdict, 'reverted');
    } catch (err) {
      if (!(err instanceof PatchError)) throw err;
      error = `${err.message} -- ${err.hint}`;
      verdict = worst(verdict, 'unreadable');
    }
  }

  for (const partner of partners) {
    const check = partner.check;
    const needle = `identity:${check.otherEnv}`;
    if (partner.error || !partner.path) {
      checks.push({ kind: 'identity', patch: check.patch, note: check.note ?? '', needle, ok: false, expect: 'sha256 equal', found: partner.error ?? 'not read' });
      verdict = worst(verdict, partner.path ? 'unreadable' : 'unconfigured');
      continue;
    }
    try {
      const mine = await sha256File(resolved);
      const theirs = await sha256File(partner.path);
      const ok = mine === theirs;
      checks.push({
        kind: 'identity',
        patch: check.patch,
        note: check.note ?? '',
        needle,
        ok,
        expect: `sha256 == ${partner.path}`,
        found: ok ? `match ${mine.slice(0, 16)}` : `${mine.slice(0, 16)} != ${theirs.slice(0, 16)}`,
      });
      // a whole-file copy has no in-between: either it is still the copy or the
      // vendor (or Windows) put its own file back.
      if (!ok) verdict = worst(verdict, 'reverted');
    } catch (err) {
      checks.push({ kind: 'identity', patch: check.patch, note: check.note ?? '', needle, ok: false, expect: 'sha256 equal', found: `hashing failed -- ${(err as Error).message}` });
      verdict = worst(verdict, 'unreadable');
    }
  }

  state.slots[key] = { fingerprint, verdict, verifiedAt, checks, fuse, error };

  return {
    verdict,
    fileChanged: previous && previous.fingerprint !== fingerprint ? `${previous.fingerprint} -> ${fingerprint}` : null,
    view: {
      key,
      label: slot.label,
      env: slot.env,
      file: resolved,
      size,
      modifiedAt,
      checks,
      fuse,
      error,
      reused: false,
      verifiedAt,
    },
  };
}

let stamp = '';
function checkedAt(): string {
  // one timestamp per poll, so a replayed row and a freshly scanned row read the
  // same clock.
  if (!stamp) stamp = new Date().toISOString();
  return stamp;
}

function matchesRegistry(previous: SlotState, slot: Slot): boolean {
  const wanted = slot.checks.map(needleOf);
  if (wanted.length !== previous.checks.length) return false;
  if (!wanted.every((needle, i) => needle === previous.checks[i]!.needle)) return false;
  // the patch a sentinel belongs to is part of the registry too: a renamed or
  // regrouped patch must re-read the file, or a replayed row would carry the
  // old name (and the rows would group under a patch that no longer exists).
  return slot.checks.every((check, i) => previous.checks[i]!.patch === check.patch);
}

function needleOf(check: Check): string {
  switch (check.kind) {
    case 'marker':
    case 'absent':
      return check.needle;
    case 'fuse':
      return INTEGRITY_FUSE;
    case 'identity':
      return `identity:${check.otherEnv}`;
  }
}

function isNeedleCheck(check: Check): check is Extract<Check, { kind: 'marker' | 'absent' }> {
  return check.kind === 'marker' || check.kind === 'absent';
}

/** the health line the `patches` section reports: a count, then every target that
 *  is not live named with the one command that fixes it. an app that is simply
 *  uninstalled is named too, but in its own clause and never inside NOT live --
 *  it did not lose a patch, and the two readings send the user to completely
 *  different places. */
export function patchesDetail(report: PatchReport): string {
  const bad = report.apps.filter((a) => ATTENTION.includes(a.verdict));
  const gone = report.apps.filter((a) => a.verdict === 'uninstalled');
  const tally = `patches: ${report.summary.live}/${report.summary.total}`;
  const uninstalled = gone.length === 0 ? '' : `; ${gone.length} not installed (${gone.map((a) => a.label).join(', ')})`;
  if (bad.length === 0) {
    return `${tally} live; all registered patches verified${uninstalled}`;
  }
  return `${tally} live; ${bad.length} needing attention (${bad.map((a) => a.label).join(', ')})${uninstalled}`;
}

/** Test seam: forget the loaded fingerprints so a regression run measures for real. */
export function resetPatchCache(): void {
  state = { slots: {}, apps: {} };
  inflight = null;
  stamp = '';
}
