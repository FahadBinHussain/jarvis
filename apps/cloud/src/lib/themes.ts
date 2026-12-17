/**
 * Every theme the shell ships: the app's own "monitor" skin first, then
 * the full daisyui built-in set. The picker renders from this list; the
 * CSS side lives in globals.css (the @plugin "daisyui" themes list must
 * match these names -- a name here without a CSS theme just won't skin).
 */
export const THEMES = [
  'monitor',
  'light',
  'dark',
  'cupcake',
  'bumblebee',
  'emerald',
  'corporate',
  'synthwave',
  'retro',
  'cyberpunk',
  'valentine',
  'halloween',
  'garden',
  'forest',
  'aqua',
  'lofi',
  'pastel',
  'fantasy',
  'wireframe',
  'black',
  'luxury',
  'dracula',
  'cmyk',
  'autumn',
  'business',
  'acid',
  'lemonade',
  'night',
  'coffee',
  'winter',
  'dim',
  'nord',
  'sunset',
  'caramellatte',
  'abyss',
  'silk',
] as const;

/**
 * 'system' is a preference, not a theme: it resolves to the OS scheme
 * (prefers-color-scheme). dark maps to the app's own dark skin, light
 * to daisy's light. it must NOT go in THEMES -- there is no CSS theme
 * by that name, and data-theme must always hold a real one.
 */
export const SYSTEM_THEME = 'system';
export const SYSTEM_LIGHT_THEME = 'light';
export const SYSTEM_DARK_THEME = 'monitor';

/** fresh visitors auto-detect; a stored choice always wins. */
export const DEFAULT_THEME = 'system';
export const THEME_STORAGE_KEY = 'monitor-theme';

/** resolve a stored preference to a concrete theme name. */
export function resolveTheme(stored: string | null, prefersDark: boolean): string {
  if (stored === null || stored === SYSTEM_THEME) {
    return prefersDark ? SYSTEM_DARK_THEME : SYSTEM_LIGHT_THEME;
  }
  return stored;
}
