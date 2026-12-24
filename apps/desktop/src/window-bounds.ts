type WorkArea = { x: number; y: number; width: number; height: number };

/** Leave visible desktop space, including on scaled laptop displays. */
export function initialWindowBounds(area: WorkArea) {
  const width = Math.min(1440, Math.floor(area.width * .9));
  const height = Math.min(960, Math.floor(area.height * .9));
  return { width, height, x: area.x + Math.floor((area.width - width) / 2), y: area.y + Math.floor((area.height - height) / 2),
    minWidth: Math.min(960, width), minHeight: Math.min(640, height) };
}
