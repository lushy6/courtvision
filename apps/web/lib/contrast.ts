/** WCAG 2.x contrast maths for the glass design system (pure, no DOM). */
export type Rgb = [number, number, number];

export function parseColor(c: string): { rgb: Rgb; alpha: number } {
  const s = c.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(s);
  if (hex) {
    const n = hex[1]!;
    return { rgb: [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16)) as Rgb, alpha: 1 };
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(s);
  if (!rgba) throw new Error(`Unsupported colour: ${c}`);
  return { rgb: [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])], alpha: rgba[4] === undefined ? 1 : Number(rgba[4]) };
}

export function composite(top: string, under: Rgb): Rgb {
  const { rgb, alpha } = parseColor(top);
  return rgb.map((c, i) => c * alpha + under[i]! * (1 - alpha)) as Rgb;
}

const channel = (c: number) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]: Rgb) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);

export function contrastRatio(a: Rgb, b: Rgb): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
