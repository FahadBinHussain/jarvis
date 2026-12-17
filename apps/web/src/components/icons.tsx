import type { ReactNode } from 'react';

/**
 * Every icon here moves -- tabs, buttons, status marks, brand. Static icons
 * are not allowed anywhere in this shell.
 */

export function YoutubeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="2" y="5" width="20" height="14" rx="4.5" className="ico-body" />
      <path d="M10.2 9.3 15.4 12l-5.2 2.7z" className="ico-play" />
    </svg>
  );
}

export function MailIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="2.5" y="5.5" width="19" height="13" rx="3" className="ico-body" />
      <path d="M3.4 7.4 12 13.6l8.6-6.2" className="ico-flap" />
    </svg>
  );
}

/** gmail subtab: envelope whose folded M keeps flapping, accent dot breathing. */
export function MailGmailIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="2.5" y="5.5" width="19" height="13" rx="3" className="ico-body" />
      <path d="M4.4 6.6v5.8l7.6 5 7.6-5V6.6" className="ico-flap" />
      <circle cx="19.3" cy="18.5" r="1.8" className="ico-spark-dot" />
    </svg>
  );
}

/** outlook subtab: the tile carrying a spinning O, beside its envelope. */
export function MailOutlookIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="2.6" y="4.4" width="13.6" height="15.2" rx="3.4" className="ico-body" />
      <circle cx="9.4" cy="12" r="3.4" className="ico-ring" />
      <rect x="16.4" y="8.2" width="5.2" height="7.4" rx="1.7" className="ico-body" />
      <path d="M17 9.3l2 1.6 2-1.6" className="ico-flap" />
    </svg>
  );
}

/** phone tab: handset outline, the screen dot breathing = the stream is live. */
export function PhoneIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="7" y="2.5" width="10" height="19" rx="2.5" className="ico-body" />
      <rect x="9" y="5.5" width="6" height="11" rx="1" className="ico-body" />
      <circle cx="12" cy="8.5" r="1.6" className="ico-spark-dot" />
      <rect x="10.5" y="18.6" width="3" height="1.2" rx="0.6" className="ico-body" />
    </svg>
  );
}

/** the composite tab: a spark, because one entry stands in for several jobs. */
export function AiStudioIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <path
        d="M11 3.4 12.7 9.3 18.6 11 12.7 12.7 11 18.6 9.3 12.7 3.4 11 9.3 9.3z"
        className="ico-spark"
      />
      <circle cx="18.6" cy="5.4" r="1.5" className="ico-spark-dot" />
      <circle cx="6" cy="18.4" r="1.1" className="ico-spark-dot ico-delay" />
    </svg>
  );
}

/** title gate: rules of text with a caret that keeps blinking. */
export function TitleIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="4" y="6" width="16" height="2.4" rx="1.2" className="ico-line" />
      <rect x="4" y="10.8" width="11.5" height="2.4" rx="1.2" className="ico-line ico-delay" />
      <rect x="4" y="15.6" width="7" height="2.4" rx="1.2" className="ico-caret" />
    </svg>
  );
}

/** game gate: a die that rocks on its corner. */
export function GameIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <g className="ico-roll">
        <rect x="4.6" y="4.6" width="14.8" height="14.8" rx="3.6" className="ico-body" />
        <circle cx="9" cy="9" r="1.5" className="ico-pip" />
        <circle cx="12" cy="12" r="1.5" className="ico-pip ico-delay" />
        <circle cx="15" cy="15" r="1.5" className="ico-pip ico-delay-2" />
      </g>
    </svg>
  );
}

/** date gate: a calendar with today pulsing. */
export function DateIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="3.6" y="5.6" width="16.8" height="13.8" rx="2.6" className="ico-body" />
      <path d="M3.6 10.2h16.8M8.2 3.6v3.2M15.8 3.6v3.2" className="ico-stroke" />
      <circle cx="12" cy="15" r="1.9" className="ico-day" />
    </svg>
  );
}

/** image batch: a picture whose ridge redraws itself. */
export function ImageIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="3.5" y="5" width="17" height="14" rx="2.6" className="ico-body" />
      <circle cx="8.9" cy="9.9" r="1.7" className="ico-sun" />
      <path d="M4.6 17.6 9.9 12.9l3.3 2.9 2.6-2.1 3.6 3.9" className="ico-ridge" />
    </svg>
  );
}

/** audio batch: sound wave bars that pulse and oscillate. */
export function AudioIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="3.5" y="9.5" width="2.2" height="5" rx="1.1" className="ico-wave" />
      <rect x="7.5" y="6" width="2.2" height="12" rx="1.1" className="ico-wave ico-delay" />
      <rect x="11.5" y="3.5" width="2.2" height="17" rx="1.1" className="ico-wave" />
      <rect x="15.5" y="7" width="2.2" height="10" rx="1.1" className="ico-wave ico-delay-2" />
      <rect x="19.5" y="9.5" width="2.2" height="5" rx="1.1" className="ico-wave ico-delay" />
    </svg>
  );
}

/** rename workflow: a title bar rewriting itself, pencil drawing beside it. */
export function RenameIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="3.8" y="5" width="10.2" height="2.5" rx="1.25" className="ico-line" />
      <rect x="3.8" y="9.8" width="6.6" height="2.5" rx="1.25" className="ico-line ico-delay" />
      <path d="M17.4 3.9l2.7 2.7-8.8 8.8-3.2.9.9-3.2z" className="ico-stroke ico-ridge" />
    </svg>
  );
}

/** playlist workflow: a queue of rows feeding the live slot. */
export function PlaylistIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="3.6" y="4.6" width="16.6" height="2.6" rx="1.3" className="ico-line" />
      <rect x="3.6" y="10.6" width="12.2" height="2.6" rx="1.3" className="ico-line ico-delay" />
      <rect x="3.6" y="16.6" width="8" height="2.6" rx="1.3" className="ico-line ico-delay-2" />
      <circle cx="19.2" cy="17.9" r="2.2" className="ico-pip" />
    </svg>
  );
}

/** description workflow: copy being stripped, a clean-up spark at the end. */
export function DescriptionIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="3.8" y="4.8" width="16.4" height="2.4" rx="1.2" className="ico-line" />
      <rect x="3.8" y="10" width="16.4" height="2.4" rx="1.2" className="ico-line ico-delay" />
      <rect x="3.8" y="15.2" width="7.4" height="2.4" rx="1.2" className="ico-line ico-delay-2" />
      <path
        d="M19.4 13.6 20.05 15.75 22.2 16.4 20.05 17.05 19.4 19.2 18.75 17.05 16.6 16.4 18.75 15.75z"
        className="ico-spark"
      />
    </svg>
  );
}

/** the log tail: streaming rules with a caret that keeps blinking. */
export function LogIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="4" y="5.4" width="14" height="2.2" rx="1.1" className="ico-line" />
      <rect x="4" y="10.9" width="9.5" height="2.2" rx="1.1" className="ico-line ico-delay" />
      <rect x="4" y="16.4" width="12.5" height="2.2" rx="1.1" className="ico-line ico-delay-2" />
      <path d="M18.6 15.2 21.4 18l-2.8 2.8" className="ico-stroke ico-caret" />
    </svg>
  );
}

/** proton tab: a shield with a path redrawing itself and a pulsing exit node. */
export function ProtonIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <path d="M12 3 4.6 6v5.6c0 4.3 3 7.4 7.4 9.4 4.4-2 7.4-5.1 7.4-9.4V6z" className="ico-body" />
      <path d="M8.4 12.2 11 14.8l4.8-5" className="ico-ridge" />
      <circle cx="18.6" cy="4.6" r="1.6" className="ico-spark-dot" />
    </svg>
  );
}

/** minimax code subtab: the account list swapping one row through a turning ring. */
export function MinimaxIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="2.4" y="4.6" width="12.6" height="3.4" rx="1.7" className="ico-minimax-row" />
      <rect x="2.4" y="10.3" width="8.8" height="3.4" rx="1.7" className="ico-minimax-row ico-delay" />
      <rect x="2.4" y="16" width="6" height="3.4" rx="1.7" className="ico-minimax-row ico-delay-2" />
      <g className="ico-minimax-ring">
        <path d="M21.2 15.6a3.6 3.6 0 1 1-4.8-2.7" className="ico-stroke" />
        <path d="M21.2 12v2h-2" className="ico-stroke" />
      </g>
    </svg>
  );
}

/** adcode subtab: an editor window whose code marks scan, beside the swap arrow
 *  that turns -- the IDE on one side, the sign-in it swaps on the other. */
export function AdcodeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="2.6" y="4.4" width="14.6" height="14.8" rx="2.8" className="ico-body" />
      <path d="M8.6 9 6.4 11.8l2.2 2.8" className="ico-stroke ico-adcode-brace" />
      <path d="M11.4 9 13.6 11.8l-2.2 2.8" className="ico-stroke ico-adcode-brace ico-delay" />
      <rect x="6.4" y="15.4" width="5.4" height="1.6" rx="0.8" className="ico-caret" />
      <g className="ico-adcode-key">
        <path d="M20.9 15.4a3.1 3.1 0 1 1-4.4.4" className="ico-stroke" />
        <path d="M20.9 12.4v3h-3" className="ico-stroke" />
      </g>
    </svg>
  );
}

/** trae subtab: an editor window whose session swaps through a turning arrow --
 *  Trae reads its one token file once per launch, so the swap is the switch.
 *  the code marks scan while the arrow turns. */
export function TraeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="2.6" y="4.4" width="13.6" height="14.8" rx="2.8" className="ico-body" />
      <rect x="5.6" y="8.2" width="7.6" height="1.6" rx="0.8" className="ico-trae-mark" />
      <rect x="5.6" y="11.6" width="4.8" height="1.6" rx="0.8" className="ico-caret" />
      <g className="ico-trae-swap">
        <path d="M20.6 9.4a3.1 3.1 0 0 1 0 4.6" className="ico-stroke" />
        <path d="M19.2 8.2v3.1h3.1" className="ico-stroke" />
      </g>
    </svg>
  );
}

/** antigravity subtab: the IDE window beside a key turning in its ring -- the
 *  whole signed-in session is ONE credential in the windows credential manager
 *  that the language server reads once per launch, so the swap IS the switch.
 *  the key lifts as the ring turns. */
export function AntigravityIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <rect x="2.6" y="4.4" width="13.6" height="14.8" rx="2.8" className="ico-body" />
      <g className="ico-antigravity-key">
        <circle cx="8.6" cy="10.6" r="2.5" className="ico-stroke" />
        <path d="M10.5 12.5 14.4 16.4" className="ico-stroke" />
        <path d="M13.1 15.1 12.2 16" className="ico-stroke" />
      </g>
      <g className="ico-antigravity-ring">
        <path d="M20.8 9.6a3.2 3.2 0 1 1-1.7-2.8" className="ico-stroke" />
        <path d="M19.5 6.6v3.2h3.2" className="ico-stroke" />
      </g>
    </svg>
  );
}

/** accounts pool: several accounts held in one group, the links between them
 *  redrawing themselves. the parent mark for the tab that groups a per-service
 *  account store under one entry. */
export function AccountsPoolIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <path d="M8.6 8.2h6.8M7.4 10.4 10.6 15.4M16.6 10.4 13.4 15.4" className="ico-ridge" />
      <circle cx="6.4" cy="7.4" r="2.7" className="ico-pip" />
      <circle cx="17.6" cy="7.4" r="2.7" className="ico-pip ico-delay" />
      <circle cx="12" cy="17.2" r="2.7" className="ico-pip ico-delay-2" />
    </svg>
  );
}

/** patch monitor: the vendor file the update keeps rewriting, a bandage holding
 *  the crack shut, and a scan line sweeping it -- watching is the whole job, so
 *  the line never stops moving. */
export function PatchesIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <path d="M6.2 3.4h7.4l4.2 4.2v12.8H6.2z" className="ico-body" />
      <path d="M9.6 9.6 12.4 12l-2.8 2.4" className="ico-stroke ico-ridge" />
      <g className="ico-roll">
        <rect x="5.4" y="12.6" width="12" height="4.4" rx="2.2" className="ico-patch-strip" />
        <circle cx="8.6" cy="14.8" r="0.75" className="ico-patch-hole" />
        <circle cx="14.2" cy="14.8" r="0.75" className="ico-patch-hole ico-delay" />
      </g>
      <rect x="12.4" y="5.4" width="5.4" height="1.3" rx="0.65" className="ico-patch-scan" />
      <circle cx="19.6" cy="4.4" r="1.5" className="ico-spark-dot" />
    </svg>
  );
}

/** the agents.md sync: one source sheet, and the copies it fans out to on the
 *  right. the copies keep breathing and a pulse travels between them, because
 *  the copies ARE the thing being watched -- a static pair of pages would say
 *  "sync" without saying "sync, right now, and it moved". */
export function AgentsMdIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <path d="M3.4 3.2h7.8l3.4 3.4v13.6H3.4z" className="ico-body" />
      <path d="M11.2 3.2v3.4h3.4" className="ico-stroke" />
      <path d="M6.2 10.6h5.8M6.2 13.4h5.8M6.2 16.2h3.4" className="ico-stroke ico-ridge" />
      <g className="ico-agents-copy">
        <rect x="16.4" y="5.4" width="5" height="6.4" rx="1.3" className="ico-agents-sheet" />
      </g>
      <g className="ico-agents-copy ico-delay">
        <rect x="16.4" y="14.6" width="5" height="5.4" rx="1.3" className="ico-agents-sheet" />
      </g>
      <circle cx="14.1" cy="11.8" r="1.25" className="ico-agents-pulse" />
    </svg>
  );
}

/** the github tab: a git graph -- a trunk, a branch off it, and the commits
 *  as nodes. a pulse travels the branch, because the tab is about work in
 *  flight, not a static logo. */
export function GithubIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <path d="M6.4 7.4v9.2" className="ico-gh-line" />
      <path d="M6.4 12h7.2a2.3 2.3 0 0 0 2.3-2.3V9" className="ico-gh-line" />
      <circle cx="6.4" cy="5.3" r="2.2" className="ico-gh-node" />
      <circle cx="6.4" cy="18.7" r="2.2" className="ico-gh-node ico-delay-2" />
      <circle cx="17.6" cy="7.2" r="2.2" className="ico-gh-node ico-delay" />
      <circle cx="11.6" cy="12" r="1.35" className="ico-gh-pulse" />
    </svg>
  );
}

/** one project inside the github tab: a repo box with a live node on it. every
 *  project gets this mark until it has artwork of its own, so the next ten
 *  need no drawing. */
export function ProjectIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico" aria-hidden="true">
      <path d="M4.4 6.6 12 3.4l7.6 3.2v10.8L12 20.6l-7.6-3.2z" className="ico-body ico-project-box" />
      <path d="M4.4 6.6 12 9.8l7.6-3.2M12 9.8v10.8" className="ico-gh-line" />
      <circle cx="12" cy="9.8" r="1.35" className="ico-gh-pulse" />
    </svg>
  );
}

/** designed default for an id that has no bespoke artwork yet -- still moves. */
export function GenericIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-generic" aria-hidden="true">
      <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4z" className="ico-body ico-hex" />
      <path d="M12 2.8v9.4M20 7.4l-8 4.8M4 7.4l8 4.8" className="ico-stroke ico-hex-inner" />
      <circle cx="12" cy="12.2" r="1.8" className="ico-core" />
    </svg>
  );
}

export function RefreshIcon({ spinning }: { spinning: boolean }): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className={`ico ${spinning ? 'ico-spin-fast' : 'ico-spin-slow'}`} aria-hidden="true">
      <path d="M20 12a8 8 0 1 1-2.6-5.9" className="ico-stroke" />
      <path d="M20 4v4.4h-4.4" className="ico-stroke" />
    </svg>
  );
}

/** the overflow chevron: two arrows that lean right when the strip overflows,
 * so the button never reads as a static glyph. */
export function MoreIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-more" aria-hidden="true">
      <path d="M9.5 5.2 16 12l-6.5 6.8" className="ico-stroke ico-more-front" />
      <path d="M4.5 5.2 11 12l-6.5 6.8" className="ico-stroke ico-more-back" />
    </svg>
  );
}

/** the section switcher: a lens that sweeps, and a handle that taps. */
export function SearchIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-search" aria-hidden="true">
      <circle cx="10.4" cy="10.4" r="6.1" className="ico-stroke ico-search-lens" />
      <path d="M15 15 20.6 20.6" className="ico-stroke ico-search-handle" />
    </svg>
  );
}

export function ClockPulseIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-pulse" aria-hidden="true" width="12" height="12">
      <circle cx="12" cy="12" r="9" className="ico-stroke" />
      <path d="M12 7v5l3.2 2" className="ico-stroke" />
    </svg>
  );
}

/** the tick a checkbox draws once it is set. it lives in the shell set rather
 *  than the mail pane's, because the account pools tick rows too -- the mail
 *  pane keeps its own copy for its own list. the motion is the box's: the tick
 *  scales in from 0.6 on check (`accounts-chk`), so it is never a static glyph. */
export function CheckIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-check" aria-hidden="true" width="11" height="11">
      <path
        d="M20 6 9 17l-5-5"
        stroke="currentColor"
        strokeWidth="3.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

/** Theme switcher icon: animated sun in light mode (spinning rays), animated moon in dark mode (twinkling stars) */
export function ThemeIcon({ theme }: { theme: 'dark' | 'light' }): ReactNode {
  if (theme === 'light') {
    return (
      <svg viewBox="0 0 24 24" className="ico ico-theme-sun" aria-hidden="true">
        <circle cx="12" cy="12" r="4.2" className="ico-sun-core" />
        <g className="ico-sun-rays">
          <path
            d="M12 2.5v2.8M12 18.7V21.5M2.5 12h2.8M18.7 12H21.5M5.3 5.3l2 2M16.7 16.7l2 2M5.3 18.7l2-2M16.7 7.3l2-2"
            className="ico-stroke"
          />
        </g>
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 24 24" className="ico ico-theme-moon" aria-hidden="true">
      <path
        d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z"
        className="ico-body ico-moon-rock"
      />
      <circle cx="18.5" cy="5.5" r="1.3" className="ico-spark-dot" />
      <circle cx="15.2" cy="9.8" r="0.9" className="ico-spark-dot ico-delay" />
    </svg>
  );
}

/** bird's-eye tab: an eye with sweeping radar crosshair and shifting pupil */
export function BirdsEyeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-birdseye" aria-hidden="true">
      <path
        d="M2.2 12c2.8-5.2 6.3-7.8 9.8-7.8s7 2.6 9.8 7.8c-2.8 5.2-6.3 7.8-9.8 7.8s-7-2.6-9.8-7.8z"
        className="ico-birdseye-outline"
      />
      <circle cx="12" cy="12" r="4.2" className="ico-birdseye-iris" />
      <circle cx="12" cy="12" r="1.8" className="ico-birdseye-pupil" />
      <path d="M12 2.2v2.2M12 19.6v2.2M2 12h2.2M19.8 12H22" className="ico-birdseye-scan" />
    </svg>
  );
}

export function FlameStreakIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-flame" aria-hidden="true">
      <path
        d="M12 2c-.5 2.5-2.5 4.5-4 6.5-1.8 2.4-2.5 4.8-2 7.5.7 3.5 3.8 6 7.5 6s6.8-2.5 7.5-6c.5-2.7-.2-5.1-2-7.5-1.5-2-3.5-4-4-6.5-.5 2-2 3.5-3 4.5-1-1-1.5-2.5-1.5-4z"
        className="ico-flame-outer"
      />
      <path
        d="M12 9c-1 1.5-1.5 2.5-1.5 3.5 0 1.5 1 2.5 2 2.5s2-1 2-2.5c0-1-.5-2-1.5-3.5-.5.7-.8 1-.8 1s-.2-.3-.2-1z"
        className="ico-flame-inner"
      />
    </svg>
  );
}

export function PointsSparkleIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-points-sparkle" aria-hidden="true">
      <path
        d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4z"
        className="ico-spark-core"
      />
      <circle cx="19" cy="5" r="1.5" className="ico-spark-dot" />
      <circle cx="5" cy="19" r="1.2" className="ico-spark-dot ico-delay" />
    </svg>
  );
}

export function CursorIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-cursor" aria-hidden="true">
      <polygon points="12,2.2 19.8,6.8 12,11.2 4.2,6.8" className="ico-cursor-top" />
      <polygon points="4.2,6.8 12,11.2 12,20.8 4.2,16.2" className="ico-cursor-left" />
      <polygon points="12,11.2 19.8,6.8 19.8,16.2 12,20.8" className="ico-cursor-right" />
      <circle cx="12" cy="11.2" r="1.6" className="ico-cursor-core" />
      <circle cx="12" cy="2.2" r="1.2" className="ico-spark-dot ico-cursor-spark" />
    </svg>
  );
}

export function KiroIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-kiro" aria-hidden="true">
      <circle cx="12" cy="12" r="8.8" className="ico-ring" />
      <polygon points="12,4.8 14.6,12 12,19.2 9.4,12" className="ico-kiro-needle" />
      <circle cx="12" cy="12" r="1.8" className="ico-kiro-center" />
      <circle cx="12" cy="4.8" r="1.2" className="ico-spark-dot" />
    </svg>
  );
}

export function QoderIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-qoder" aria-hidden="true">
      <circle cx="11.5" cy="11.5" r="7.2" className="ico-ring" />
      <line x1="16" y1="16" x2="20" y2="20" className="ico-stroke ico-qoder-tail" />
      <circle cx="11.5" cy="11.5" r="3" className="ico-qoder-core" />
      <circle cx="11.5" cy="4.3" r="1.2" className="ico-spark-dot" />
    </svg>
  );
}

export function ZcodeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-zcode" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="4" className="ico-body" />
      <path d="M7.5 7.5h9l-9 9h9" className="ico-stroke ico-zcode-z" />
      <circle cx="16.5" cy="16.5" r="1.2" className="ico-spark-dot" />
    </svg>
  );
}

export function FreebuffIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-freebuff" aria-hidden="true">
      <path d="M12 3.5 19 6.5v6c0 4.5-3.5 7.5-7 8.5-3.5-1-7-4-7-8.5v-6z" className="ico-body" />
      <path d="M8.5 10.5h7M8.5 13.5h7" className="ico-stroke ico-ridge" />
      <circle cx="12" cy="7" r="1.2" className="ico-spark-dot" />
    </svg>
  );
}

export function CheckmarkDoneIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-check-pulse" aria-hidden="true">
      <circle cx="12" cy="12" r="9" className="ico-ring" />
      <path d="M7.5 12.5l3 3 6-6" className="ico-stroke" />
    </svg>
  );
}

export function BrandIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-brand" aria-hidden="true">
      <circle cx="12" cy="12" r="9" className="ico-ring ico-brand-ring" />
      <circle cx="12" cy="12" r="5.5" className="ico-body ico-brand-middle" />
      <circle cx="12" cy="12" r="2.5" className="ico-core ico-brand-core" />
      <circle cx="12" cy="3" r="1.4" className="ico-spark-dot ico-brand-orb" />
    </svg>
  );
}

/** vault tab: a heavy security vault door with a turning combination dial and lock bolts */
export function VaultIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-vault" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="4" className="ico-body" />
      <circle cx="12" cy="12" r="5.2" className="ico-vault-dial" />
      <g className="ico-vault-spokes">
        <line x1="12" y1="12" x2="12" y2="7.5" className="ico-stroke" />
        <line x1="12" y1="12" x2="15.8" y2="14.2" className="ico-stroke" />
        <line x1="12" y1="12" x2="8.2" y2="14.2" className="ico-stroke" />
      </g>
      <circle cx="12" cy="12" r="1.6" className="ico-vault-center" />
      <circle cx="6" cy="6" r="0.9" className="ico-vault-bolt" />
      <circle cx="18" cy="6" r="0.9" className="ico-vault-bolt" />
      <circle cx="6" cy="18" r="0.9" className="ico-vault-bolt" />
      <circle cx="18" cy="18" r="0.9" className="ico-vault-bolt" />
    </svg>
  );
}

export function DatabasesIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-databases" aria-hidden="true">
      <ellipse cx="12" cy="5.2" rx="7.8" ry="2.6" className="ico-db-cap" />
      <path d="M4.2 5.2v4.8c0 1.4 3.5 2.6 7.8 2.6s7.8-1.2 7.8-2.6V5.2" className="ico-db-tier" />
      <path d="M4.2 10v4.8c0 1.4 3.5 2.6 7.8 2.6s7.8-1.2 7.8-2.6V10" className="ico-db-tier" />
      <path d="M4.2 14.8v4c0 1.4 3.5 2.6 7.8 2.6s7.8-1.2 7.8-2.6v-4" className="ico-db-tier" />
      <circle cx="16.5" cy="11.2" r="0.9" className="ico-db-led" />
      <circle cx="16.5" cy="16" r="0.9" className="ico-db-led ico-delay" />
    </svg>
  );
}

export function SupabaseIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-supabase" aria-hidden="true">
      <path
        d="M13.2 2.8 4.6 13.8h7.2L10.6 21.6l8.8-11.4h-7.2z"
        className="ico-supabase-bolt"
      />
      <circle cx="12" cy="12.2" r="1.4" className="ico-supabase-spark" />
    </svg>
  );
}

export function NeonIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-neon" aria-hidden="true">
      <path
        d="M12 3.8a1.6 1.6 0 0 1 1.4.8l6.4 11.6a1.6 1.6 0 0 1-1.4 2.4H5.6a1.6 1.6 0 0 1-1.4-2.4l6.4-11.6a1.6 1.6 0 0 1 1.4-.8z"
        className="ico-neon-tube"
      />
      <circle cx="12" cy="12" r="1.6" className="ico-neon-core" />
    </svg>
  );
}

export function DeploymentsIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-deployments" aria-hidden="true">
      <path
        d="M6.5 17.5H6a4 4 0 0 1-.8-7.9 5.5 5.5 0 0 1 10.6-1.6 4.5 4.5 0 0 1 3.2 7.5H17.5"
        className="ico-cloud-body"
      />
      <path d="M12 18.5V11m0 0-3 3m3-3 3 3" className="ico-rocket-arrow" />
      <circle cx="12" cy="7" r="1.2" className="ico-deploy-pulse" />
    </svg>
  );
}

export function VercelIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-vercel" aria-hidden="true">
      <path d="M12 2.8 21.6 19.8H2.4z" className="ico-vercel-triangle" />
      <polygon points="12,6.5 18,17.5 6,17.5" className="ico-vercel-inner" />
      <circle cx="12" cy="14" r="1.4" className="ico-vercel-spark" />
    </svg>
  );
}

export function RenderIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-render" aria-hidden="true">
      <path
        d="M4.5 18V6a2 2 0 0 1 2-2h4a5.5 5.5 0 0 1 5.5 5.5v.5a5.5 5.5 0 0 1-5.5 5.5H8.5v2.5a2 2 0 0 1-4 0z"
        className="ico-render-shape"
      />
      <path d="M14 14.5l4.5 4.5" className="ico-render-leg" />
      <circle cx="10.5" cy="9.5" r="1.5" className="ico-render-node" />
    </svg>
  );
}

const ICONS: Record<string, () => ReactNode> = {
  'birds-eye': BirdsEyeIcon,
  youtube: YoutubeIcon,
  proton: ProtonIcon,
  vault: VaultIcon,
  databases: DatabasesIcon,
  'databases-supabase': SupabaseIcon,
  'databases-neon': NeonIcon,
  deployments: DeploymentsIcon,
  'deployments-vercel': VercelIcon,
  'deployments-render': RenderIcon,
  'accounts-pool': AccountsPoolIcon,
  'minimax-code': MinimaxIcon,
  adcode: AdcodeIcon,
  trae: TraeIcon,
  antigravity: AntigravityIcon,
  mail: MailIcon,
  'mail-gmail': MailGmailIcon,
  'mail-outlook': MailOutlookIcon,
  aistudio: AiStudioIcon,
  'aistudio-title': TitleIcon,
  'aistudio-game': GameIcon,
  'aistudio-date': DateIcon,
  'aistudio-image': ImageIcon,
  'aistudio-audio': AudioIcon,
  phone: PhoneIcon,
  'youtube-rename': RenameIcon,
  'youtube-playlist': PlaylistIcon,
  'youtube-description': DescriptionIcon,
  patches: PatchesIcon,
  'agents-md': AgentsMdIcon,
  cursor: CursorIcon,
  kiro: KiroIcon,
  qoder: QoderIcon,
  zcode: ZcodeIcon,
  freebuff: FreebuffIcon,
  github: GithubIcon,
};

/** Adding a section to the manifest is enough on its own; artwork is optional
 *  and plugs in here. Nothing falls back to a static mark. */
export function renderSectionIcon(id: string): ReactNode {
  const Icon = ICONS[id];
  if (Icon) return <Icon />;
  // a github project: every repo wears the same mark until it has artwork of
  // its own, so the next ten projects do not each need a drawing.
  if (id.startsWith('github-')) return <ProjectIcon />;
  return <GenericIcon />;
}
