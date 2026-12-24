import { COACH_PERK_BRANCH, COACH_PERK_IDS, UNSUPPORTED_COACH_PERKS } from '@nba/engine';
import type { CoachProgressionState } from './progression.js';
import { coachHeadshot } from './portraits.js';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { deriveSeed, Rng } from '@nba/core';
import { coach, coachProfile, owner, person, saveMeta, season, staff, staffCarouselEvent, team, type SaveHandle } from '@nba/schema';
import { OFFENSIVE_SYSTEMS, type OffensiveSystem, type PnRCoverage } from '@nba/schema/enums';
import { headCoachStaffId } from '../franchise/staffService.js';
import { extensionClock } from '../contracts/extensionClock.js';
import type { CoachingCandidate, CoachingIdentity, CoachingMarketDto } from './ecosystemTypes.js';
import { COACH_IDENTITY_SOURCE, FORMER_COACHES, FORMER_COACH_SOURCES, HEAD_COACHES_2026, SOURCED_ASSISTANTS_2026 } from './realCoaches.js';
import { applyRealCoachRating } from './coachService.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

interface Ecosystem {
  version: 1; profiles: Record<string, CoachingIdentity>; budgets: Record<string, number>;
  receipts: Record<string, { candidateId: string; teamId: string }>;
  marketRevision?: number;
}
const namespace = (save: SaveHandle) => save.db.select().from(saveMeta).get()!.settings.coachingEcosystem as Ecosystem | undefined;
function persist(save: SaveHandle, value: Ecosystem) {
  const meta = save.db.select().from(saveMeta).get()!;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, coachingEcosystem: value } }).run();
}
export class CoachingMarketError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 409, message: string) { super(message); }
}
const FIRST = ['Adrian', 'Marcus', 'Julian', 'Ellis', 'Darius', 'Owen', 'Andre', 'Isaiah', 'Miles', 'Theo', 'Devin', 'Leon'];
const LAST = ['Bennett', 'Carter', 'Morgan', 'Reed', 'Hayes', 'Brooks', 'Sullivan', 'Grant', 'Walker', 'Collins', 'Davis', 'Parker'];
const systems: readonly OffensiveSystem[] = ['PACE_AND_SPACE', 'FIVE_OUT_MOTION', 'HELIOCENTRIC_PNR', 'GRIT_AND_GRIND', 'TRIANGLE'];

function identity(seed: number, id: string, source: CoachingIdentity['source'], background: CoachingIdentity['background']): CoachingIdentity {
  const rng = new Rng(deriveSeed(seed, 'coach-ecosystem-v1', id));
  return { source, sourceUrl: source === 'NBCA_2026' ? COACH_IDENTITY_SOURCE : null, background,
    potential: rng.nextInt(85, 99), pace: (['GRIND', 'BALANCED', 'SEVEN_SECONDS'] as const)[rng.nextInt(0, 2)]!,
    coverage: (['DROP', 'SWITCH', 'BLITZ', 'ICE', 'HEDGE'] as PnRCoverage[])[rng.nextInt(0, 4)]!,
    youthTrust: rng.nextInt(20, 90), adaptable: rng.nextInt(0, 1) === 1, ego: rng.nextInt(25, 85) };
}

/** Explicit save-creation/open boundary only. No writes in market/profile readers or game loops. */
export function ensureCoachingEcosystem(save: SaveHandle): void {
  const meta = save.db.select().from(saveMeta).get();
  if (!meta) return;
  const existing = namespace(save);
  if (existing?.version === 1) return ensureAssistantRecruitment(save);
  save.sqlite.transaction(() => {
    const data: Ecosystem = { version: 1, profiles: {}, budgets: {}, receipts: {} };
    const s = save.db.select().from(season).get()?.season ?? 2026;
    for (const t of save.db.select().from(team).all()) {
      const id = headCoachStaffId(save, t.id);
      const st = save.db.select().from(staff).where(eq(staff.id, id)).get();
      if (!st) continue;
      const p = save.db.select().from(person).where(eq(person.id, st.personId)).get()!;
      const isPlaceholder = p.firstName === t.city && p.lastName === 'Head Coach';
      const realName = s === 2026 ? HEAD_COACHES_2026[t.id] : undefined;
      if (isPlaceholder && realName) {
        const [firstName, ...rest] = realName.split(' ');
        save.db.update(person).set({ firstName: firstName!, lastName: rest.join(' ') }).where(eq(person.id, p.id)).run();
        applyRealCoachRating(save, id, realName);
      }
      data.profiles[id] = identity(meta.saveSeed, id, isPlaceholder && realName ? 'NBCA_2026' : 'EXISTING', 'HEAD_COACH');
      const current = save.db.select().from(coach).where(eq(coach.staffId, id)).get();
      if (current) data.profiles[id]!.potential = Math.max(data.profiles[id]!.potential, current.tacticalOffense, current.tacticalDefense, current.playerDevelopment, current.manManagement);
      const payroll = save.db.select().from(staff).where(eq(staff.teamId, t.id)).all().reduce((sum, row) => sum + row.salary, 0);
      const o = save.db.select().from(owner).where(eq(owner.teamId, t.id)).get();
      // GAME convention: operating-staff budget tied to the saved owner's frugality, never player cap space.
      data.budgets[t.id] = Math.max(payroll, 20_000_000 - (o?.frugality ?? 50) * 100_000);
    }
    const names = new Set(save.db.select().from(person).all().map(p => `${p.firstName} ${p.lastName}`));
    const pool = [...FORMER_COACHES.map((name, i) => ({ name, id: `coach-market-former-${i}`, source: 'FORMER_HEAD_COACH' as const, background: 'HEAD_COACH' as const })),
      ...FIRST.map((first, i) => ({ name: `${first} ${LAST[i]}`, id: `coach-market-generated-${i}`, source: 'GENERATED' as const, background: i < 6 ? 'ASSISTANT' as const : 'HEAD_COACH' as const }))];
    for (const item of pool) {
      if (names.has(item.name)) continue;
      const rng = new Rng(deriveSeed(meta.saveSeed, 'coach-market-v1', item.id));
      const [firstName, ...rest] = item.name.split(' '), scheme = systems[rng.nextInt(0, systems.length - 1)]!;
      const ratings = { tactician: rng.nextInt(63, 84), motivator: rng.nextInt(65, 88), developer: rng.nextInt(65, 87) };
      save.db.insert(person).values({ id: `${item.id}-person`, firstName: firstName!, lastName: rest.join(' '), nationality: [], kind: 'STAFF' }).run();
      save.db.insert(staff).values({ id: item.id, personId: `${item.id}-person`, role: item.background === 'ASSISTANT' ? 'LEAD_ASSISTANT' : 'HEAD_COACH', teamId: null,
        ratings, salary: rng.nextInt(3, 9) * 1_000_000, reputation: rng.nextInt(55, 85), history: [], dataQuality: { salary: 'GENERATED' } }).run();
      save.db.insert(coach).values({ staffId: item.id, tacticalOffense: ratings.tactician, tacticalDefense: rng.nextInt(63, 85), playerDevelopment: ratings.developer, manManagement: ratings.motivator, preferredScheme: scheme, analyticsAffinity: rng.nextInt(55, 85) }).run();
      save.db.insert(coachProfile).values({ staffId: item.id, rotationDepth: rng.nextInt(8, 11), staggerStars: true, foulTroublePolicy: 'STANDARD', timeoutAggressiveness: 0.6,
        hackAggressiveness: 0.2, preferredSystems: [scheme], adaptivity: rng.nextInt(50, 85) / 100 }).run();
      if (item.source === 'FORMER_HEAD_COACH') applyRealCoachRating(save, item.id, item.name);
      data.profiles[item.id] = identity(meta.saveSeed, item.id, item.source, item.background);
      if (item.source === 'FORMER_HEAD_COACH') data.profiles[item.id]!.sourceUrl = FORMER_COACH_SOURCES[0] ?? '';
    }
    persist(save, data);
  })();
  ensureAssistantRecruitment(save);
}

/** Additive open-boundary migration; no saved identity, salary, rating, hire or budget is replaced. */
function ensureAssistantRecruitment(save: SaveHandle): void {
  const data = namespace(save);
  if (!data || (data.marketRevision ?? 0) >= 2) return;
  save.sqlite.transaction(() => {
    const meta = save.db.select().from(saveMeta).get()!;
    const s = save.db.select().from(season).orderBy(season.season).all().at(-1)?.season;
    const names = new Set(save.db.select().from(person).all().map(p => `${p.firstName} ${p.lastName}`));
    if (s === 2026) for (const item of SOURCED_ASSISTANTS_2026) {
      const id = `coach-market-assistant-${item.id}`;
      if (names.has(item.name) || data.profiles[id]) continue;
      const rng = new Rng(deriveSeed(meta.saveSeed, 'coach-market-v1', id));
      const [firstName, ...lastName] = item.name.split(' '), scheme = systems[rng.nextInt(0, systems.length - 1)]!;
      const ratings = { tactician: rng.nextInt(63, 84), motivator: rng.nextInt(65, 88), developer: rng.nextInt(65, 87) };
      save.db.insert(person).values({ id: `${id}-person`, firstName: firstName!, lastName: lastName.join(' '), nationality: [], kind: 'STAFF' }).run();
      save.db.insert(staff).values({ id, personId: `${id}-person`, role: 'LEAD_ASSISTANT', teamId: null, ratings, salary: rng.nextInt(3, 9) * 1_000_000, reputation: rng.nextInt(55, 85), history: [], dataQuality: { salary: 'GENERATED' } }).run();
      save.db.insert(coach).values({ staffId: id, tacticalOffense: ratings.tactician, tacticalDefense: rng.nextInt(63,85), playerDevelopment: ratings.developer, manManagement: ratings.motivator, preferredScheme: scheme, analyticsAffinity: rng.nextInt(55,85) }).run();
      save.db.insert(coachProfile).values({ staffId: id, rotationDepth: rng.nextInt(8,11), staggerStars: true, foulTroublePolicy: 'STANDARD', timeoutAggressiveness: 0.6, hackAggressiveness: 0.2, preferredSystems: [scheme], adaptivity: rng.nextInt(50,85)/100 }).run();
      data.profiles[id] = { ...identity(meta.saveSeed, id, 'NBA_ASSISTANT_2026', 'ASSISTANT'), sourceUrl: item.sourceUrl, sourceTeamId: item.teamId, sourceSeason: 2026 };
      names.add(item.name);
    }
    data.marketRevision = 2;
    persist(save, data);
  })();
}

function departureCost(row: typeof staff.$inferSelect, s: number): number {
  // Existing unknown-duration staff use an explicit one-season GAME buyout; known terms pay remaining full years.
  return row.salary * (row.contractEnd === null ? 1 : Math.max(0, row.contractEnd - s + 1));
}

function coachContractSeason(save: SaveHandle): number {
  const date = savedMetaColumns(save).currentDate;
  return Math.max(save.db.select().from(season).orderBy(season.season).all().at(-1)!.season, extensionClock(date).signingCapYear);
}

export function coachingMarket(save: SaveHandle, actorTeamId?: string): CoachingMarketDto {
  const meta = save.db.select().from(saveMeta).get()!, data = namespace(save);
  const teamId = actorTeamId ?? meta.userTeamId;
  if (!teamId) throw new CoachingMarketError(403, 'Choose a managed franchise to use the coach market.');
  if (!data) throw new CoachingMarketError(409, 'Coaching market is not initialized. Reopen the franchise.');
  if (data.budgets[teamId] === undefined) throw new CoachingMarketError(409, 'This franchise has no established operating staff budget.');
  const rows = save.db.select().from(staff).all(), people = new Map(save.db.select().from(person).all().map(p => [p.id, p]));
  const coaches = new Map(save.db.select().from(coach).all().map(c => [c.staffId, c]));
  const profiles = new Map(save.db.select().from(coachProfile).all().map(p => [p.staffId, p]));
  const headId = headCoachStaffId(save, teamId);
  const head = rows.find(r => r.id === headId);
  const s = coachContractSeason(save);
  const make = (row: typeof staff.$inferSelect): CoachingCandidate => {
    const c = coaches.get(row.id)!, p = profiles.get(row.id)!, name = people.get(row.personId)!;
    const tiers = (meta.settings.coachProgression as CoachProgressionState | undefined)?.coaches[row.id]?.tiers;
    const skillPreview = [...new Set(Object.values(COACH_PERK_BRANCH))].map(branch => {
      const learned = COACH_PERK_IDS.filter(id => COACH_PERK_BRANCH[id] === branch && !UNSUPPORTED_COACH_PERKS[id] && (tiers?.[id] ?? 0) > 0);
      return { branch, unlocked: learned.length, highestTier: Math.max(0, ...learned.map(id => tiers?.[id] ?? 0)) };
    });
    const appointment = row.history?.at(-1) as { gamesAtHire?: string[] } | undefined;
    const record = row.teamId && row.hiredDate ? save.sqlite.prepare(`SELECT SUM(CASE WHEN (home_team_id=? AND home_score>away_score) OR (away_team_id=? AND away_score>home_score) THEN 1 ELSE 0 END) AS wins,
      SUM(CASE WHEN (home_team_id=? AND home_score<away_score) OR (away_team_id=? AND away_score<home_score) THEN 1 ELSE 0 END) AS losses
      FROM game WHERE status='FINAL' AND date>=? AND (home_team_id=? OR away_team_id=?)
      AND id NOT IN (SELECT value FROM json_each(?))`).get(row.teamId, row.teamId, row.teamId, row.teamId, row.hiredDate, row.teamId, row.teamId, JSON.stringify(appointment?.gamesAtHire ?? [])) as { wins: number | null; losses: number | null } : null;
    const completed = (row.history ?? []).map(h => (h as { record?: { wins: number; losses: number } | null }).record)
      .filter((r): r is { wins: number; losses: number } => !!r && Number.isInteger(r.wins) && r.wins >= 0 && Number.isInteger(r.losses) && r.losses >= 0);
    const current = record ? { wins: record.wins ?? 0, losses: record.losses ?? 0 } : null;
    const careerRecord = { wins: completed.reduce((n,r) => n+r.wins, current?.wins ?? 0), losses: completed.reduce((n,r) => n+r.losses, current?.losses ?? 0), tenures: completed.length + Number(current !== null), coverage: 'SIMULATED_TENURES_ONLY' as const };
    return { ...data.profiles[row.id]!, id: row.id, name: `${name.firstName} ${name.lastName}`, headshotUrl: data.profiles[row.id]?.headshotUrl ?? coachHeadshot(`${name.firstName} ${name.lastName}`), teamId: row.teamId, annualSalary: row.salary, contractEnd: row.contractEnd,
      skillPreview,
      ratings: { offense: c.tacticalOffense, defense: c.tacticalDefense, adjustments: Math.round(p.adaptivity * 100), development: c.playerDevelopment, egoManagement: c.manManagement },
      offensiveSystem: c.preferredScheme as OffensiveSystem, rotationDepth: p.rotationDepth,
      record: current ?? completed.at(-1) ?? (data.profiles[row.id]?.source === 'RETIRED_PLAYER' ? { wins: 0, losses: 0 } : null),
      ...(careerRecord.tenures ? { careerRecord } : {}) };
  };
  const o = save.db.select().from(owner).where(eq(owner.teamId, teamId)).get();
  return { teamId: teamId, headCoach: head && coaches.has(head.id) && profiles.has(head.id) ? make(head) : null,
    candidates: rows.filter(r => r.teamId === null && data.profiles[r.id] && coaches.has(r.id) && profiles.has(r.id)).map(make).sort((a, b) => a.name.localeCompare(b.name)),
    staffBudget: data.budgets[teamId]!, staffPayroll: rows.filter(r => r.teamId === teamId).reduce((sum, r) => sum + r.salary, 0),
    cashAvailable: o?.cashReserves ?? 0, departureCost: head ? departureCost(head, s) : 0,
    stateVersion: createHash('sha256').update(JSON.stringify({ rows, coaches: [...coaches], profiles: [...profiles], data, cash: o?.cashReserves, team: teamId, date: meta.currentDate, season: s })).digest('hex'),
    modelNote: 'Head-coach names follow the 2026–27 NBCA directory. Ratings, philosophies, salaries and market availability are game models. The assistant market combines sourced identities and generated prospects. Unknown prior coaching records and contract terms remain unavailable. Departure cost pays remaining full contract years, or one modeled annual salary when the old term is unknown. Staff budget is separate from the player cap. Hiring preserves your saved game plan.' };
}

export function hireCoach(save: SaveHandle, input: unknown): CoachingMarketDto {
  const teamId = savedMetaColumns(save).userTeamId;
  if (!teamId) throw new CoachingMarketError(403, 'Choose a managed franchise to hire a coach.');
  return hireCoachForTeam(save, teamId, input);
}

export function hireCoachForTeam(save: SaveHandle, teamId: string, input: unknown): CoachingMarketDto {
  const b = input as { candidateId?: unknown; stateVersion?: unknown; requestId?: unknown } | null;
  if (!b || typeof b.candidateId !== 'string' || b.candidateId.length > 160 || typeof b.stateVersion !== 'string' || b.stateVersion.length > 100
    || typeof b.requestId !== 'string' || !/^[\w-]{1,100}$/.test(b.requestId)) throw new CoachingMarketError(400, 'Invalid coach hiring command.');
  const candidateId = b.candidateId, requestId = b.requestId;
  return save.sqlite.transaction(() => {
    const meta = save.db.select().from(saveMeta).get()!, data = namespace(save)!;
    const market = coachingMarket(save, teamId);
    const receipt = data.receipts[requestId];
    if (receipt) {
      if (receipt.candidateId !== candidateId || receipt.teamId !== market.teamId) throw new CoachingMarketError(409, 'This request ID was already used for another hire.');
      return market;
    }
    if (market.stateVersion !== b.stateVersion) throw new CoachingMarketError(409, 'Coach market changed. Review the current terms and try again.');
    const incoming = market.candidates.find(c => c.id === candidateId);
    if (!incoming) throw new CoachingMarketError(409, 'Coach is no longer available.');
    if (market.staffPayroll - (market.headCoach?.annualSalary ?? 0) + incoming.annualSalary > market.staffBudget) throw new CoachingMarketError(409, 'This salary exceeds the owner’s operating staff budget.');
    if (market.departureCost > market.cashAvailable) throw new CoachingMarketError(409, 'Not enough owner cash for the departing coach’s contract.');
    const s = coachContractSeason(save);
    const candidate = save.db.select().from(staff).where(eq(staff.id, candidateId)).get()!;
    // Admit the hire event before replacing staff/history or charging cash. All writes remain atomic,
    // and an event-store refusal now leaves even the source image untouched.
    save.db.insert(staffCarouselEvent).values({ id: `coach-${requestId}-in`, date: meta.currentDate, teamId: market.teamId, role: 'HEAD_COACH', type: 'HIRED', personId: candidate.personId, reason: 'Three-season modeled coaching agreement' }).run();
    if (market.headCoach) {
      const old = save.db.select().from(staff).where(eq(staff.id, market.headCoach.id)).get()!;
      save.db.update(staff).set({ teamId: null, contractEnd: null, hiredDate: null, history: [...(old.history ?? []), { teamId: market.teamId, from: old.hiredDate, to: meta.currentDate, record: market.headCoach.record, departureCost: market.departureCost }] }).where(eq(staff.id, old.id)).run();
      save.db.insert(staffCarouselEvent).values({ id: `coach-${requestId}-out`, date: meta.currentDate, teamId: market.teamId, role: 'HEAD_COACH', type: 'FIRED', personId: old.personId, reason: 'GM hired a replacement head coach' }).run();
    }
    save.db.update(owner).set({ cashReserves: market.cashAvailable - market.departureCost }).where(eq(owner.teamId, market.teamId)).run();
    const gamesAtHire = (save.sqlite.prepare("SELECT id FROM game WHERE status='FINAL' AND date=? AND (home_team_id=? OR away_team_id=?)").all(meta.currentDate, market.teamId, market.teamId) as { id: string }[]).map(g => g.id);
    save.db.update(staff).set({ teamId: market.teamId, role: 'HEAD_COACH', hiredDate: meta.currentDate, contractEnd: s + 2,
      history: [...(candidate.history ?? []), { teamId: market.teamId, hiredDate: meta.currentDate, annualSalary: incoming.annualSalary, contractEnd: s + 2, gamesAtHire }] }).where(eq(staff.id, candidateId)).run();
    const controls = { ...(meta.settings.coachingDelegation as Record<string, unknown> | undefined) };
    delete controls[market.teamId];
    save.db.update(saveMeta).set({ settings: { ...meta.settings, coachingDelegation: controls } }).run();
    persist(save, { ...data, receipts: { ...data.receipts, [requestId]: { candidateId, teamId: market.teamId } } });
    return coachingMarket(save, teamId);
  }).immediate();
}

/** Writer-only fallback after a known expiry; keep outgoing payroll and grant no inherited GM authority. */
export function appointInterimCoach(save: SaveHandle, teamId: string, date: string, requestId: string, outgoingSalary: number): string {
  if (!save.sqlite.inTransaction) throw new Error('Interim appointment requires the lifecycle writer transaction.');
  const meta = save.db.select().from(saveMeta).get()!, data = namespace(save)!;
  const t = save.db.select().from(team).where(eq(team.id, teamId)).get()!;
  const id = `coach-interim-${requestId}`, seasonYear = extensionClock(date).signingCapYear;
  const payroll = save.db.select().from(staff).where(eq(staff.teamId, teamId)).all().reduce((n,s) => n+s.salary,0);
  const salary = Math.max(0, Math.min(outgoingSalary, data.budgets[teamId]! - payroll));
  save.db.insert(person).values({ id: `${id}-person`, firstName: t.city, lastName: 'Interim Coach', nationality: [], kind: 'STAFF' }).run();
  save.db.insert(staff).values({ id, personId: `${id}-person`, role: 'HEAD_COACH', teamId, salary, hiredDate: date, contractEnd: seasonYear,
    ratings: { tactician: 60, motivator: 60, developer: 60 }, reputation: 50, history: [{ teamId, hiredDate: date, annualSalary: salary, contractEnd: seasonYear, gamesAtHire: [] }], dataQuality: { salary: 'GENERATED', contractEnd: 'GENERATED' } }).run();
  save.db.insert(coach).values({ staffId: id, tacticalOffense: 60, tacticalDefense: 60, playerDevelopment: 60, manManagement: 60, preferredScheme: 'PACE_AND_SPACE', analyticsAffinity: 50 }).run();
  save.db.insert(coachProfile).values({ staffId: id, rotationDepth: 10, staggerStars: true, foulTroublePolicy: 'STANDARD', timeoutAggressiveness: 0.5, hackAggressiveness: 0.2, preferredSystems: ['PACE_AND_SPACE'], adaptivity: 0.5 }).run();
  save.db.insert(staffCarouselEvent).values({ id: `${requestId}-interim`, date, teamId, role: 'HEAD_COACH', type: 'INTERIM', personId: `${id}-person`, reason: 'Known coach term expired; modeled one-season interim, no additional operating payroll or inherited GM delegation.' }).run();
  const controls = { ...(meta.settings.coachingDelegation as Record<string,unknown> | undefined) }; delete controls[teamId];
  save.db.update(saveMeta).set({ settings: { ...meta.settings, coachingDelegation: controls } }).run();
  data.profiles[id] = { ...identity(meta.saveSeed, id, 'GENERATED', 'HEAD_COACH'), interim: true, potential: 75 };
  persist(save, data);
  return id;
}

/** Called only inside the offseason transition, never by market readers. */
export function addRetiredCoach(save: SaveHandle, candidate: { playerId: string; archetype: 'PNR_TACTICIAN' | 'RIM_PROTECTION' | 'CULTURE_LEADER'; iq: number; leadership: number }): string {
  const data = namespace(save);
  if (!data) throw new CoachingMarketError(409, 'Initialize coaching before advancing the retirement pipeline.');
  const id = `coach-retired-${candidate.playerId}`;
  if (data.profiles[id]) return id;
  const meta = save.db.select().from(saveMeta).get()!, p = save.db.select().from(person).where(eq(person.id, candidate.playerId)).get()!;
  const rng = new Rng(deriveSeed(meta.saveSeed, 'retired-coach-ratings-v1', candidate.playerId));
  const defense = candidate.archetype === 'RIM_PROTECTION', offense = candidate.archetype === 'PNR_TACTICIAN';
  const scheme = offense ? 'HELIOCENTRIC_PNR' : defense ? 'GRIT_AND_GRIND' : 'READ_AND_REACT';
  const rating = (bonus: number) => Math.min(78, 48 + Math.round(candidate.iq * 0.2) + bonus + rng.nextInt(-4, 4));
  const ratings = { tactician: rating(offense ? 7 : 0), motivator: Math.min(80, 50 + Math.round(candidate.leadership * 0.25)), developer: rating(1) };
  save.db.insert(person).values({ id: `${id}-person`, firstName: p.firstName, lastName: p.lastName, birthDate: p.birthDate, nationality: p.nationality, kind: 'STAFF' }).run();
  save.db.insert(staff).values({ id, personId: `${id}-person`, role: 'LEAD_ASSISTANT', teamId: null, ratings, salary: rng.nextInt(2, 4) * 1_000_000, reputation: 50, history: [], dataQuality: { salary: 'GENERATED' } }).run();
  save.db.insert(coach).values({ staffId: id, tacticalOffense: ratings.tactician, tacticalDefense: rating(defense ? 7 : 0), playerDevelopment: ratings.developer, manManagement: ratings.motivator, preferredScheme: scheme, analyticsAffinity: rating(0) }).run();
  save.db.insert(coachProfile).values({ staffId: id, rotationDepth: 9, staggerStars: true, foulTroublePolicy: 'STANDARD', timeoutAggressiveness: 0.5, hackAggressiveness: 0.2, preferredSystems: [scheme], adaptivity: 0.65 }).run();
  const profile = { ...identity(meta.saveSeed, id, 'RETIRED_PLAYER', 'ASSISTANT'), playerId: candidate.playerId,
    potential: Math.max(80, Math.min(95, candidate.iq)), adaptable: true, ego: 40 };
  persist(save, { ...data, profiles: { ...data.profiles, [id]: profile } });
  return id;
}
