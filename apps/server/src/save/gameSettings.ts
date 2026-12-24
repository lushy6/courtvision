/**
 * Per-save gameplay settings, stored under `save_meta.settings.game`. Every field here is read by
 * real code — the UI must not offer a control that nothing consumes.
 */
export interface GameSettings {
  /** Multiplier on in-season development (weekly progression share). 0.5–1.5, default 1. */
  progressionRate: number;
  /** How many restore points (manual saves) to keep per franchise; older ones rotate out. 1–10. */
  restorePoints: number;
  injuryFrequency: number;
  cpuTradeFrequency: number;
  tradeDifficulty: number;
  fatigueRate: number;
}

export interface FranchiseInfo {
  /** Free-text franchise name shown on save cards (file name is a slug of it). */
  displayName: string;
  /** Wall-clock time with this save loaded, for the save card. */
  playtimeMs: number;
  /** ISO timestamp of the last load/save, for "last played". */
  lastPlayedAt: string | null;
}

export const DEFAULT_GAME_SETTINGS: GameSettings = { progressionRate: 1, restorePoints: 5, injuryFrequency: 1, cpuTradeFrequency: 1, tradeDifficulty: 1, fatigueRate: 1 };

const clamp = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

export function gameSettings(settings: Record<string, unknown> | null | undefined): GameSettings {
  const g = (settings?.game ?? {}) as Partial<Record<keyof GameSettings, unknown>>;
  return {
    progressionRate: Math.round(clamp(g.progressionRate, 0.5, 1.5, 1) * 20) / 20,
    restorePoints: Math.round(clamp(g.restorePoints, 1, 10, 5)),
    injuryFrequency: Math.round(clamp(g.injuryFrequency, 0, 2, 1) * 20) / 20,
    cpuTradeFrequency: Math.round(clamp(g.cpuTradeFrequency, 0, 2, 1) * 20) / 20,
    tradeDifficulty: Math.round(clamp(g.tradeDifficulty, .5, 1.5, 1) * 20) / 20,
    fatigueRate: Math.round(clamp(g.fatigueRate, 0, 2, 1) * 20) / 20,
  };
}

export function franchiseInfo(settings: Record<string, unknown> | null | undefined, fallbackName: string): FranchiseInfo {
  const f = (settings?.franchise ?? {}) as Partial<FranchiseInfo>;
  return {
    displayName: typeof f.displayName === 'string' && f.displayName.trim() ? f.displayName : fallbackName,
    playtimeMs: typeof f.playtimeMs === 'number' && f.playtimeMs >= 0 ? f.playtimeMs : 0,
    lastPlayedAt: typeof f.lastPlayedAt === 'string' ? f.lastPlayedAt : null,
  };
}
