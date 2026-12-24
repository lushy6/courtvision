'use client';

import type { GameSettings } from '@nba/server';
import { useState } from 'react';
import { updateGameSettingsAction, type BackupItemDto } from '../../lib/franchise-actions';
import { setDisplayPrefs, useDisplayPrefs, type TextSize } from '../game/display-prefs';
import { button, control, GameplayControls } from './gameplay-controls';
import { SavesAndBackupsSection, type DamagedSave } from './saves-backups';
import { AudioSettings } from './audio-settings';

export interface SettingsPanelProps {
  initial: GameSettings | null;
  franchise: string | null;
  /** File name of the loaded save, for the Saves and backups section. */
  saveName?: string | null | undefined;
  backups?: BackupItemDto[] | undefined;
  damaged?: DamagedSave[] | undefined;
}

export function SettingsPanel({ initial, franchise, saveName = null, backups = [], damaged = [] }: SettingsPanelProps) {
  const [game, setGame] = useState(initial ?? { progressionRate: 1, restorePoints: 5, injuryFrequency: 1, cpuTradeFrequency: 1, tradeDifficulty: 1, fatigueRate: 1 });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const prefs = useDisplayPrefs();
  const save = async () => {
    setBusy(true); setMessage('');
    const result = await updateGameSettingsAction(game);
    setBusy(false);
    if (result.ok) { setGame(result.data.game); setMessage('Gameplay settings saved.'); }
    else setMessage(result.error);
  };
  const section = 'glass rounded-[var(--radius-panel)] p-5';
  return <div className="mx-auto grid max-w-6xl items-start gap-4 px-6 pb-10 sm:px-10 lg:grid-cols-2">
    <div className="grid min-w-0 gap-4">
    <section className={section}><h2 className="font-display text-2xl uppercase text-fg">Gameplay</h2>
      <p className="mt-1 mb-6 text-xs text-muted">{franchise ? `Applies to ${franchise}` : 'Load a franchise to change gameplay settings.'}</p>
      <GameplayControls value={game} onChange={setGame} disabled={!initial || busy} />
      <button type="button" className={`${button} mt-4`} disabled={!initial || busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save gameplay settings'}</button>
      <p role="status" className={message ? 'mt-3 text-sm text-soft' : 'sr-only'}>{message}</p>
    </section>
      <AudioSettings section={section} />

    </div>
    <div className="grid min-w-0 gap-4">
      <section className={section}><h2 className="mb-5 font-display text-2xl uppercase text-fg">Display</h2><p className="mb-5 text-xs text-muted">Saved automatically on this device.</p>
        <label className="mb-5 block text-sm text-soft">Density<select aria-label="Density" className={`${control} mt-2`} value={prefs.density} onChange={(e) => setDisplayPrefs({ density: e.target.value as 'comfortable' | 'compact' })}><option value="comfortable">Comfortable</option><option value="compact">Compact</option></select></label>
<label className="mb-5 block text-sm text-soft">Text size<select aria-label="Text size" className={`${control} mt-2`} value={prefs.textSize} onChange={(e) => setDisplayPrefs({ textSize: e.target.value as TextSize })}><option value="compact">Compact</option><option value="default">Default</option><option value="large">Large</option></select></label>
        <label className="mb-5 block text-sm text-soft">Motion<select aria-label="Motion" className={`${control} mt-2`} value={prefs.motion} onChange={(e) => setDisplayPrefs({ motion: e.target.value as 'system' | 'reduced' })}><option value="system">Follow system preference</option><option value="reduced">Reduced motion</option></select></label>
        <label className="flex items-center justify-between gap-4 text-sm text-soft">Player photos<input type="checkbox" role="switch" checked={prefs.photos === 'on'} onChange={(e) => setDisplayPrefs({ photos: e.target.checked ? 'on' : 'off' })} /></label>
        <label className="mt-4 flex items-center justify-between gap-4 text-sm text-soft"><span>Player hover cards<span className="block text-xs text-muted">Quick card when you hover a player's name</span></span><input type="checkbox" role="switch" checked={prefs.hoverCards === 'on'} onChange={(e) => setDisplayPrefs({ hoverCards: e.target.checked ? 'on' : 'off' })} /></label>
      </section>
      <section className={section}><h2 className="mb-4 font-display text-2xl uppercase text-fg">Controls</h2><dl className="settings-controls space-y-3 text-sm text-soft">{[['Esc', 'Open or close pause menu'], ['Ctrl / ⌘ K', 'Search players, teams and screens'], ['↑ / ↓', 'Move through menus'], ['Enter', 'Select focused item'], ['Tab / Shift Tab', 'Move between controls']].map(([key, action]) => <div key={key} className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3"><dt><kbd className="text-xs text-fg">{key}</kbd></dt><dd className="text-muted">{action}</dd></div>)}</dl></section>
    </div>
    <SavesAndBackupsSection saveName={saveName} franchiseName={franchise} initialBackups={backups} damaged={damaged} />
  </div>;
}
