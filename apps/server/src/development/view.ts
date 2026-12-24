import {
  CAMP_FOCI, CAMP_FOCUS_KEYS, CAMP_SLOTS_PER_TEAM, G_LEAGUE_MAX_ASSIGNED, G_LEAGUE_MIN_NBA_STANDARD, isGLeagueEligible, isGLeagueRehabEligible, isMenteeEligible,
  isMentorEligible, MENTOR_PAIRS_PER_TEAM, PRACTICE_EFFECTS, PRACTICE_LEVELS, badgeOf, badgeProgress, programKeys, TRAINING_PROGRAMS, TRAINING_SLOTS_PER_TEAM, TARGETED_TRAINING_BASELINE_FACTOR,
} from '@nba/dev';
import { saveMeta, season, type SaveHandle } from '@nba/schema';
import { asc } from 'drizzle-orm';
import type { TeamDevelopmentDto } from '../api/types.js';
import type { SaveReader } from '../save/readModel.js';
import { G_LEAGUE_AFFILIATES, G_LEAGUE_AFFILIATES_SOURCE } from './affiliates.js';
import { effectivePlan, gLeagueAssignments, gLeagueWeeks, gLeagueWindow, practiceLevels, programPlayers } from './programs.js';
import { developmentSettings } from './store.js';
import { trainingAssignments } from './training.js';

/** The development panel on the roster page. Ratings come from the roster read model (public values only). */
export function teamDevelopmentDto(save: SaveHandle, reader: SaveReader, teamId: string): TeamDevelopmentDto | undefined {
  const roster = reader.roster(teamId);
  if (!roster) return undefined;
  const meta = save.db.select().from(saveMeta).get()!;
  const s = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!.season;
  const date = meta.currentDate;
  const players = programPlayers(save, date, teamId);
  const dev = developmentSettings(save);
  const plan = effectivePlan(save, teamId, players, dev);
  const assigned = gLeagueAssignments(save, date);
  const weeks = gLeagueWeeks(save, s);
  const window = gLeagueWindow(s);
  const overall = new Map(roster.players.map((p) => [p.id, p.overall]));
  const editable = teamId === meta.userTeamId;
  const affiliate = G_LEAGUE_AFFILIATES[teamId];
  const applied = Object.values(dev.applied ?? {}).sort((a, b) => b.season - a.season)[0];
  return {
    teamId, editable, season: s,
    affiliate: affiliate ? { ...affiliate, source: G_LEAGUE_AFFILIATES_SOURCE } : null,
    practice: {
      level: practiceLevels(save)(teamId),
      options: PRACTICE_LEVELS.map((level) => ({ level, development: PRACTICE_EFFECTS[level].development, injury: PRACTICE_EFFECTS[level].injury,
        backToBackFreshness: PRACTICE_EFFECTS[level].freshness.backToBack })),
    },
    camps: { auto: plan.campsAuto, slots: CAMP_SLOTS_PER_TEAM, picks: plan.camps, foci: CAMP_FOCI.map((focus) => ({ focus, attributes: [...CAMP_FOCUS_KEYS[focus]] })) },
    mentorships: { auto: plan.mentorshipsAuto, capacity: MENTOR_PAIRS_PER_TEAM, pairs: plan.mentorships },
    gLeague: { open: date >= window.start && date <= window.end, maxAssigned: G_LEAGUE_MAX_ASSIGNED, minStandard: G_LEAGUE_MIN_NBA_STANDARD, window },
    players: players.map((p) => ({
      id: p.id, name: p.name, age: p.age, yos: p.yos, slotType: p.slotType, overall: overall.get(p.id) ?? null, injured: p.injured,
      mentorEligible: Boolean(p.current) && isMentorEligible(p), menteeEligible: Boolean(p.current) && isMenteeEligible(p),
      gLeagueEligible: isGLeagueEligible(p), gLeagueRehabEligible: isGLeagueRehabEligible(p), gLeagueAssigned: assigned.has(p.id), gLeagueWeeks: weeks(p.id),
    })),
    training: {
      slots: TRAINING_SLOTS_PER_TEAM,
      baselineFactor: TARGETED_TRAINING_BASELINE_FACTOR,
      programs: TRAINING_PROGRAMS.map((program) => ({ program, attributes: [...programKeys(program)], badge: badgeOf(program) })),
      rows: [...trainingAssignments(save, s)].filter(([, a]) => a.teamId === teamId).sort(([a], [b]) => a.localeCompare(b)).map(([playerId, a]) => {
        const rec = dev.trainingLog?.[s]?.[playerId];
        const live = rec?.program === a.program ? rec : undefined;
        const badge = badgeOf(a.program);
        const cur = players.find((p) => p.id === playerId)?.current;
        const status = badge && cur ? badgeProgress(badge, cur) : null;
        return { playerId, program: a.program, since: a.since, weeks: live?.weeks ?? 0, points: live?.points ?? 0,
          badgeMet: status ? status.met : null, missing: status ? status.missing : [], unlockedOn: live?.unlockedOn ?? null };
      }),
    },
    lastOffseason: editable && applied ? {
      season: applied.season,
      camps: applied.camps.filter((c) => c.teamId === teamId).map(({ playerId, focus, points }) => ({ playerId, focus, points })),
      mentorships: applied.mentorships.filter((m) => m.teamId === teamId).map(({ mentorId, menteeId, points }) => ({ mentorId, menteeId, points })),
    } : null,
  };
}
