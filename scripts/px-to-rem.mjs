// One-shot: convert px values >= 2 inside `@layer legacy { ... }` of globals.css to rem (16px base),
// so the legacy screens follow the root text-size setting. 1px hairlines and media queries stay px.
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const css = readFileSync(file, 'utf8');
const start = css.indexOf('@layer legacy {');
if (start < 0) throw new Error('legacy layer not found');
let depth = 0, end = -1;
for (let i = css.indexOf('{', start); i < css.length; i++) {
  if (css[i] === '{') depth++;
  else if (css[i] === '}' && --depth === 0) { end = i; break; }
}
const body = css.slice(start, end).split('\n').map(line => line.trimStart().startsWith('@media') ? line
  : line.replace(/(-?\d*\.?\d+)px/g, (m, n) => Math.abs(Number(n)) < 2 ? m : `${+(Number(n) / 16).toFixed(4)}rem`)).join('\n');
writeFileSync(file, css.slice(0, start) + body + css.slice(end));
console.log('converted legacy px to rem');
