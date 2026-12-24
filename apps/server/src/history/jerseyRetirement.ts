import { eq } from 'drizzle-orm';
import { inboxMessage, person, player, rosterSlot, saveMeta, season, type SaveHandle } from '@nba/schema';
import { franchiseHistory } from './franchiseHistory.js';
import { historicalJerseyAvailability, readLeagueHistoryBaseline, recordedJerseyNumber } from './leagueHistoryBaseline.js';
import { JERSEY_RETIREMENT_RUBRIC, franchiseCareerLeaders, franchiseTopThree, franchiseCareerScoreBreakdown, mergeFranchiseCareer, preSaveCareers, scoreFranchiseCareer } from './preSaveCareers.js';
export { JERSEY_RETIREMENT_RUBRIC } from './preSaveCareers.js';
import { savedSettingsIfAny, updateSettingsNamespace } from '../save/settingsMemo.js';

/** GAME rules, not a claim about any League franchise's real retirement policy. */
export const JERSEY_RETIREMENT_RULE = `GAME_JERSEY_V2: five franchise seasons; ${JERSEY_RETIREMENT_RUBRIC.threshold} points required, or exactly ${JERSEY_RETIREMENT_RUBRIC.tiebreakScore} with at least one franchise championship contribution. Franchise points: season 1 (max 12), All-Star 2, All-League first/second/third 4/3/2, MVP 6, Finals MVP 5, championship contributor 4 (6 when Finals MVP or All-League that season). Verified franchise career top-three points/rebounds/assists 3 each; requires a sourced full-history franchise ledger; incomplete franchise coverage is skipped with a recorded reason. Combine evidenced pre-save and in-save franchise seasons once, with in-save observations taking precedence. Announced franchise honors always trigger at retirement with the announced number. Use the franchise jersey worn in the most seasons (latest wins ties). Automatic ceremony at the final offseason rollover; incumbent wearers keep their number until departure/change.`;
export interface JerseyCeremony {
  id: string; teamId: string; playerId: string; name: string; number: string | null; season: number;
  origin: 'SIMULATED'; status: 'UNAVAILABLE' | 'COMPLETED'; rule: string;
  tenureSeasons: number[]; allNbaSeasons: number[]; championshipSeasons: number[];
  numberEvidence: { season: number; observedOn: string; number: string } | null;
  reason: string; grandfathered: string[];
  announcedHonoree?: string;
}
export function rafters(save: SaveHandle): Record<string, JerseyCeremony> {
  const value = savedSettingsIfAny(save)?.franchiseRafters as unknown as RaftersSettings | Record<string, JerseyCeremony> | undefined;
  return value && 'ceremonies' in value ? (value as RaftersSettings).ceremonies : (value as Record<string, JerseyCeremony> | undefined) ?? {};
}
interface RaftersSettings { catchUpProcessed: true; ceremonies: Record<string, JerseyCeremony> }

/** Read-only diagnostics, including unavailable-number ceremonies; never changes saved honors. */
export function jerseyRetirementReport(save: SaveHandle) {
  const history = Object.values(franchiseHistory(save).seasons);
  const retired = new Map(save.db.select().from(player).all().map(p => [p.personId, p.retiredSeason]));
  return Object.values(rafters(save)).sort((a, b) => a.id.localeCompare(b.id)).map(c => {
    const observed = history.filter(s => s.season <= (retired.get(c.playerId) ?? c.season));
    const score = franchiseCareerScoreBreakdown(mergeFranchiseCareer(c.playerId, c.teamId, observed),
      new Set(observed.filter(s => s.teamId === c.teamId).map(s => s.season)), franchiseTopThree(c.playerId, franchiseCareerLeaders(c.teamId, observed)));
    return { id: c.id, season: c.season, playerId: c.playerId, player: c.name, teamId: c.teamId, number: c.number, status: c.status,
      trigger: c.announcedHonoree ? 'ANNOUNCED' as const : score.points >= JERSEY_RETIREMENT_RUBRIC.threshold ? 'SCORE_20' as const : 'TIEBREAK_19_TITLE' as const,
      ...score };
  });
}

/** Called after retirements in the final offseason transaction; preview/replay rolls back or skips. */
/** Signature franchise number: most seasons worn; ties go to the latest season worn. */
export function signatureNumberSeason<T extends { season: number; number: string | null }>(seasons: readonly T[]): T | undefined {
  const numbered = seasons.filter(s => s.number !== null);
  const counts = new Map<string, number>();
  for (const s of numbered) counts.set(s.number!, (counts.get(s.number!) ?? 0) + 1);
  let best: T | undefined;
  for (const s of numbered) if (!best || counts.get(s.number!)! > counts.get(best.number!)! || (counts.get(s.number!) === counts.get(best.number!) && s.season >= best.season)) best = s;
  return best && numbered.filter(s => s.number === best!.number).at(-1);
}

export function holdJerseyRetirementCeremonies(save: SaveHandle, year: number, date: string): void {
  if (!save.sqlite.inTransaction) throw new Error('Jersey ceremonies require the offseason transaction.');
  const events = structuredClone(rafters(save));
  const history = Object.values(franchiseHistory(save).seasons).filter(s => s.season <= year);
  const settings = savedSettingsIfAny(save);
  const caughtUp = (settings?.franchiseRafters as unknown as RaftersSettings | undefined)?.catchUpProcessed === true;
  const firstSaveSeason = Math.min(...save.db.select().from(season).all().map(s => s.season), ...history.map(s => s.season));
  const retirees = save.db.select().from(player).all().filter(p => p.retiredSeason === year || (!caughtUp && p.retiredSeason !== null && p.retiredSeason >= firstSaveSeason && p.retiredSeason < year)).sort((a, b) => a.personId.localeCompare(b.personId));
  const baseline = readLeagueHistoryBaseline(save);
  const names = new Map(save.db.select().from(person).all().map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()]));
  const slots = save.db.select().from(rosterSlot).all();
  const teamIds = [...new Set([...history.map(s => s.teamId), ...Object.values(preSaveCareers.players).flatMap(p => Object.keys(p.franchises)), ...(baseline?.snapshot.franchises.map(f => f.teamId) ?? [])])].sort();
  for (const teamId of teamIds) for (const p of retirees) {
    if (Object.values(events).some(e => e.teamId === teamId && e.playerId === p.personId)) continue;
    const name = names.get(p.personId) ?? p.personId;
    const announcement = baseline?.snapshot.franchises.find(f => f.teamId === teamId)?.announcedJerseys.find(j => j.honoree === name || j.honoree === preSaveCareers.players[p.personId]?.name);
    const observedHistory = history.filter(s => s.season <= p.retiredSeason!);
    const seasons = mergeFranchiseCareer(p.personId, teamId, observedHistory);
    const topThree = franchiseTopThree(p.personId, franchiseCareerLeaders(teamId, observedHistory));
    const score = scoreFranchiseCareer(seasons, topThree);
    if (!announcement && !score.qualifies) continue;
    const tenureSeasons = seasons.map(s => s.season);
    const allNbaSeasons = seasons.filter(s => s.allNba !== null).map(s => s.season);
    const championshipSeasons = seasons.filter(s => s.championship).map(s => s.season);
    const numbered = signatureNumberSeason(seasons);
    const archived = numbered && history.find(s => s.teamId === teamId && s.season === numbered.season);
    const observed = announcement ? null : numbered ? { season: numbered.season, observedOn: archived?.capturedOn ?? preSaveCareers.players[p.personId]!.retrievedOn, number: numbered.number! } : null;
    const number = announcement?.number ?? observed?.number ?? null;
    const id = `${teamId}:${p.personId}:${number ?? 'UNAVAILABLE'}`;
    if (events[id]) continue;
    const grandfathered = number === null ? [] : slots.filter(s => s.teamId === teamId && s.playerId !== p.personId && recordedJerseyNumber(save, teamId, s.playerId) === number).map(s => s.playerId).sort();
    const event: JerseyCeremony = { id, teamId, playerId: p.personId, name: names.get(p.personId) ?? p.personId, number, season: year,
      origin: 'SIMULATED', status: number === null ? 'UNAVAILABLE' : 'COMPLETED', rule: JERSEY_RETIREMENT_RULE,
      tenureSeasons, allNbaSeasons, championshipSeasons, numberEvidence: observed, grandfathered,
      ...(announcement ? { announcedHonoree: announcement.honoree } : {}),
      reason: `${tenureSeasons.length} evidenced franchise seasons; ${allNbaSeasons.length} All-League seasons; ${championshipSeasons.length} League championship contributions. ${score.points} franchise points. ${topThree.verified ? `Verified franchise top-three: ${topThree.stats.join(', ') || 'none'}.` : `Franchise top-three bonus skipped: ${topThree.reason}`}${announcement ? ' Previously announced franchise honor.' : ''}${number === null ? ' Franchise jersey evidence unavailable; no number retired.' : grandfathered.length ? ' Existing wearers explicitly grandfathered until departure or number change.' : ''}` };
    events[id] = event;
    save.db.insert(inboxMessage).values({ id: `jersey-ceremony:${id}`, date, category: 'LEAGUE', from: `${teamId} franchise history`,
      subject: number === null ? `${event.name}: jersey evidence unavailable` : `${teamId} retires No. ${number} for ${event.name}`,
      body: `${event.reason}\n${JERSEY_RETIREMENT_RULE}`, actions: [], read: false, resolved: true }).run();
  }
  const meta = save.db.select().from(saveMeta).get()!;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, franchiseRafters: { catchUpProcessed: true, ceremonies: events } } }).run();
}

/** All new arrivals use this authority; existing ceremony wearers are never silently renumbered. */
export function assignArrivalJersey(save: SaveHandle, teamId: string, playerId: string): void {
  const occupied = new Set(save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, teamId)).all()
    .filter(s => s.playerId !== playerId).map(s => recordedJerseyNumber(save, teamId, s.playerId)));
  const current = recordedJerseyNumber(save, teamId, playerId);
  const available = (n: string) => !occupied.has(n) && historicalJerseyAvailability(save, teamId, n, playerId).available !== false;
  const number = current !== null && available(current) ? current : ['0', '00', ...Array.from({ length: 99 }, (_, i) => String(i + 1))].find(available) ?? null;
  save.db.update(player).set({ jerseyNumber: number === null ? null : Number(number) }).where(eq(player.personId, playerId)).run();
  // Numeric jerseys already persist every value except the distinct 00 spelling (and any saved
  // override that now conflicts). Avoid rewriting all history for an equivalent representation.
  if (recordedJerseyNumber(save, teamId, playerId) === number) return;
  updateSettingsNamespace(save, 'jerseyAssignments', value => ({ ...(value as Record<string, string | null> | undefined), [`${teamId}:${playerId}`]: number }));
}
