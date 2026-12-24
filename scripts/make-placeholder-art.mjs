// Draws every image the app needs as original, plain SVG. Run: node scripts/make-placeholder-art.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const root = join(import.meta.dirname, '..', 'apps', 'web', 'public');
const write = (path, body) => { const file = join(root, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); };
const svg = (w, h, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${body}</svg>\n`;
const label = (w, h, text, size, fill) => `<text x="${w / 2}" y="${h / 2}" fill="${fill}" font-family="sans-serif" font-weight="700" font-size="${size}" text-anchor="middle" dominant-baseline="central">${text}</text>`;

const TEAMS = 'ATL BKN BOS CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS'.split(' ');
TEAMS.forEach((id, i) => write(`team-logos/${id}.svg`, svg(100, 100, `<circle cx="50" cy="50" r="48" fill="hsl(${(i * 47) % 360} 55% 35%)"/>${label(100, 100, id, 30, '#fff')}`)));

const banner = (path, text) => write(path, svg(640, 360, `<rect width="640" height="360" fill="#1d232b"/>${label(640, 360, text, 44, '#e8edf2')}`));
const trophy = (path, text) => write(path, svg(200, 240, `<path d="M55 30h90v55a45 45 0 0 1-90 0z M90 128h20v45h35v25H55v-25h35z" fill="#c9a24b"/>${label(200, 440, text, 20, '#c9a24b')}`));

for (const name of ['mvp', 'dpoy', 'roy', 'smoy', 'mip', 'clutch', 'coach', 'executive', 'champion', 'finals-mvp', 'ecf-mvp', 'wcf-mvp', 'cup', 'cup-mvp', 'cup-mvp-transparent', 'cup-trophy-transparent', 'cup-logo', 'performance-awards',
  'all-nba-first-team', 'all-nba-second-team', 'all-nba-third-team', 'all-rookie-first-team', 'all-rookie-second-team', 'all-defensive-first-team', 'all-defensive-second-team']) trophy(`awards/${name}.svg`, '');
write('awards/league-logo.svg', svg(100, 100, `<circle cx="50" cy="50" r="46" fill="#c8642d"/><path d="M4 50h92M50 4v92M18 18c20 18 20 46 0 64M82 18c-20 18-20 46 0 64" fill="none" stroke="#1d232b" stroke-width="4"/>`));
for (const name of ['all-star-2027-phoenix', 'nba-finals', 'playoffs-transparent', 'play-in-transparent', 'three-point-contest', 'dunk-contest', 'rising-stars', 'draft', 'east', 'west', 'league']) banner(`league/${name}.svg`, name.replace(/-transparent|-2027-phoenix/g, '').replace('nba-', '').replace(/-/g, ' ').toUpperCase());
for (const key of ['east-a', 'east-b', 'east-c', 'west-a', 'west-b', 'west-c']) write(`cup-groups/${key}.svg`, svg(1536, 1024, `<rect width="1536" height="1024" fill="#1d232b"/>${label(1536, 300, key.replace('-', ' ').toUpperCase(), 110, '#e8edf2')}`));
write('brand/logo.svg', svg(640, 200, label(640, 200, 'COURTVISION', 72, '#e8edf2')));

// A 94 x 50 ft floor at 20 px per foot, with a 100 px apron.
const half = `<path d="M100 160h280M100 1040h280M100 440h380v320H100"/><path d="M380 160a475 475 0 0 1 0 880"/><circle cx="480" cy="600" r="120"/><circle cx="205" cy="600" r="15"/>`;
write('courts/floor.svg', svg(2080, 1200, `<rect width="2080" height="1200" fill="#2b3440"/><rect x="100" y="100" width="1880" height="1000" fill="#c69c6d"/><g fill="none" stroke="#fff" stroke-width="5"><rect x="100" y="100" width="1880" height="1000"/><path d="M1040 100v1000"/><circle cx="1040" cy="600" r="120"/>${half}<g transform="matrix(-1 0 0 1 2080 0)">${half}</g></g>`));
console.log('placeholder art written');
