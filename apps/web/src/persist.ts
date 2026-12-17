/**
 * Tab position memory + the cached section manifest: the last section tab and
 * composite subtab survive a browser reload, and the last /api/sections
 * payload is snapshotted so a reload paints the shell instead of a skeleton.
 * Writes happen on every real change, reads only at mount, so a restored
 * position cannot fight a later default (a removed section or chip still falls
 * back to the shell's own ranking -- stale config, not a failure).
 *
 * the manifest snapshot is labelled wherever it is used (tally + statusbar say
 * "cached ... checking") and is replaced by the first successful fetch; a
 * failed re-check keeps it on screen with a red bar instead of dropping the
 * whole shell back to the error page.
 *
 * localStorage is the one thing here the browser can deny outright. A silent
 * no-op would read as "the feature is broken", so every failure is kept in a
 * module-level issue string and the statusbar prints it verbatim.
 */
import type { SectionDescriptor } from '@monitor/contracts';
import type { MinimaxPayload, MinimaxSigninPayload } from './api';

const PREFIX = 'monitor:';

export const TAB_KEY = `${PREFIX}tab`;
export const THEME_KEY = `${PREFIX}theme`;
/** one-time marker: the old build stored a 'dark'/'light' default that was not a choice. */
export const THEME_MIGRATED_KEY = `${PREFIX}theme:migrated`;
export const SECTIONS_KEY = `${PREFIX}sections`;
export const subtabKey = (parentId: string): string => `${PREFIX}subtab:${parentId}`;

/**
 * 'auto' = follow the operating system's light/dark setting, live.
 * 'light' / 'dark' = the user picked it by hand and it wins.
 */
export type ThemeMode = 'auto' | 'light' | 'dark';
/** what 'auto' resolved to right now -- the only thing the DOM ever sees. */
export type ResolvedTheme = 'light' | 'dark';

export function readTheme(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_KEY);
    // ONE-TIME migration. the old build wrote 'dark' into storage on EVERY
    // load, even when the user never touched the toggle, so a stored value
    // there is the old default, not a decision. those become 'auto' once, and
    // from then on a stored value IS a decision and is respected.
    if (!window.localStorage.getItem(THEME_MIGRATED_KEY)) {
      window.localStorage.setItem(THEME_MIGRATED_KEY, '1');
      if (raw === 'light' || raw === 'dark') {
        window.localStorage.setItem(THEME_KEY, 'auto');
        return 'auto';
      }
    }
    if (raw === 'auto' || raw === 'light' || raw === 'dark') return raw;
  } catch (err) {
    fail('reading', THEME_KEY, err);
  }
  return 'auto';
}

export function writeTheme(theme: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch (err) {
    fail('writing', THEME_KEY, err);
  }
}

/** what the OS asks for right now. */
export function systemTheme(): ResolvedTheme {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** the OS theme changing is a live event, not a reload: subscribe to it. */
export function onSystemThemeChange(listener: (theme: ResolvedTheme) => void): () => void {
  let mq: MediaQueryList;
  try {
    mq = window.matchMedia('(prefers-color-scheme: light)');
  } catch {
    return () => {};
  }
  const handler = () => listener(mq.matches ? 'light' : 'dark');
  mq.addEventListener('change', handler);
  return () => mq.removeEventListener('change', handler);
}

let issue: string | null = null;
const listeners = new Set<(value: string | null) => void>();

export function storageIssue(): string | null {
  return issue;
}

export function onStorageIssue(listener: (value: string | null) => void): () => void {
  listeners.add(listener);
  listener(issue);
  return () => {
    listeners.delete(listener);
  };
}

function fail(action: string, key: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  issue = `browser storage is off -- ${action} "${key}" failed: ${message}`;
  for (const listener of listeners) listener(issue);
}

export function readPosition(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch (err) {
    fail('reading', key, err);
    return null;
  }
}

export function writePosition(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch (err) {
    fail('writing', key, err);
  }
}

export interface CachedSections {
  at: number;
  sections: SectionDescriptor[];
}

/** the last successful /api/sections payload, or null when there is none.
 *  a corrupt entry is dropped (and reported) rather than served as truth --
 *  a manifest that shape-checks wrong would render sections without ids. */
export function readCachedSections(): CachedSections | null {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(SECTIONS_KEY);
  } catch (err) {
    fail('reading', SECTIONS_KEY, err);
    return null;
  }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<CachedSections> | null;
    if (
      !value ||
      typeof value.at !== 'number' ||
      !Array.isArray(value.sections) ||
      value.sections.some((section) => !section || typeof section.id !== 'string')
    ) {
      throw new Error('unexpected shape (need { at: number, sections: [{ id, ... }] })');
    }
    return { at: value.at, sections: value.sections };
  } catch (err) {
    fail('parsing', SECTIONS_KEY, err);
    try {
      window.localStorage.removeItem(SECTIONS_KEY);
    } catch {
      // the reported issue above is the actionable half; a stuck corrupt key
      // only costs one more parse report on the next load.
    }
    return null;
  }
}

export function writeCachedSections(sections: SectionDescriptor[]): void {
  try {
    window.localStorage.setItem(SECTIONS_KEY, JSON.stringify({ at: Date.now(), sections }));
  } catch (err) {
    fail('writing', SECTIONS_KEY, err);
  }
}

export const MINIMAX_PROFILES_KEY = `${PREFIX}minimax:profiles`;
export const MINIMAX_SIGNIN_KEY = `${PREFIX}minimax:signin`;

export function readCachedMinimaxProfiles(): MinimaxPayload | null {
  try {
    const raw = window.localStorage.getItem(MINIMAX_PROFILES_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as MinimaxPayload | null;
    if (value && Array.isArray(value.profiles)) return value;
  } catch (err) {
    fail('reading', MINIMAX_PROFILES_KEY, err);
  }
  return null;
}

export function writeCachedMinimaxProfiles(data: MinimaxPayload): void {
  try {
    window.localStorage.setItem(MINIMAX_PROFILES_KEY, JSON.stringify(data));
  } catch (err) {
    fail('writing', MINIMAX_PROFILES_KEY, err);
  }
}

export function readCachedMinimaxSignin(): MinimaxSigninPayload | null {
  try {
    const raw = window.localStorage.getItem(MINIMAX_SIGNIN_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as MinimaxSigninPayload | null;
    if (value && Array.isArray(value.rows) && typeof value.timezoneId === 'string') {
      return value;
    }
  } catch (err) {
    fail('reading', MINIMAX_SIGNIN_KEY, err);
  }
  return null;
}

export const MINIMAX_SIGNIN_EVENT = 'monitor:minimax-signin-updated';

export function writeCachedMinimaxSignin(data: MinimaxSigninPayload): void {
  try {
    window.localStorage.setItem(MINIMAX_SIGNIN_KEY, JSON.stringify(data));
    window.dispatchEvent(new CustomEvent(MINIMAX_SIGNIN_EVENT, { detail: data }));
  } catch (err) {
    fail('writing', MINIMAX_SIGNIN_KEY, err);
  }
}

const TAB_ORDER_KEY = 'monitor.tabOrder.v1';

export function readTabOrder(): string[] {
  try {
    const raw = window.localStorage.getItem(TAB_ORDER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function writeTabOrder(order: readonly string[]): void {
  try {
    window.localStorage.setItem(TAB_ORDER_KEY, JSON.stringify(order));
  } catch (err) {
    fail('writing', TAB_ORDER_KEY, err);
  }
}


