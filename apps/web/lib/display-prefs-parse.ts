export type TextSize = 'compact' | 'default' | 'large';
export type DisplayPrefs = { density: 'comfortable' | 'compact'; photos: 'on' | 'off'; hoverCards: 'on' | 'off'; motion: 'system' | 'reduced'; textSize: TextSize };
export const DEFAULT_DISPLAY: DisplayPrefs = { density: 'comfortable', photos: 'on', hoverCards: 'on', motion: 'system', textSize: 'default' };

export function parseDisplayPrefs(raw: string | null): DisplayPrefs {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const v = parsed && typeof parsed === 'object' ? parsed as Partial<DisplayPrefs> : {};
    return {
      density: v.density === 'compact' ? 'compact' : 'comfortable',
      photos: v.photos === 'off' ? 'off' : 'on',
      hoverCards: v.hoverCards === 'off' ? 'off' : 'on',
      motion: v.motion === 'reduced' ? 'reduced' : 'system',
      textSize: v.textSize === 'compact' || v.textSize === 'large' ? v.textSize : 'default',
    };
  } catch { return DEFAULT_DISPLAY; }
}
