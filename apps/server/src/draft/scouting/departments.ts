import { deriveSeed, Rng } from '@nba/core';
import { person, saveMeta, scout, staff, team, type SaveHandle } from '@nba/schema';
import { REGIONS, SCOUT_BIAS_TYPES, type Region, type ScoutBiasType } from '@nba/schema/enums';
import { and, asc, eq } from 'drizzle-orm';

/**
 * Seeded scouting departments. This build imports no staff, so each team's scouts are generated the first
 * time a scouting mutation needs them, inside that mutation's transaction. Generation depends only on the
 * save seed and team id, so the department is identical whenever it is created. Scouts are explicitly
 * generated people (dataQuality GENERATED); salary is a 0 placeholder that no finance code reads.
 */

export const SCOUTS_PER_TEAM = 3;
const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[rng.nextInt(0, xs.length - 1)]!;
export const MAX_ACTIVE_ASSIGNMENTS = 2;

const FIRST = ['Alan', 'Rita', 'Gus', 'Denise', 'Hal', 'Monica', 'Victor', 'Paula', 'Leon', 'Tessa', 'Ray', 'Nadia', 'Curt', 'Imani', 'Ozzie', 'Beth'];
const LAST = ['Kessler', 'Okafor', 'Duval', 'Brennan', 'Sato', 'Whitley', 'Marsh', 'Delgado', 'Fenwick', 'Abara', 'Quill', 'Haines', 'Lund', 'Pryce', 'Ventura', 'Osei'];

export interface ScoutRow {
  id: string;
  teamId: string;
  name: string;
  judgingCurrent: number;
  judgingPotential: number;
  regionFamiliarity: Partial<Record<Region, number>>;
  biases: { type: ScoutBiasType; magnitude: number }[];
}

export function teamScouts(save: SaveHandle, teamId: string): ScoutRow[] {
  return save.db.select({ s: staff, sc: scout, p: person }).from(staff)
    .innerJoin(scout, eq(scout.staffId, staff.id)).innerJoin(person, eq(person.id, staff.personId))
    .where(and(eq(staff.teamId, teamId), eq(staff.role, 'SCOUT'))).orderBy(asc(staff.id)).all()
    .map(({ s, sc, p }) => ({ id: s.id, teamId, name: `${p.firstName} ${p.lastName}`, judgingCurrent: sc.judgingCurrent,
      judgingPotential: sc.judgingPotential, regionFamiliarity: sc.regionFamiliarity, biases: sc.biases }));
}

/** Create a team's department when it has none. Must run inside the caller's write transaction. */
export function ensureDepartment(save: SaveHandle, teamId: string): boolean {
  if (teamScouts(save, teamId).length) return false;
  const meta = save.db.select().from(saveMeta).get()!;
  for (let i = 0; i < SCOUTS_PER_TEAM; i++) {
    const rng = new Rng(deriveSeed(meta.saveSeed, 'scout', teamId, i));
    const id = `scout-${teamId}-${i + 1}`;
    save.db.insert(person).values({ id, firstName: pick(rng, FIRST), lastName: pick(rng, LAST), nationality: ['USA'], kind: 'STAFF',
      externalId: null, dataQuality: { name: 'GENERATED' } }).run();
    const judgingCurrent = rng.nextInt(40, 85);
    const judgingPotential = rng.nextInt(40, 85);
    save.db.insert(staff).values({ id, personId: id, role: 'SCOUT', teamId, ratings: { scouting: Math.round((judgingCurrent + judgingPotential) / 2) },
      salary: 0, hiredDate: meta.currentDate, dataQuality: { ratings: 'GENERATED', salary: 'GENERATED' } }).run();
    const home = new Set<Region>();
    while (home.size < 3) home.add(pick(rng, REGIONS));
    const regionFamiliarity = Object.fromEntries(REGIONS.map((r) => [r, home.has(r) ? rng.nextInt(65, 95) : rng.nextInt(20, 45)])) as Partial<Record<Region, number>>;
    const biases: { type: ScoutBiasType; magnitude: number }[] = [];
    const count = rng.nextInt(0, 2);
    while (biases.length < count) {
      const type = pick(rng, SCOUT_BIAS_TYPES);
      if (!biases.some((b) => b.type === type)) biases.push({ type, magnitude: Math.round((1.5 + rng.nextFloat() * 2.5) * 10) / 10 });
    }
    save.db.insert(scout).values({ staffId: id, judgingCurrent, judgingPotential, judgingPersonality: rng.nextInt(40, 85),
      adaptability: rng.nextInt(40, 85), regionFamiliarity, biases, workload: 0 }).run();
  }
  return true;
}

export function allTeamIds(save: SaveHandle): string[] {
  return save.db.select({ id: team.id }).from(team).orderBy(asc(team.id)).all().map((t) => t.id);
}
