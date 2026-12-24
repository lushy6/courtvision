/**
 * Writes a fully invented league to data/league-2026-27.json. Deterministic for a given seed.
 * Nothing here is derived from real players, ratings or statistics.
 *
 *   npx tsx tools/league-import/src/fictional.ts
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ATTRIBUTE_KEYS } from '@nba/schema';
import type { ImportedPlayer, LeagueFile } from './build/league.js';
import type { ImportedContract } from './build/contracts.js';
import { TEAMS } from './teams.js';

const SEASON = 2026;
const ROSTER = 15;
const TWO_WAYS = 2;
const FREE_AGENTS = 90;

let state = 0x5eed2026;
const random = (): number => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (lo: number, hi: number): number => lo + Math.floor(random() * (hi - lo + 1));
const pick = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
const clamp = (n: number): number => Math.max(25, Math.min(99, Math.round(n)));

const FIRST = ['Adan', 'Bram', 'Cato', 'Dax', 'Elio', 'Fenn', 'Galen', 'Hollis', 'Ivo', 'Joren', 'Kellan', 'Lucan', 'Milo', 'Nico', 'Orrin', 'Pax', 'Quill', 'Rafe', 'Soren', 'Tavi', 'Ulric', 'Vance', 'Wren', 'Xavi', 'Yuri', 'Zane'];
const HEAD = ['Ash', 'Bel', 'Cor', 'Dun', 'Elm', 'Far', 'Gar', 'Hal', 'Ives', 'Kel', 'Lom', 'Mar', 'Nor', 'Oak', 'Pell', 'Quor', 'Ren', 'Sel', 'Tor', 'Vel', 'Wex', 'Yar'];
const TAIL = ['bury', 'croft', 'dane', 'field', 'gate', 'holm', 'ley', 'mont', 'ridge', 'stead', 'ton', 'vale', 'wick', 'worth'];
const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'] as const;

const used = new Set<string>();
const uniqueName = (): string => {
  for (;;) {
    const name = `${pick(FIRST)} ${pick(HEAD)}${pick(TAIL)}`;
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
  }
};

/** `slot` is the depth-chart place: 0 is the best player on the team. */
function player(index: number, teamId: string | null, slot: number): ImportedPlayer {
  const position = POSITIONS[index % 5]!;
  const big = POSITIONS.indexOf(position);
  const age = teamId && slot >= ROSTER ? int(19, 22) : int(19, 36);
  const level = (teamId ? 82 - slot * 2.2 : 58) + int(-5, 7);
  const attributes = Object.fromEntries(
    ATTRIBUTE_KEYS.map((key) => {
      const current = clamp(level + int(-12, 12));
      return [key, { current, potential: clamp(current + Math.max(0, 27 - age) * int(0, 3)), quality: 'GENERATED' }];
    }),
  ) as NonNullable<ImportedPlayer['attributes']>;
  return {
    id: `fic${String(index).padStart(4, '0')}`,
    name: uniqueName(),
    teamId,
    positions: [position],
    heightIn: 74 + big * 2 + int(-1, 2),
    weightLb: 185 + big * 16 + int(-10, 12),
    birthDate: `${SEASON - age}-${String(int(1, 9)).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`,
    country: 'USA',
    jersey: String(slot % 100),
    yos: Math.max(0, age - int(19, 22)),
    age,
    stats: {},
    attributes,
    tendencies: {
      usage: clamp(level - 15 + int(-10, 10)),
      threePoint: clamp(80 - big * 10 + int(-10, 10)),
      drive: clamp(70 - big * 6 + int(-10, 10)),
      post: clamp(30 + big * 12 + int(-8, 8)),
      midRange: int(30, 70),
      pass: clamp(75 - big * 9 + int(-8, 8)),
      foulDraw: int(30, 70),
    },
    sourceOverall: clamp(level),
    quality: { bio: 'GENERATED', yos: 'GENERATED', positions: 'GENERATED' },
  };
}

/** Salaries step down by depth so each team lands near the cap. */
const SALARIES = [40e6, 28e6, 20e6, 15e6, 12e6, 9e6, 7e6, 5.5e6, 4.5e6, 3.5e6, 3e6, 2.6e6, 2.4e6, 2.3e6, 2.3e6];
/** Spreads payrolls from well under the cap to over the tax line. */
const teamSpend = (teamIndex: number): number => 0.72 + (teamIndex % 6) * 0.09;

function contract(p: ImportedPlayer, teamId: string, slot: number, spend: number): ImportedContract {
  const twoWay = slot >= ROSTER;
  const rookie = !twoWay && p.yos <= 2 && slot > 0;
  const salary = twoWay ? 636_000 : Math.max(2_300_000, Math.round(SALARIES[slot]! * spend * (0.9 + random() * 0.2)));
  const length = twoWay ? 1 : rookie ? 3 : int(1, 4);
  const years = Array.from({ length }, (_, i) => {
    const base = Math.round(salary * (1 + 0.05 * i));
    const last = i === length - 1 && i > 0;
    const option = !last || twoWay ? ('NONE' as const)
      : rookie ? ('ROOKIE_TEAM_OPTION' as const)
      : slot % 5 === 1 ? ('PLAYER' as const)
      : slot % 5 === 3 ? ('TEAM' as const) : ('NONE' as const);
    return { season: SEASON + i, baseSalary: base, guarantee: { type: twoWay ? ('NONE' as const) : ('FULL' as const), amount: twoWay ? 0 : base }, option, likelyBonus: 0, unlikelyBonus: 0 };
  });
  const type = twoWay ? 'TWO_WAY' : rookie ? 'ROOKIE_SCALE' : 'STANDARD';
  const mechanism = twoWay ? 'TWO_WAY_SLOT' : rookie ? 'ROOKIE_EXCEPTION' : slot > 10 ? 'MINIMUM' : 'CAP_ROOM';
  return {
    contract: { id: `${p.id}-${teamId}-${SEASON}`, playerId: p.id, teamId, type, mechanism, years },
    signedDate: `${SEASON - (rookie ? p.yos : 0)}-07-10`,
    quality: { salary: 'GENERATED', years: 'GENERATED' },
  };
}

export function fictionalLeague(): LeagueFile {
  const players: ImportedPlayer[] = [];
  const contracts: ImportedContract[] = [];
  for (const [teamIndex, team] of TEAMS.entries()) {
    for (let slot = 0; slot < ROSTER + TWO_WAYS; slot++) {
      const p = player(players.length, team.id, slot);
      players.push(p);
      contracts.push(contract(p, team.id, slot, teamSpend(teamIndex)));
    }
  }
  for (let i = 0; i < FREE_AGENTS; i++) players.push(player(players.length, null, i % ROSTER));
  return {
    meta: { formatVersion: 2, season: SEASON, asOf: `${SEASON}-11-01`, sources: [] },
    teams: [...TEAMS],
    players,
    contracts,
    deadMoney: [],
    injuries: [],
    validation: [],
    picks: { asOf: `${SEASON}-11-01`, records: [], unmodelled: [] },
  };
}

const out = join(import.meta.dirname, '../../../data');
await mkdir(out, { recursive: true });
await writeFile(join(out, 'league-2026-27.json'), JSON.stringify(fictionalLeague()));
console.log('wrote data/league-2026-27.json');
