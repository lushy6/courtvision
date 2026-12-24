'use client';

import { useEffect, useState } from 'react';
import { DEFAULT_SOUND, play, readSoundPrefs, writeSoundPrefs, type SoundPrefs } from '../../lib/sound';

/** Settings → Audio: per-device sound on/off and volume, with a preview on change. */
export function AudioSettings({ section }: { section: string }) {
  const [prefs, setPrefs] = useState<SoundPrefs>(DEFAULT_SOUND);
  useEffect(() => { setPrefs(readSoundPrefs()); }, []);
  const update = (next: SoundPrefs, preview = true) => { setPrefs(next); writeSoundPrefs(next); if (preview) play('select'); };
  return <section className={section}><h2 className="mb-5 font-display text-2xl uppercase text-fg">Audio</h2><p className="mb-5 text-xs text-muted">Saved automatically on this device.</p>
    <label className="mb-5 flex items-center justify-between gap-4 text-sm text-soft">Sound effects
      <input type="checkbox" role="switch" checked={prefs.enabled} onChange={(e) => update({ ...prefs, enabled: e.target.checked }, e.target.checked)} /></label>
    <label className="block text-sm text-soft">Volume <span className="font-mono text-xs text-muted">{Math.round(prefs.volume * 100)}%</span>
      <input type="range" min={0} max={1} step={0.05} value={prefs.volume} disabled={!prefs.enabled} aria-label="Sound effects volume"
        onChange={(e) => setPrefs({ ...prefs, volume: Number(e.target.value) })}
        onPointerUp={() => update(prefs)} onKeyUp={() => update(prefs)} className="mt-2 w-full accent-stone-200" /></label>
  </section>;
}
