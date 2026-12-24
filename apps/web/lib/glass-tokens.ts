/** Glass design-system colours (mirrors globals.css; the contrast test reads these). */
export const GLASS = {
  backdropBase: '#0b0b0c',
  backdropLight: 'rgba(150,160,190,.22)', // brightest point: steel light at top-right
  glass: 'rgba(28,28,31,.55)',
  glassStrong: 'rgba(22,22,25,.72)',
  glassOverlay: 'rgba(24,24,27,.80)',
  /** Text-bearing tokens. --color-faint (#5d5d63) is NOT here: non-text marks only. */
  TEXT: { fg: '#ededed', soft: '#b4b4ba', muted: '#8a8a90', sage: '#8fa98f', ochre: '#c2a46b', brick: '#be7c70' },
} as const;
