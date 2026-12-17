/**
 * Where the api is.
 *
 * Empty string means same-origin: the api is serving this shell, or the dev
 * proxy is in front of it. Set VITE_API_BASE only when the shell is hosted
 * away from the api -- a cloud shell pointing at a tailnet address, for
 * example. That one value is the entire porting surface for going remote;
 * no component ever hardcodes a host.
 */
const raw = import.meta.env.VITE_API_BASE;

export const API_BASE: string = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
export const SAME_ORIGIN = API_BASE === '';

export function apiUrl(path: string): string {
  return `${API_BASE}${path}`;
}
