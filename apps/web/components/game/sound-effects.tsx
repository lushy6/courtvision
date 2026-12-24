'use client';

import { useEffect } from 'react';
import { play, type SoundName } from '../../lib/sound';

/**
 * One delegated listener: any element with `data-sound="name"` plays that sound on click; plain links
 * in the top bar and Task Hub play the navigation tick. Components that react to results call play().
 */
export function SoundEffects() {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (!el) return;
      const tagged = el.closest<HTMLElement>('[data-sound]');
      if (tagged) {
        if (!(tagged as HTMLButtonElement).disabled && tagged.dataset.sound !== 'none') play(tagged.dataset.sound as SoundName);
        return;
      }
      if (el.closest('header a[href], aside a[href], nav a[href], [role="tab"]')) play('nav');
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);
  return null;
}
