'use client';

import { useEffect, useSyncExternalStore } from 'react';

/**
 * Per-device display preferences (Settings → Display). Stored in localStorage and applied as
 * data attributes on <html>, which globals.css reads. Per-save gameplay settings live on the server.
 */
import { DEFAULT_DISPLAY, parseDisplayPrefs, type DisplayPrefs as DisplayPrefsValue } from '../../lib/display-prefs-parse';
export { DEFAULT_DISPLAY, type TextSize } from '../../lib/display-prefs-parse';
export type DisplayPrefs = DisplayPrefsValue;

const KEY = 'nba:display';
const EVENT = 'nba:display';

let cachedRaw: string | null | undefined;
let cached: DisplayPrefs = DEFAULT_DISPLAY;
let memoryOnly = false;
function read(): DisplayPrefs {
  if (memoryOnly) return cached;
  let raw: string | null = null;
  try { raw = localStorage.getItem(KEY); } catch { /* private mode / blocked storage */ }
  if (raw === cachedRaw) return cached;
  cachedRaw = raw;
  cached = parseDisplayPrefs(raw);
  return cached;
}

export function setDisplayPrefs(patch: Partial<DisplayPrefs>) {
  const next = { ...read(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(next)); memoryOnly = false; } catch { memoryOnly = true; }
  cachedRaw = undefined; cached = next;
  window.dispatchEvent(new Event(EVENT));
}

const subscribe = (cb: () => void) => {
  window.addEventListener(EVENT, cb); window.addEventListener('storage', cb);
  return () => { window.removeEventListener(EVENT, cb); window.removeEventListener('storage', cb); };
};
export const useDisplayPrefs = () => useSyncExternalStore(subscribe, read, () => DEFAULT_DISPLAY);

export function DisplayPrefs() {
  const prefs = useDisplayPrefs();
  useEffect(() => {
    const el = document.documentElement;
    el.dataset.density = prefs.density;
    el.dataset.photos = prefs.photos;
    el.dataset.hoverCards = prefs.hoverCards;
    el.dataset.motion = prefs.motion;
    el.dataset.textSize = prefs.textSize;
  }, [prefs]);
  return null;
}
