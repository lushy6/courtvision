'use client';

import { useEffect, useRef } from 'react';

/**
 * UI sound effects, synthesized with Web Audio (no audio files). Short, filtered and enveloped so they
 * stay subtle. Settings → Audio controls on/off and volume per device (localStorage `nba:sound`).
 */
export type SoundName = 'nav' | 'select' | 'deselect' | 'open' | 'close' | 'toggle' | 'advance' | 'check'
  | 'success' | 'error' | 'commit' | 'notify' | 'save' | 'win' | 'loss';
export type SoundPrefs = { enabled: boolean; volume: number };

const KEY = 'nba:sound';
export const DEFAULT_SOUND: SoundPrefs = { enabled: true, volume: 0.5 };

export function readSoundPrefs(): SoundPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<SoundPrefs> | null;
    return { enabled: v?.enabled !== false, volume: typeof v?.volume === 'number' && v.volume >= 0 && v.volume <= 1 ? v.volume : DEFAULT_SOUND.volume };
  } catch { return DEFAULT_SOUND; }
}
export function writeSoundPrefs(next: SoundPrefs) {
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage unavailable: applies this session only */ }
  session = next;
  if (master) master.gain.value = next.volume;
}

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let session: SoundPrefs | null = null;

function audio() {
  if (typeof window === 'undefined') return null;
  if (!ctx) {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    ctx = new Ctor();
    master = ctx.createGain();
    master.gain.value = (session ?? readSoundPrefs()).volume;
    master.connect(ctx.destination);
  }
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

type Tone = { f: number; f2?: number; type?: OscillatorType; at?: number; dur?: number; vol?: number; attack?: number; cutoff?: number };
function tone(c: AudioContext, { f, f2, type = 'sine', at = 0, dur = 0.12, vol = 0.18, attack = 0.004, cutoff = 4000 }: Tone) {
  const t = c.currentTime + at;
  const o = c.createOscillator(); o.type = type; o.frequency.setValueAtTime(f, t);
  if (f2) o.frequency.exponentialRampToValueAtTime(f2, t + dur);
  const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = cutoff;
  const g = c.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + attack); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(lp).connect(g).connect(master!); o.start(t); o.stop(t + dur + 0.02);
}
type Noise = { at?: number; dur?: number; vol?: number; from?: number; to?: number; q?: number };
function noise(c: AudioContext, { at = 0, dur = 0.08, vol = 0.12, from = 2000, to = 800, q = 0.8 }: Noise) {
  const t = c.currentTime + at; const len = Math.ceil(c.sampleRate * (dur + 0.02));
  const buf = c.createBuffer(1, len, c.sampleRate); const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const src = c.createBufferSource(); src.buffer = buf;
  const bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = q;
  bp.frequency.setValueAtTime(from, t); bp.frequency.exponentialRampToValueAtTime(to, t + dur);
  const g = c.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + dur * 0.25); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(bp).connect(g).connect(master!); src.start(t);
}

/** The chosen set (user picks, 2026-11-14). */
const SOUNDS: Record<SoundName, (c: AudioContext) => void> = {
  nav: (c) => tone(c, { f: 1800, dur: 0.035, vol: 0.08, type: 'triangle', cutoff: 3000 }),
  select: (c) => tone(c, { f: 520, f2: 780, dur: 0.09, vol: 0.13 }),
  deselect: (c) => tone(c, { f: 780, f2: 520, dur: 0.09, vol: 0.12 }),
  open: (c) => noise(c, { dur: 0.09, vol: 0.09, from: 900, to: 2600, q: 1.2 }),
  close: (c) => noise(c, { dur: 0.08, vol: 0.08, from: 2600, to: 900, q: 1.2 }),
  toggle: (c) => { noise(c, { dur: 0.18, vol: 0.07, from: 1200, to: 700, q: 0.9 }); tone(c, { f: 220, dur: 0.12, vol: 0.06, cutoff: 900 }); },
  advance: (c) => { tone(c, { f: 110, dur: 0.14, vol: 0.2, cutoff: 500 }); noise(c, { dur: 0.05, vol: 0.06, from: 4000, to: 3000, q: 3 }); },
  check: (c) => { for (let i = 0; i < 3; i++) tone(c, { f: 1400, at: i * 0.06, dur: 0.03, vol: 0.06, type: 'triangle', cutoff: 2600 }); },
  success: (c) => { [523, 659, 784].forEach((f, i) => tone(c, { f, at: i * 0.07, dur: 0.22, vol: 0.11, type: 'triangle' })); },
  error: (c) => tone(c, { f: 180, f2: 140, dur: 0.18, vol: 0.18, type: 'square', cutoff: 700 }),
  commit: (c) => { tone(c, { f: 98, dur: 0.25, vol: 0.22, cutoff: 600 }); [392, 523, 659, 784].forEach((f, i) => tone(c, { f, at: 0.05 + i * 0.06, dur: 0.35, vol: 0.09, type: 'triangle' })); },
  notify: (c) => { tone(c, { f: 880, dur: 0.18, vol: 0.1 }); tone(c, { f: 1320, at: 0.1, dur: 0.25, vol: 0.08 }); },
  save: (c) => { tone(c, { f: 600, f2: 900, dur: 0.12, vol: 0.09 }); tone(c, { f: 1200, at: 0.1, dur: 0.12, vol: 0.06 }); },
  win: (c) => { [392, 494, 587, 784].forEach((f, i) => tone(c, { f, at: i * 0.09, dur: 0.4, vol: 0.09, type: 'triangle' })); noise(c, { at: 0.05, dur: 0.6, vol: 0.03, from: 3000, to: 1500, q: 0.5 }); },
  loss: (c) => { tone(c, { f: 294, dur: 0.3, vol: 0.1, type: 'triangle', cutoff: 1200 }); tone(c, { f: 233, at: 0.18, dur: 0.45, vol: 0.1, type: 'triangle', cutoff: 1000 }); },
};

/** Plays a sound unless muted. Never throws: audio is decoration, not behavior. */
export function play(name: SoundName) {
  try {
    if (!(session ?? (session = readSoundPrefs())).enabled) return;
    const c = audio();
    if (c && master) SOUNDS[name](c);
  } catch { /* audio unavailable */ }
}

/** Plays open/close when `open` flips (not on first render). */
export function useOpenCloseSound(open: boolean) {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    play(open ? 'open' : 'close');
  }, [open]);
}
/** Plays the notification when a count goes up (new inbox items, offers). */
export function useNotifyOnIncrease(count: number) {
  const prev = useRef<number | null>(null);
  useEffect(() => {
    if (prev.current !== null && count > prev.current) play('notify');
    prev.current = count;
  }, [count]);
}
