'use client';

import type { GameSettings } from '@nba/server';
import { useId, type CSSProperties } from 'react';

export const control = 'w-full rounded-[var(--radius-control)] border border-white/[.08] bg-white/5 px-3 py-2 text-sm text-fg outline-none focus-visible:border-soft';
const buttonBase = 'press inline-flex items-center justify-center rounded-full border px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-40';
export const button = `${buttonBase} btn-glass text-fg`;
export const primary = `${buttonBase} border-fg bg-fg text-bg hover:bg-soft`;

const SLIDERS = [
  ['injuryFrequency', 'Injury frequency', 0, 2, 0.05, 'Changes the chance of new game injuries. Existing injuries and recovery dates are unchanged.'],
  ['tradeDifficulty', 'Trade difficulty', 0.5, 1.5, 0.05, 'Higher values make CPU teams demand more value in your proposals. Salary, roster and pick rules always apply.'],
  ['fatigueRate', 'In-game fatigue', 0, 2, 0.05, 'Changes energy drain during games. Higher values make rest and rotation depth more important.'],
  ['progressionRate', 'Player progression', 0.5, 1.5, 0.05, 'Adjusts weekly player development.'],
  ['restorePoints', 'Manual saves to keep', 1, 10, 1, '“Save game” in the pause menu makes a restore point you can load later. This sets how many are kept per franchise; the oldest is deleted first.'],
] as const;

export function GameplayControls({ value, onChange, disabled = false }: { value: GameSettings; onChange: (next: GameSettings) => void; disabled?: boolean }) {
  const id = useId();
  return <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,24rem),1fr))]">
    {SLIDERS.map(([key, title, min, max, step, help]) => {
      const count = key === 'restorePoints';
      const standard = count ? 5 : 1;
      const changed = value[key] !== standard;
      const shown = count ? String(value[key]) : `${value[key].toFixed(2)}×`;
      return <div key={key} className={`flex flex-col rounded-[var(--radius-control)] border p-4 transition-colors duration-150 ${changed ? 'border-line-strong bg-white/[.06]' : 'border-line bg-white/[.02]'}`}>
        <div className="flex items-baseline justify-between gap-3">
          <label htmlFor={`${id}-${key}`} className="text-sm font-semibold text-fg">{title}</label>
          <span aria-hidden className={`font-display text-2xl font-extrabold leading-none tabular-nums ${changed ? 'text-fg' : 'text-soft'}`}>{shown}</span>
        </div>
        <input id={`${id}-${key}`} className={`setup-slider mt-2 ${count ? '' : 'setup-slider-marked'}`} style={{ '--fill': (value[key] - min) / (max - min) } as CSSProperties} aria-describedby={`${id}-${key}-help`} aria-valuetext={shown} type="range" min={min} max={max} step={step} value={value[key]} disabled={disabled} onChange={(e) => onChange({ ...value, [key]: Number(e.target.value) })} />
        <p id={`${id}-${key}-help`} className="mt-2 flex-1 text-xs text-muted">{help}</p>
        <div className="mt-2 flex min-h-7 items-center justify-between gap-2 text-[11px] uppercase tracking-wider text-muted">
          <span>Standard {count ? standard : '1.00×'}</span>
          {changed && !disabled && <button type="button" className={`${button} !px-2.5 !py-0.5 !text-[11px]`} aria-label={`Reset ${title}`} onClick={() => onChange({ ...value, [key]: standard })}>Reset</button>}
        </div>
      </div>;
    })}
  </div>;
}
