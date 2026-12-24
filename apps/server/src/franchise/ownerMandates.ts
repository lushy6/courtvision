import { createHash } from 'node:crypto';
import { buildLeagueCalendar } from '@nba/cba';
import { eq, desc } from 'drizzle-orm';
import { game, injury, playoffSeries, saveMeta, season, team, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { ownerProfiles, ownerRosterEvidence, type FranchiseOwnerProfile } from './ownerProfiles.js';
import { seasonFinancials } from '../save/financials.js';
import { SaveReader } from '../save/readModel.js';
import { readGmTenure } from './gmCareer.js';
import { seasonTaxAssessment } from '../offseason/seasonTaxAssessment.js';
import { savedMetaColumns, savedMetaColumnsIfAny, savedMetaRow } from '../save/settingsMemo.js';

export type Commitment = 'STANDARD' | 'AGGRESSIVE' | 'CAUTIOUS';
export type CompetitiveTarget = 'TITLE' | 'FINALS' | 'CONTENDER' | 'PLAYOFFS' | 'PLAY_IN' | 'GROWTH' | 'REBUILD';
export interface MandateGoal {
  category: 'COMPETITIVE' | 'FINANCIAL' | 'DEVELOPMENT'; label: string;
  target: CompetitiveTarget | 'TAX' | 'APRON' | 'UNRESTRICTED' | 'DEFENSE';
  threshold: number; wins?: number; round?: 'R2' | 'CONF_FINALS'; baseline?: number;
}
export interface MandateEvidence {
  rank: number | null; averageAge: number | null; priorNetRating: number | null;
  apron: 'BELOW_SECOND' | 'SECOND' | 'UNAVAILABLE'; payroll: number | null;
  topTwo: string[]; roster: { playerId: string; overall: number | null; birthDate: string | null }[];
}
export interface MandatePackage {
  id: string; teamId: string; tenureStart: string; season: number; generatedDate: string;
  eligibility: 'PRESEASON' | 'MIDSEASON_UNAVAILABLE'; profile: FranchiseOwnerProfile;
  evidence: MandateEvidence; proposed: MandateGoal[];
  commitment?: { choice: Commitment; date: string; goals: MandateGoal[]; initialTrust: number;
    trustDelta: number; penaltyMultiplier: number; budgetBase: number; budgetBonus: number; receipt: string };
  deadline?: { date: string; memo: 'Pleased' | 'On Track' | 'Concerned' | 'Urgent Warning'; snapshot: ReviewEvidence; progress: GoalProgress[] };
  relief?: { date: string; requestId: string; injuryId: string; playerId: string; actualMissed: number; forecastOnly: false; goals: MandateGoal[] };
  review?: SeasonReview;
}
export type Seat = 'UNTOUCHABLE' | 'SOLID' | 'LUKEWARM' | 'HOT_SEAT' | 'TERMINATED';
export interface GoalProgress { category: MandateGoal['category']; label: string; progress: number | null; grade: 'PASSED' | 'PARTIAL' | 'FAILED' | 'UNAVAILABLE'; evidence: string }
export interface ReviewEvidence {
  date: string; gp: number; wins: number; leagueRank: number | null; conferenceRank: number | null;
  netRating: number | null; defenseRank: number | null; playoffRound: number; championship: boolean;
  playoffSeriesWins: number; payroll: number | null; tax: number | null; apron2: number | null;
  financialSource: 'DEADLINE_CAP_SHEET' | 'REGULAR_SEASON_CLOSING_BOOKS'; completeSeason: boolean;
}
export interface SeasonReview {
  date: string; status: 'ASSESSED' | 'UNAVAILABLE'; goals: GoalProgress[]; snapshot: ReviewEvidence;
  score: number | null; grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F' | null;
  initialTrust: number; finalTrust: number; delta: number; seat: Seat; protected: boolean;
  nextBudget: number; budgetBase: number;
}
export interface OwnershipState {
  version: 1; trust: number; cannotBeFired: boolean; packages: Record<string, MandatePackage>;
  dismissal?: { packageId: string; date: string; teamId: string };
}
export class OwnershipError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const ownershipState = (save: SaveHandle) => save.db.select().from(saveMeta).get()?.settings.ownerMandates as OwnershipState | undefined;
export function ownershipContext(save: SaveHandle) {
  const meta = savedMetaRow(save);
  const year = save.db.select().from(season).orderBy(desc(season.season)).get()?.season;
  const tenure = readGmTenure(meta.settings.gmCareer, meta.userTeamId);
  return { meta, year, tenure };
}
export function currentMandate(save: SaveHandle): MandatePackage | undefined {
  const { year, tenure } = ownershipContext(save);
  const state = ownershipState(save);
  return tenure && year ? state?.packages[`${tenure.teamId}:${tenure.startDate}:${year}`] : state?.dismissal ? state.packages[state.dismissal.packageId] : undefined;
}
export function writeOwnership(save: SaveHandle, state: OwnershipState, budget?: number, teamId?: string) {
  const meta = savedMetaRow(save);
  const ecosystem = meta.settings.coachingEcosystem as { budgets: Record<string, number> } | undefined;
  if (budget !== undefined && (!ecosystem || !teamId)) throw new OwnershipError(409, 'Operating staff budget is unavailable.');
  // The existing COACH budget funds all operating staff, including front-office staff. Never touches owner cash or player caps.
  save.db.update(saveMeta).set({ settings: { ...meta.settings, ownerMandates: state,
    ...(budget !== undefined ? { coachingEcosystem: { ...ecosystem, budgets: { ...ecosystem!.budgets, [teamId!]: budget } } } : {}) },
    ...(state.dismissal ? { userTeamId: null } : {}) }).run();
}
export function operatingBudget(save: SaveHandle, teamId: string): number | undefined {
  return (save.db.select().from(saveMeta).get()!.settings.coachingEcosystem as { budgets: Record<string, number> } | undefined)?.budgets[teamId];
}

/** GAME thresholds; OVR is mean of best eight, tied rosters ordered by team ID. No RNG consumption. */
export function proposedGoals(e: MandateEvidence, p: FranchiseOwnerProfile): MandateGoal[] {
  let competitive: MandateGoal;
  if (e.rank !== null && (e.rank <= 4 || (e.apron === 'SECOND' && e.rank <= 12))) {
    competitive = { category: 'COMPETITIVE', target: p.patience === 'WIN_NOW_IMPATIENT' ? 'TITLE' : 'FINALS', threshold: 1, label: p.patience === 'WIN_NOW_IMPATIENT' ? 'Win the championship' : 'Reach the League Finals' };
  } else if ((e.rank !== null && e.rank <= 10) || (e.apron === 'SECOND' && p.spending === 'PRAGMATIC_CONTENDER')) {
    competitive = { category: 'COMPETITIVE', target: 'CONTENDER', threshold: 1, wins: 50, round: e.apron === 'SECOND' ? 'CONF_FINALS' : 'R2', label: `Win 50 games AND reach ${e.apron === 'SECOND' ? 'Conference Finals' : 'Conference Semifinals'}` };
  } else if (p.spending === 'BLANK_CHECK_BILLIONAIRE' || (e.rank !== null && e.rank <= 18)) {
    competitive = { category: 'COMPETITIVE', target: 'PLAYOFFS', threshold: 1, label: 'Qualify for the playoff first round (top six or survive Play-In)' };
  } else if (e.rank !== null && e.rank <= 22 && e.priorNetRating !== null && (e.averageAge ?? 30) >= 23) {
    competitive = { category: 'COMPETITIVE', target: 'GROWTH', threshold: 1, wins: 36, baseline: e.priorNetRating, label: `Win 36 games AND improve net rating above ${e.priorNetRating.toFixed(2)}` };
  } else {
    competitive = { category: 'COMPETITIVE', target: 'REBUILD', threshold: 23, label: 'Authorized rebuild: finish bottom eight in league record (ties by team ID)' };
  }
  const tax = p.spending === 'PENNY_PINCHER' && (e.rank === null || e.rank > 3);
  return [competitive,
    { category: 'FINANCIAL', target: tax ? 'TAX' : p.spending === 'BLANK_CHECK_BILLIONAIRE' ? 'UNRESTRICTED' : 'APRON', threshold: 1,
      label: tax ? 'Be strictly below the saved luxury-tax line at trade deadline close' : p.spending === 'BLANK_CHECK_BILLIONAIRE' ? 'Win at all costs: no additional owner mandate; CBA restrictions still apply' : 'Finish strictly below the second apron (regular-season closing books)' },
    { category: 'DEVELOPMENT', target: 'DEFENSE', threshold: 10, label: 'Finish top ten in defensive efficiency (all 30 teams; ties by team ID)' }];
}
export function commitmentTerms(pkg: MandatePackage, choice: Commitment) {
  const goals = structuredClone(pkg.proposed);
  const primary = goals[0]!;
  if (choice === 'CAUTIOUS') {
    // Blank-check and second-apron policy cannot be bargained away by a rebuild pivot.
    if (pkg.profile.spending === 'BLANK_CHECK_BILLIONAIRE' || pkg.evidence.apron === 'SECOND') throw new OwnershipError(409, 'Rebuild conflicts with the owner’s current spending expectations.');
    Object.assign(primary, { target: 'REBUILD', threshold: 23, label: 'Authorized rebuild: finish bottom eight in league record (ties by team ID)' });
  }
  if (choice === 'AGGRESSIVE') {
    if (primary.target === 'FINALS') { primary.target = 'TITLE'; primary.label = 'Win the championship'; }
    else if (primary.target === 'TITLE') { primary.wins = 60; primary.label = 'Win 60 games AND the championship'; }
    else if (primary.target === 'CONTENDER') { primary.wins = 55; primary.round = 'CONF_FINALS'; primary.label = 'Win 55 games AND reach Conference Finals'; }
    else if (primary.target === 'PLAYOFFS' || primary.target === 'PLAY_IN') { primary.target = 'CONTENDER'; primary.wins = 50; primary.round = 'R2'; primary.label = 'Win 50 games AND reach Conference Semifinals'; }
    else { primary.target = 'PLAY_IN'; primary.threshold = 1; primary.label = 'Earn a Play-In berth (top ten conference seed, ties by team ID)'; }
    goals[2] = { category: 'DEVELOPMENT', target: 'DEFENSE', threshold: 5, label: 'Finish top five in defensive efficiency (all 30 teams; ties by team ID)' };
  }
  return { goals, trustDelta: choice === 'AGGRESSIVE' ? 10 : choice === 'CAUTIOUS' && pkg.profile.patience === 'WIN_NOW_IMPATIENT' ? -10 : 0,
    penaltyMultiplier: choice === 'AGGRESSIVE' ? 1.5 : 1 };
}

/** Creation/open boundary. Late saves receive an explicitly uncommittable package, never a fabricated preseason promise. */
function generateOwnerMandate(save: SaveHandle): MandatePackage | undefined {
  const { meta, year, tenure } = ownershipContext(save);
  if (!year || !tenure || tenure.startDate > meta.currentDate) return;
  const id = `${tenure.teamId}:${tenure.startDate}:${year}`;
  if (ownershipState(save)?.packages[id]) return;
  const profile = ownerProfiles(save)?.teams[tenure.teamId];
  if (!profile) return;
  const all = ownerRosterEvidence(save);
  const roster = all.filter(r => r.teamId === tenure.teamId).sort((a, b) => (b.overall ?? -1) - (a.overall ?? -1) || a.playerId.localeCompare(b.playerId));
  const strengths = [...new Set(all.map(r => r.teamId))].map(teamId => {
    const ratings = all.filter(r => r.teamId === teamId && r.overall !== null).map(r => r.overall!).sort((a, b) => b - a).slice(0, 8);
    return { teamId, strength: ratings.reduce((n, x) => n + x, 0) / ratings.length };
  }).sort((a, b) => b.strength - a.strength || a.teamId.localeCompare(b.teamId));
  const prior = save.db.select().from(teamSeasonStats).all().find(r => r.teamId === tenure.teamId && r.season === year - 1 && r.seasonType === 'REGULAR_SEASON' && r.gp === 82);
  const fin = seasonFinancials(save, year);
  const payroll = fin.ok ? new SaveReader(save).teamSalaryFor(tenure.teamId, year, fin.lf) : null;
  const ages = roster.flatMap(p => p.birthDate ? [(Date.parse(meta.currentDate) - Date.parse(p.birthDate)) / 31_557_600_000] : []);
  const evidence: MandateEvidence = { rank: strengths.length === 30 && strengths.every(r => Number.isFinite(r.strength)) ? strengths.findIndex(r => r.teamId === tenure.teamId) + 1 : null,
    averageAge: ages.length === roster.length && ages.length ? ages.reduce((n, x) => n + x, 0) / ages.length : null,
    priorNetRating: prior?.netRtg ?? null, apron: fin.ok && payroll !== null ? payroll >= fin.lf.apron2 ? 'SECOND' : 'BELOW_SECOND' : 'UNAVAILABLE',
    payroll, topTwo: roster.filter(r => r.overall !== null).slice(0, 2).map(r => r.playerId), roster: roster.map(({ playerId, overall, birthDate }) => ({ playerId, overall, birthDate })) };
  return { id, teamId: tenure.teamId, tenureStart: tenure.startDate, season: year, generatedDate: meta.currentDate,
    eligibility: meta.currentDate <= buildLeagueCalendar(year).keyDates.regularSeasonStart ? 'PRESEASON' : 'MIDSEASON_UNAVAILABLE',
    profile, evidence, proposed: proposedGoals(evidence, profile) };
}
export function ensureOwnerMandates(save: SaveHandle): void {
  const pkg = generateOwnerMandate(save);
  if (!pkg) return;
  const state = ownershipState(save) ?? { version: 1, trust: 60, cannotBeFired: false, packages: {} };
  state.packages[pkg.id] = pkg; writeOwnership(save, state);
}
export function ownerOffice(save: SaveHandle) {
  const pkg = currentMandate(save), state = ownershipState(save);
  const budget = pkg ? operatingBudget(save, pkg.teamId) : undefined;
  const relief = pkg?.commitment && !pkg.review && !pkg.relief ? reliefOffer(save, pkg) : null;
  return { package: pkg ?? null, trust: state?.trust ?? 60, cannotBeFired: state?.cannotBeFired ?? false, budget: budget ?? null,
    seat: seatForTrust(state?.trust ?? 60), dismissed: !!state?.dismissal, relief,
    history: Object.values(state?.packages ?? {}).filter(p => p.review).sort((a, b) => b.season - a.season),
    progress: pkg?.review?.goals ?? (pkg?.commitment ? evaluateGoals(pkg, reviewEvidence(save, pkg, savedMetaColumns(save).currentDate, false), false) : []),
    stateVersion: hash({ pkg, budget, relief, date: savedMetaColumnsIfAny(save)?.currentDate }),
    options: pkg && !pkg.commitment && pkg.eligibility === 'PRESEASON' ? (['STANDARD', 'AGGRESSIVE', 'CAUTIOUS'] as const).map(choice => {
      try { return { choice, ...commitmentTerms(pkg, choice), available: budget !== undefined, reason: budget === undefined ? 'Operating budget unavailable' : null }; }
      catch (e) { return { choice, goals: [], trustDelta: 0, penaltyMultiplier: 1, available: false, reason: (e as Error).message }; }
    }) : [] };
}

/** Trust is integer rounded once, then clamped, before threshold selection. */
export const clampTrust = (trust: number) => Math.max(0, Math.min(100, Math.round(trust)));
export function seatForTrust(trust: number): Seat {
  const t = clampTrust(trust);
  return t >= 80 ? 'UNTOUCHABLE' : t >= 55 ? 'SOLID' : t >= 35 ? 'LUKEWARM' : t >= 15 ? 'HOT_SEAT' : 'TERMINATED';
}

/** Bounded event/read projection. All standings ties use team ID; incomplete league ranks remain unknown. */
export function reviewEvidence(save: SaveHandle, pkg: MandatePackage, date: string, final: boolean): ReviewEvidence {
  const stats = save.db.select().from(teamSeasonStats).all().filter(r => r.season === pkg.season && r.seasonType === 'REGULAR_SEASON');
  const teams = save.db.select().from(team).all();
  const mine = stats.find(r => r.teamId === pkg.teamId);
  const allKnown = stats.length === 30 && stats.every(r => r.gp > 0);
  const sorted = [...stats].sort((a, b) => b.w / b.gp - a.w / a.gp || a.teamId.localeCompare(b.teamId));
  const conference = teams.find(t => t.id === pkg.teamId)?.conference;
  const sameConference = new Set(teams.filter(t => t.conference === conference).map(t => t.id));
  const defense = stats.filter(s => s.drtg !== null).sort((a, b) => a.drtg! - b.drtg! || a.teamId.localeCompare(b.teamId));
  const bracket = save.db.select().from(playoffSeries).all().filter(s => s.season === pkg.season && (s.highSeedTeamId === pkg.teamId || s.lowSeedTeamId === pkg.teamId) && ['R1', 'R2', 'CONF_FINALS', 'FINALS'].includes(s.round));
  const finals = bracket.find(s => s.round === 'FINALS');
  const fin = seasonFinancials(save, pkg.season);
  const assessment = final ? seasonTaxAssessment(save, pkg.season) : null;
  const closing = assessment?.status === 'ASSESSED' ? assessment.teams[pkg.teamId] : undefined;
  return { date, gp: mine?.gp ?? 0, wins: mine?.w ?? 0, leagueRank: allKnown ? sorted.findIndex(r => r.teamId === pkg.teamId) + 1 : null,
    conferenceRank: allKnown ? sorted.filter(r => sameConference.has(r.teamId)).findIndex(r => r.teamId === pkg.teamId) + 1 : null,
    netRating: mine?.netRtg ?? null, defenseRank: defense.length === 30 ? defense.findIndex(r => r.teamId === pkg.teamId) + 1 : null,
    playoffRound: Math.max(0, ...bracket.map(s => ['R1', 'R2', 'CONF_FINALS', 'FINALS'].indexOf(s.round) + 1)),
    championship: !!finals && finals.winnerTeamId === pkg.teamId && Math.max(finals.highWins, finals.lowWins) === 4,
    playoffSeriesWins: bracket.filter(s => s.winnerTeamId === pkg.teamId && Math.max(s.highWins, s.lowWins) === 4).length,
    payroll: final ? closing?.salary ?? null : fin.ok ? new SaveReader(save).teamSalaryFor(pkg.teamId, pkg.season, fin.lf) : null,
    tax: final ? assessment?.financials.tax ?? null : fin.ok ? fin.lf.tax : null, apron2: fin.ok ? fin.lf.apron2 : null,
    financialSource: final ? 'REGULAR_SEASON_CLOSING_BOOKS' : 'DEADLINE_CAP_SHEET', completeSeason: stats.length === 30 && stats.every(s => s.gp === 82) };
}
export function evaluateGoals(pkg: MandatePackage, e: ReviewEvidence, final: boolean): GoalProgress[] {
  const goals = pkg.relief?.goals ?? pkg.commitment?.goals ?? pkg.proposed;
  return goals.map(g => {
    let progress: number | null = null, evidence = '';
    const paceWins = final ? e.wins : e.gp ? e.wins * 82 / e.gp : 0;
    if (g.category === 'COMPETITIVE') {
      switch (g.target) {
        case 'TITLE': progress = e.championship ? 1 : e.playoffRound === 4 ? .5 : 0; break;
        case 'FINALS': progress = e.playoffRound >= 4 ? 1 : e.playoffRound / 4; break;
        case 'CONTENDER': progress = Math.min(paceWins / (g.wins ?? 50), e.playoffRound / (g.round === 'CONF_FINALS' ? 3 : 2)); break;
        case 'PLAYOFFS': progress = e.playoffRound >= 1 ? 1 : !final && e.conferenceRank !== null ? e.conferenceRank <= 6 ? 1 : e.conferenceRank <= 10 ? .5 : 0 : 0; break;
        case 'PLAY_IN': progress = e.conferenceRank === null ? null : e.conferenceRank <= 10 ? 1 : 10 / e.conferenceRank; break;
        case 'GROWTH': progress = e.netRating === null || g.baseline === undefined ? null : Math.min(paceWins / (g.wins ?? 36), e.netRating > g.baseline ? 1 : .4); break;
        case 'REBUILD': progress = e.leagueRank === null ? null : e.leagueRank / 23; break;
      }
      if (g.target === 'TITLE' && g.wins) progress = Math.min(progress ?? 0, paceWins / g.wins);
      // A deadline memo reports standings/win pace; future playoff results are not called a failure in February.
      if (!final && ['TITLE', 'FINALS', 'CONTENDER'].includes(g.target)) progress = e.gp ? Math.min(paceWins / (g.wins ?? (g.target === 'CONTENDER' ? 50 : 55)), e.conferenceRank !== null && e.conferenceRank > 8 ? .4 : 1) : null;
      if (final && !e.completeSeason) progress = null;
      evidence = `${e.wins} wins / ${e.gp} games; conference rank ${e.conferenceRank ?? 'unavailable'}; league rank ${e.leagueRank ?? 'unavailable'}; round ${e.playoffRound}; net rating ${e.netRating ?? 'unavailable'}.`;
    } else if (g.target === 'DEFENSE') {
      progress = e.defenseRank === null || (final && !e.completeSeason) ? null : g.threshold / e.defenseRank;
      evidence = `Defensive efficiency rank ${e.defenseRank ?? 'unavailable'}; all 30 saved team ratings required.`;
    } else if (g.target === 'UNRESTRICTED') { progress = 1; evidence = 'No additional owner restriction; existing CBA and transaction authority remain enforced.'; }
    else if (g.target === 'TAX') {
      const recorded = pkg.deadline?.snapshot ?? (!final && e.date === buildLeagueCalendar(pkg.season).keyDates.tradeDeadline ? e : null);
      progress = recorded?.payroll !== null && recorded?.payroll !== undefined && recorded.tax !== null ? recorded.payroll < recorded.tax ? 1 : 0 : null;
      evidence = recorded ? `Deadline ${recorded.date}: Team Salary ${recorded.payroll ?? 'unavailable'}, tax line ${recorded.tax ?? 'unavailable'}.` : 'Deadline close evidence unavailable; current payroll cannot replace it.';
    } else if (g.target === 'APRON') {
      progress = e.payroll !== null && e.apron2 !== null ? e.payroll < e.apron2 ? 1 : 0 : null;
      evidence = `${e.financialSource}: Team Salary ${e.payroll ?? 'unavailable'}, second apron ${e.apron2 ?? 'unavailable'}.`;
    }
    progress = progress === null ? null : Math.max(0, Math.min(1, progress));
    return { category: g.category, label: g.label, progress, grade: progress === null ? 'UNAVAILABLE' : progress >= 1 ? 'PASSED' : progress >= .5 ? 'PARTIAL' : 'FAILED', evidence };
  });
}
/** Deadline-only call; caller performs the cheap date compare before any DB read. Exactly one write, no Inbox row duplication. */
export function recordOwnerDeadline(save: SaveHandle, year: number, date: string): void {
  if (!save.sqlite.inTransaction) throw new Error('Owner deadline review requires the simulation transaction.');
  const pkg = currentMandate(save);
  if (!pkg?.commitment || pkg.season !== year || pkg.deadline || pkg.review) return;
  const snapshot = reviewEvidence(save, pkg, date, false), progress = evaluateGoals(pkg, snapshot, false);
  const known = progress.flatMap(g => g.progress === null ? [] : [g.progress]);
  const score = known.length ? known.reduce((n, x) => n + x, 0) / known.length : 0;
  pkg.deadline = { date, snapshot, progress, memo: score >= .9 ? 'Pleased' : score >= .7 ? 'On Track' : score >= .4 ? 'Concerned' : 'Urgent Warning' };
  const state = ownershipState(save)!; state.packages[pkg.id] = pkg; writeOwnership(save, state);
}
function reliefOffer(save: SaveHandle, pkg: MandatePackage) {
  const { meta } = ownershipContext(save);
  if (!pkg.commitment || meta.currentDate > buildLeagueCalendar(pkg.season).keyDates.regularSeasonEnd) return null;
  for (const row of save.db.select().from(injury).all().sort((a, b) => a.dateOccurred.localeCompare(b.dateOccurred) || a.id.localeCompare(b.id))) {
    if (!pkg.evidence.topTwo.includes(row.playerId) || row.dateOccurred < pkg.commitment.date || row.dateOccurred > meta.currentDate) continue;
    if (!ownerRosterEvidence(save).some(r => r.teamId === pkg.teamId && r.playerId === row.playerId)) continue;
    // Actual FINAL games during the documented injury interval, excluding any recorded appearance. Forecast return dates never establish absence.
    const missed = save.sqlite.prepare(`SELECT COUNT(*) AS n FROM game g WHERE g.season=? AND g.season_type='REGULAR_SEASON' AND g.status='FINAL'
      AND (g.home_team_id=? OR g.away_team_id=?) AND g.date>=? AND g.date<? AND g.date<=?
      AND NOT EXISTS (SELECT 1 FROM player_game_log l WHERE l.game_id=g.id AND l.player_id=?)`).get(pkg.season, pkg.teamId, pkg.teamId, row.dateOccurred, row.actualReturn ?? '9999-12-31', meta.currentDate, row.playerId) as { n: number };
    if (missed.n < 30) continue;
    const goals = structuredClone(pkg.commitment.goals), primary = goals[0]!;
    if (primary.target === 'REBUILD') return null;
    const revised: MandateGoal = primary.target === 'TITLE' ? { category: 'COMPETITIVE', target: 'FINALS', threshold: 1, label: 'Injury relief: reach the League Finals' }
      : primary.target === 'FINALS' || primary.target === 'CONTENDER' ? { category: 'COMPETITIVE', target: 'PLAYOFFS', threshold: 1, label: 'Injury relief: qualify for the playoff first round' }
      : { category: 'COMPETITIVE', target: 'PLAY_IN', threshold: 1, label: 'Injury relief: earn a Play-In berth (top ten conference seed)' };
    goals[0] = revised;
    return { injuryId: row.id, playerId: row.playerId, actualMissed: missed.n, forecastOnly: false as const, goals,
      terms: 'Competitive target only; prior deadline evidence and financial/development obligations stay binding. No trust or budget refund. Requests close at regular-season end.' };
  }
  return null;
}
export function requestOwnerRelief(save: SaveHandle, input: { stateVersion?: unknown; requestId?: unknown }) {
  return save.sqlite.transaction(() => {
    const pkg = currentMandate(save);
    if (typeof input.requestId !== 'string' || !/^[\w-]{1,100}$/.test(input.requestId)) throw new OwnershipError(400, 'A bounded request ID is required.');
    if (pkg?.relief?.requestId === input.requestId) return ownerOffice(save);
    const view = ownerOffice(save);
    if (!pkg || !view.relief || pkg.review || pkg.relief) throw new OwnershipError(409, 'No qualifying top-two preseason player has 30 actual injury absences before season end.');
    if (view.stateVersion !== input.stateVersion) throw new OwnershipError(409, 'Stale relief preview; review current terms.');
    const { terms: _terms, ...offer } = view.relief;
    pkg.relief = { ...offer, requestId: input.requestId, date: ownershipContext(save).meta.currentDate };
    const state = ownershipState(save)!; state.packages[pkg.id] = pkg; writeOwnership(save, state); return ownerOffice(save);
  }).immediate();
}
/** GAME rubric: 60/20/20; partial credit >=50%, pass=100%. Unknown evidence never penalizes trust. */
export function seasonReview(pkg: MandatePackage, evidence: ReviewEvidence, trust: number, protectedSeat: boolean): SeasonReview {
  const goals = evaluateGoals(pkg, evidence, true), known = goals.every(g => g.progress !== null);
  const score = known ? Math.round(goals.reduce((n, g, i) => n + g.progress! * [60, 20, 20][i]!, 0) * 100) / 100 : null;
  const grade = score === null ? null : goals.every(g => g.grade === 'PASSED') ? 'A+' : score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F';
  const baseDelta = grade === 'A+' ? 60 : grade === 'A' ? 30 : grade === 'B' ? 10 : grade === 'D' ? -15 : grade === 'F' ? -30 : 0;
  const delta = Math.round(baseDelta * (baseDelta < 0 ? pkg.commitment?.penaltyMultiplier ?? 1 : 1));
  const finalTrust = clampTrust(trust + delta), budgetBase = pkg.commitment?.budgetBase ?? 0;
  const multiplier = grade === 'A+' ? 1.15 : grade === 'A' ? 1.1 : grade === 'B' ? 1.05 : grade === 'D' ? .9 : grade === 'F' ? .8 : 1;
  return { date: evidence.date, status: known ? 'ASSESSED' : 'UNAVAILABLE', goals, snapshot: evidence, score, grade,
    initialTrust: pkg.commitment?.initialTrust ?? trust, finalTrust, delta: finalTrust - trust, seat: seatForTrust(finalTrust),
    protected: protectedSeat && finalTrust < 15, budgetBase, nextBudget: Math.round(budgetBase * multiplier) };
}
/** At rollover, saved closing books/stats survive roster transitions. One write includes review and next preseason package. */
export function reviewOwnerSeason(save: SaveHandle, year: number, date: string): void {
  if (!save.sqlite.inTransaction) throw new Error('Owner season review requires the rollover transaction.');
  const { tenure } = ownershipContext(save), state = ownershipState(save);
  if (!tenure || !state || state.dismissal) return;
  const pkg = state.packages[`${tenure.teamId}:${tenure.startDate}:${year}`];
  let nextBudget: number | undefined;
  if (pkg?.commitment && !pkg.review) {
    pkg.review = seasonReview(pkg, reviewEvidence(save, pkg, date, true), state.trust, state.cannotBeFired);
    state.trust = pkg.review.finalTrust; nextBudget = pkg.review.nextBudget;
    if (pkg.review.status === 'ASSESSED' && pkg.review.seat === 'TERMINATED' && !state.cannotBeFired) state.dismissal = { packageId: pkg.id, date, teamId: pkg.teamId };
  }
  const next = !state.dismissal ? generateOwnerMandate(save) : undefined;
  if (next) state.packages[next.id] = next;
  if (nextBudget !== undefined || next) writeOwnership(save, state, nextBudget, tenure.teamId);
}
export function setOwnerSandbox(save: SaveHandle, enabled: unknown) {
  if (typeof enabled !== 'boolean') throw new OwnershipError(400, 'Cannot Be Fired must be a boolean.');
  return save.sqlite.transaction(() => {
    const state = ownershipState(save);
    if (!state || state.dismissal) throw new OwnershipError(409, 'Sandbox protection must be set before dismissal.');
    if (state.cannotBeFired !== enabled) { state.cannotBeFired = enabled; writeOwnership(save, state); }
    return ownerOffice(save);
  }).immediate();
}

/** Ordinal team/season slots prevent a restored branch from minting achievements with new request IDs.
 * Legacy or incomplete evidence stays unavailable; injury revisions never replace the original promise. */
export function ownershipAchievementFacts(save: SaveHandle) {
  return Object.values(ownershipState(save)?.packages ?? {}).flatMap(pkg => {
    const c = pkg.commitment, r = pkg.review, d = pkg.deadline;
    const calendar = buildLeagueCalendar(pkg.season);
    if (pkg.eligibility !== 'PRESEASON' || !c || !r || r.status !== 'ASSESSED' || !d
      || pkg.generatedDate > calendar.keyDates.regularSeasonStart || c.date > calendar.keyDates.regularSeasonStart
      || d.date !== calendar.keyDates.tradeDeadline || r.date <= calendar.keyDates.regularSeasonEnd) return [];
    const { relief: _relief, ...originalPackage } = pkg;
    const original = evaluateGoals(originalPackage, r.snapshot, true);
    const initialTarget = c.goals[0]?.target;
    const tax = d.progress.find(g => g.category === 'FINANCIAL');
    return [{ slot: `ownership:${pkg.teamId}:${pkg.season}`, sourceId: pkg.id, metrics: {
      ownerOverdeliverer: r.snapshot.championship && (initialTarget === 'REBUILD' || initialTarget === 'PLAY_IN') ? 1 : 0,
      ownerCalledShot: c.choice === 'AGGRESSIVE' && r.grade === 'A+' && original.length === 3 && original.every(g => g.grade === 'PASSED') ? 1 : 0,
      ownerHotSeat: seatForTrust(c.initialTrust) === 'HOT_SEAT' && c.initialTrust < 25 && r.finalTrust > 75 ? 1 : 0,
      ownerTaxArtist: pkg.profile.spending === 'PENNY_PINCHER' && c.goals[1]?.target === 'TAX' && tax?.grade === 'PASSED'
        && d.snapshot.payroll !== null && d.snapshot.tax !== null && d.snapshot.payroll < d.snapshot.tax && r.snapshot.playoffSeriesWins >= 1 ? 1 : 0,
    } }];
  });
}
export function commitOwnerMandate(save: SaveHandle, input: { choice?: unknown; stateVersion?: unknown; requestId?: unknown }) {
  return save.sqlite.transaction(() => {
    if (!['STANDARD', 'AGGRESSIVE', 'CAUTIOUS'].includes(String(input.choice)) || typeof input.requestId !== 'string' || !/^[\w-]{1,100}$/.test(input.requestId)) throw new OwnershipError(400, 'A commitment and bounded request ID are required.');
    const pkg = currentMandate(save);
    if (!pkg) throw new OwnershipError(409, 'Preseason mandate evidence unavailable.');
    if (pkg.commitment) {
      if (pkg.commitment.receipt === input.requestId && pkg.commitment.choice === input.choice) return ownerOffice(save);
      throw new OwnershipError(409, 'This season already has a different commitment.');
    }
    const { meta } = ownershipContext(save);
    if (pkg.eligibility !== 'PRESEASON' || meta.currentDate > buildLeagueCalendar(pkg.season).keyDates.regularSeasonStart) throw new OwnershipError(409, 'Preseason commitments are closed; no retroactive promise is recorded.');
    if (input.stateVersion !== ownerOffice(save).stateVersion) throw new OwnershipError(409, 'Stale preview; review the current terms.');
    const budgetBase = operatingBudget(save, pkg.teamId);
    if (budgetBase === undefined) throw new OwnershipError(409, 'Operating staff budget unavailable.');
    const terms = commitmentTerms(pkg, input.choice as Commitment), state = ownershipState(save)!;
    const budgetBonus = input.choice === 'AGGRESSIVE' ? Math.round(budgetBase * 0.15) : 0;
    pkg.commitment = { choice: input.choice as Commitment, date: meta.currentDate, ...terms, initialTrust: state.trust, budgetBase, budgetBonus, receipt: input.requestId };
    state.trust = Math.max(0, Math.min(100, state.trust + terms.trustDelta)); state.packages[pkg.id] = pkg;
    writeOwnership(save, state, budgetBase + budgetBonus, pkg.teamId);
    return ownerOffice(save);
  }).immediate();
}
