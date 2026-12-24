import { deriveSeed, Rng } from '@nba/core';
import {
  bigBoard, draftPick, inboxMessage, person, prospect, prospectHidden, saveMeta, scoutAssignment, scoutingObservation, type SaveHandle,
} from '@nba/schema';
import { PROSPECT_PATHWAYS, REGIONS, type AssignmentTarget, type CalendarPhase, type LetterGrade, type Position, type ProspectPathway, type Region } from '@nba/schema/enums';
import { and, asc, desc, eq, isNull, ne } from 'drizzle-orm';
import { ageOn } from '../../save/readModel.js';
import { estimateSpread } from '../generate.js';
import { currentSeasonRow } from '../order.js';
import { DraftActionError, immediate } from '../select.js';
import { activeDraftYear, draftClassState } from '../service.js';
import { comparisons, projectedTier, projectionContext, type CareerTier, type CompDto } from './projection.js';
import { allTeamIds, ensureDepartment, MAX_ACTIVE_ASSIGNMENTS, teamScouts, type ScoutRow } from './departments.js';
import {
  aggregate, EVIDENCE_GROUPS, OBSERVATION_MODELS, knowledgePct, letterGrade, makeObservation, mediaPrior, prospectRegion, publicRange, skillComposite,
  teamScore, trueGroupValues, type EvidenceGroup, type EvidenceObservationType, type GroupEstimates, type ObservationDraft,
} from './evidence.js';
import { savedMetaColumnsIfAny } from '../../save/settingsMemo.js';

/**
 * Scouting service (plan 06 F2). Mutations run in one BEGIN IMMEDIATE transaction (BUSY → 503) and persist
 * `scout_assignment` / `scouting_observation` rows. Reads are pure functions of persisted rows, so estimates
 * are identical after a reload. Hidden prospect rows are read ONLY to generate observations and never leave
 * this module; views expose estimates and ranges, never readings, truths or scout biases.
 */

export type ScoutingTarget = Extract<AssignmentTarget, 'PROSPECT' | 'REGION' | 'EVENT'>;
const COMBINE_PHASES: readonly CalendarPhase[] = ['PLAY_IN', 'PLAYOFFS', 'POST_FINALS_PRE_DRAFT', 'DRAFT'];
const SCOUTING_PHASES: readonly CalendarPhase[] = ['TRAINING_CAMP_PRESEASON', 'REGULAR_SEASON_PRE_DEADLINE', 'REGULAR_SEASON_POST_DEADLINE', ...COMBINE_PHASES];
const REGION_BATCH = 6;
const AI_PROSPECT_POOL = 30;
export const combineEventId = (year: number) => `COMBINE-${year}`;
/** Existing EVENT target namespace, distinct from the one-off combine event. */
export const pathwayTargets = (year: number) => PROSPECT_PATHWAYS.map((pathway) => ({
  id: `PATHWAY-${year}-${pathway}`, pathway, label: `${pathway.replaceAll('_', ' ')} pathway`,
}));

// ── Public prospect context ──

export interface ProspectContext {
  id: string; name: string; age: number; position: Position; pathway: ProspectPathway; region: Region;
  mediaOverall: number; mediaRank: number; spread: number;
}

/** Public facts of every prospect in a class, plus the media board entry; undrafted only by default. */
export function classProspects(save: SaveHandle, year: number, includeDrafted = false): ProspectContext[] {
  const date = savedMetaColumnsIfAny(save)?.currentDate ?? `${year}-06-01`;
  const board = save.db.select().from(bigBoard).where(and(eq(bigBoard.draftYear, year), isNull(bigBoard.teamId)))
    .orderBy(desc(bigBoard.date), desc(bigBoard.id)).get();
  const media = new Map((board?.entries ?? []).map((e) => [e.prospectId, e]));
  const drafted = new Set(save.db.select({ id: draftPick.resolvedPlayerId }).from(draftPick).where(eq(draftPick.draftYear, year)).all()
    .map((r) => r.id).filter((id): id is string => id !== null));
  return save.db.select({ pr: prospect, pe: person }).from(prospect).innerJoin(person, eq(person.id, prospect.personId))
    .where(and(eq(prospect.draftYearEligible, year), eq(prospect.withdrawn, false))).all()
    .filter(({ pr }) => includeDrafted || !drafted.has(pr.personId))
    .flatMap(({ pr, pe }) => {
      const m = media.get(pr.personId);
      if (!m) return [];
      const age = ageOn(pe.birthDate, date) ?? 20;
      return [{ id: pr.personId, name: `${pe.firstName} ${pe.lastName}`, age, position: pr.position, pathway: pr.pathway,
        region: prospectRegion(pr.personId, pr.pathway, pe.nationality), mediaOverall: m.score, mediaRank: m.rank, spread: estimateSpread(pr.pathway, age) }];
    })
    .sort((a, b) => a.mediaRank - b.mediaRank);
}

// ── Team information sets (read only) ──

function teamObservations(save: SaveHandle, teamId: string): Map<string, ObservationDraft[]> {
  const out = new Map<string, ObservationDraft[]>();
  for (const o of save.db.select().from(scoutingObservation).where(eq(scoutingObservation.teamId, teamId)).orderBy(asc(scoutingObservation.id)).all()) {
    // The shared table also contains interviews, medical reports and other evidence with no F2 model yet.
    if (!Object.hasOwn(OBSERVATION_MODELS, o.type)) continue;
    const list = out.get(o.subjectId) ?? [];
    list.push({ type: o.type as EvidenceObservationType, evidenceWeight: o.evidenceWeight, readings: o.readings as Partial<Record<EvidenceGroup, number>> });
    out.set(o.subjectId, list);
  }
  return out;
}

export interface TeamEstimate { prospect: ProspectContext; prior: GroupEstimates; estimate: GroupEstimates; observations: number; score: number }

/** A team's own information set: media prior + only that team's observations. Media board is the fallback. */
export function teamEstimates(save: SaveHandle, teamId: string, year: number, prospects = classProspects(save, year)): TeamEstimate[] {
  const obs = teamObservations(save, teamId);
  return prospects.map((p) => {
    const prior = mediaPrior(p.mediaOverall, p.spread, p);
    const mine = obs.get(p.id) ?? [];
    const estimate = aggregate(prior, mine);
    return { prospect: p, prior, estimate, observations: mine.length, score: teamScore(estimate) };
  });
}

/**
 * Team board order. A team with evidence ranks every prospect by the same team score (its estimate, which is
 * the public prior where it has no reports). A team with no evidence at all uses the media board unchanged.
 */
export function teamBoard(save: SaveHandle, teamId: string, year: number, prospects?: ProspectContext[]): TeamEstimate[] {
  const all = teamEstimates(save, teamId, year, prospects);
  if (!all.some((t) => t.observations > 0)) return all.sort((a, b) => a.prospect.mediaRank - b.prospect.mediaRank);
  return all.sort((a, b) => b.score - a.score || a.prospect.mediaRank - b.prospect.mediaRank);
}

// ── Gate and context ──

interface Ctx { year: number; date: string; phase: CalendarPhase; saveSeed: number; userTeamId: string | null }

export function scoutingGateReason(save: SaveHandle): string | null {
  const s = currentSeasonRow(save);
  if (!s) return 'There is no active season.';
  if (!SCOUTING_PHASES.includes(s.phase)) return `Scouting is closed in the ${s.phase.replaceAll('_', ' ').toLowerCase()} phase.`;
  const state = draftClassState(save, s.season + 1);
  if (!state.header) return `The ${s.season + 1} draft class has not been published yet.`;
  if (!state.intact) return `The ${s.season + 1} draft class is incomplete; scouting is paused.`;
  return null;
}

function context(save: SaveHandle): Ctx {
  const reason = scoutingGateReason(save);
  if (reason) throw new DraftActionError(409, 'SCOUTING_NOT_OPEN', reason);
  const meta = save.db.select().from(saveMeta).get()!;
  if (!meta.userTeamId) throw new DraftActionError(403, 'NOT_USER_SCOUT', 'No user team is set.');
  return { year: activeDraftYear(save), date: meta.currentDate, phase: currentSeasonRow(save)!.phase, saveSeed: meta.saveSeed, userTeamId: meta.userTeamId };
}

const combineOpen = (phase: CalendarPhase) => COMBINE_PHASES.includes(phase);
/** College season games until the regular season ends, then private workouts. */
const prospectObservationType = (phase: CalendarPhase): EvidenceObservationType => (combineOpen(phase) ? 'WORKOUT' : 'LIVE_GAME');

function teamAssignments(save: SaveHandle, teamId: string) {
  return save.db.select().from(scoutAssignment).where(eq(scoutAssignment.teamId, teamId)).orderBy(asc(scoutAssignment.id)).all();
}

function insertAssignment(save: SaveHandle, ctx: Ctx, teamId: string, scoutId: string, targetType: ScoutingTarget, targetId: string) {
  const n = teamAssignments(save, teamId).length + 1;
  const id = `asg-${teamId}-${String(n).padStart(4, '0')}`;
  save.db.insert(scoutAssignment).values({ id, scoutId, teamId, targetType, targetId, startDate: ctx.date, endDate: null, priority: 1, status: 'ACTIVE' }).run();
  return id;
}

// ── User commands ──

export interface AssignInput { scoutId: string; targetType: ScoutingTarget; targetId: string }

export function assignScout(save: SaveHandle, input: AssignInput): { assignmentId: string } {
  return immediate(save, () => {
    const ctx = context(save);
    if (!ctx.userTeamId) throw new DraftActionError(403, 'NOT_USER_SCOUT', 'No user team is set.');
    ensureDepartment(save, ctx.userTeamId);
    const sc = teamScouts(save, ctx.userTeamId).find((s) => s.id === input.scoutId);
    if (!sc) throw new DraftActionError(404, 'UNKNOWN_SCOUT', 'That scout is not on your staff.');
    const mine = teamAssignments(save, ctx.userTeamId);
    const active = mine.filter((a) => a.status === 'ACTIVE' && a.scoutId === sc.id);
    if (active.length >= MAX_ACTIVE_ASSIGNMENTS) throw new DraftActionError(409, 'SCOUT_BUSY', `${sc.name} already has ${MAX_ACTIVE_ASSIGNMENTS} active assignments.`);
    if (active.some((a) => a.targetType === input.targetType && a.targetId === input.targetId)) {
      throw new DraftActionError(409, 'SCOUT_BUSY', `${sc.name} is already on that assignment.`);
    }
    if (input.targetType === 'PROSPECT') {
      if (!classProspects(save, ctx.year).some((p) => p.id === input.targetId)) throw new DraftActionError(404, 'UNKNOWN_TARGET', 'That prospect is not available in this draft class.');
    } else if (input.targetType === 'REGION') {
      if (!(REGIONS as readonly string[]).includes(input.targetId)) throw new DraftActionError(404, 'UNKNOWN_TARGET', 'Unknown scouting region.');
    } else {
      const pathway = pathwayTargets(ctx.year).find((p) => p.id === input.targetId);
      if (pathway) return { assignmentId: insertAssignment(save, ctx, ctx.userTeamId, sc.id, 'EVENT', pathway.id) };
      if (input.targetId !== combineEventId(ctx.year)) throw new DraftActionError(404, 'UNKNOWN_TARGET', 'Unknown scouting event.');
      if (!combineOpen(ctx.phase)) throw new DraftActionError(409, 'UNKNOWN_TARGET', 'The draft combine opens after the regular season.');
      if (mine.some((a) => a.targetType === 'EVENT' && a.targetId === input.targetId && a.status !== 'CANCELLED')) {
        throw new DraftActionError(409, 'SCOUT_BUSY', 'Your staff already covers the combine this year.');
      }
    }
    return { assignmentId: insertAssignment(save, ctx, ctx.userTeamId, sc.id, input.targetType, input.targetId) };
  });
}

export function cancelAssignment(save: SaveHandle, input: { assignmentId: string }): { assignmentId: string } {
  return immediate(save, () => {
    const ctx = context(save);
    const a = save.db.select().from(scoutAssignment).where(eq(scoutAssignment.id, input.assignmentId)).get();
    if (!a) throw new DraftActionError(404, 'UNKNOWN_TARGET', 'Unknown assignment.');
    if (a.teamId !== ctx.userTeamId) throw new DraftActionError(403, 'NOT_USER_SCOUT', 'That assignment belongs to another team.');
    if (a.status !== 'ACTIVE') throw new DraftActionError(409, 'ASSIGNMENT_NOT_ACTIVE', 'That assignment is no longer active.');
    save.db.update(scoutAssignment).set({ status: 'CANCELLED', endDate: ctx.date }).where(eq(scoutAssignment.id, a.id)).run();
    return { assignmentId: a.id };
  });
}

// ── Scouting pass (all teams) ──

/** Deterministic AI plan for a team with no active assignments: home region, top prospects, the combine. */
function planAi(save: SaveHandle, ctx: Ctx, teamId: string, scouts: ScoutRow[], prospects: ProspectContext[]): number {
  if (teamAssignments(save, teamId).some((a) => a.status === 'ACTIVE')) return 0;
  const rng = new Rng(deriveSeed(ctx.saveSeed, 'scouting-plan', teamId, ctx.date));
  const pool = prospects.slice(0, AI_PROSPECT_POOL);
  const attended = teamAssignments(save, teamId).some((a) => a.targetType === 'EVENT' && a.targetId === combineEventId(ctx.year));
  let created = 0;
  scouts.forEach((sc, i) => {
    if (i === 0) {
      const home = [...REGIONS].sort((a, b) => (sc.regionFamiliarity[b] ?? 0) - (sc.regionFamiliarity[a] ?? 0))[0]!;
      insertAssignment(save, ctx, teamId, sc.id, 'REGION', home);
    } else if (i === 2 && combineOpen(ctx.phase) && !attended) {
      insertAssignment(save, ctx, teamId, sc.id, 'EVENT', combineEventId(ctx.year));
    } else if (pool.length) {
      insertAssignment(save, ctx, teamId, sc.id, 'PROSPECT', pool[rng.nextInt(0, pool.length - 1)]!.id);
    } else return;
    created++;
  });
  return created;
}

export interface ScoutingPassResult { date: string; departmentsCreated: number; assignmentsCreated: number; observations: number; userObservations: number }

/**
 * One scouting day for every team: create missing departments, plan AI assignments, then record one round of
 * observations per active assignment. Idempotent per date (observation ids include the date).
 */
export function runScoutingPass(save: SaveHandle): ScoutingPassResult {
  return immediate(save, () => {
    const ctx = context(save);
    const prospects = classProspects(save, ctx.year);
    const byId = new Map(prospects.map((p) => [p.id, p]));
    const hidden = new Map(save.db.select().from(prospectHidden).innerJoin(prospect, eq(prospect.personId, prospectHidden.prospectId))
      .where(eq(prospect.draftYearEligible, ctx.year)).all()
      .map(({ prospect_hidden: h }) => [h.prospectId, trueGroupValues(h.trueRatings, h.potentialPeak)]));
    let departmentsCreated = 0; let assignmentsCreated = 0; let observations = 0; let userObservations = 0;
    for (const teamId of allTeamIds(save)) {
      if (ensureDepartment(save, teamId)) departmentsCreated++;
      if (teamId !== ctx.userTeamId) assignmentsCreated += planAi(save, ctx, teamId, teamScouts(save, teamId), prospects);
    }
    const scoutsById = new Map(allTeamIds(save).flatMap((t) => teamScouts(save, t)).map((s) => [s.id, s]));
    const active = save.db.select().from(scoutAssignment).where(eq(scoutAssignment.status, 'ACTIVE')).orderBy(asc(scoutAssignment.id)).all();
    for (const a of active) {
      const sc = scoutsById.get(a.scoutId);
      if (!sc) continue;
      // One round of work per assignment per day: a rerun on the same date records nothing new.
      const done = save.sqlite.prepare('SELECT 1 FROM scouting_observation WHERE id LIKE ? LIMIT 1').get(`obs-${a.id}-${ctx.date}-%`);
      if (done) continue;
      const seen = new Map<string, number>();
      // P10-3: private medical exams are not scouting coverage.
      for (const o of save.db.select({ s: scoutingObservation.subjectId }).from(scoutingObservation).where(and(eq(scoutingObservation.teamId, a.teamId), ne(scoutingObservation.type, 'MEDICAL'))).all()) {
        seen.set(o.s, (seen.get(o.s) ?? 0) + 1);
      }
      let work: { subject: ProspectContext; type: EvidenceObservationType }[] = [];
      let complete = false;
      if (a.targetType === 'PROSPECT') {
        const p = byId.get(a.targetId);
        if (p) work = [{ subject: p, type: prospectObservationType(ctx.phase) }];
        else complete = true; // drafted or withdrawn: nothing left to watch
      } else if (a.targetType === 'REGION' || (a.targetType === 'EVENT' && pathwayTargets(ctx.year).some((p) => p.id === a.targetId))) {
        const pathway = pathwayTargets(ctx.year).find((p) => p.id === a.targetId)?.pathway;
        work = prospects.filter((p) => pathway ? p.pathway === pathway : p.region === a.targetId)
          .sort((x, y) => (seen.get(x.id) ?? 0) - (seen.get(y.id) ?? 0) || x.mediaRank - y.mediaRank)
          .slice(0, REGION_BATCH).map((p) => ({ subject: p, type: 'FILM' as const }));
      } else if (a.targetType === 'EVENT' && a.targetId === combineEventId(ctx.year)) {
        work = prospects.flatMap((p) => [{ subject: p, type: 'COMBINE_MEASURE' as const }, { subject: p, type: 'COMBINE_DRILLS' as const }]);
        complete = true;
      } else if (a.targetType === 'EVENT' && /^PATHWAY-\d{4}-/.test(a.targetId)) {
        complete = true; // a pathway assignment is scoped to its published draft class
      }
      for (const { subject, type } of work) {
        const truth = hidden.get(subject.id);
        if (!truth) continue;
        const id = `obs-${a.id}-${ctx.date}-${subject.id}-${type}`;
        if (save.db.select({ id: scoutingObservation.id }).from(scoutingObservation).where(eq(scoutingObservation.id, id)).get()) continue;
        const observer = { judgingCurrent: sc.judgingCurrent, judgingPotential: sc.judgingPotential,
          familiarity: sc.regionFamiliarity[subject.region] ?? 30, biases: sc.biases };
        const draft = makeObservation(truth, observer, subject, type, deriveSeed(ctx.saveSeed, 'scouting-obs', id));
        save.db.insert(scoutingObservation).values({ id, teamId: a.teamId, scoutId: sc.id, subjectId: subject.id, type, date: ctx.date,
          evidenceWeight: draft.evidenceWeight, readings: draft.readings }).run();
        observations++;
        if (a.teamId === ctx.userTeamId) userObservations++;
      }
      if (complete) save.db.update(scoutAssignment).set({ status: 'COMPLETED', endDate: ctx.date }).where(eq(scoutAssignment.id, a.id)).run();
    }
    if (userObservations > 0) {
      const n = save.db.select({ id: inboxMessage.id }).from(inboxMessage).all().filter((m) => m.id.startsWith(`scouting-${ctx.date}-`)).length;
      save.db.insert(inboxMessage).values({ id: `scouting-${ctx.date}-${n + 1}`, date: ctx.date, category: 'SCOUTING', from: 'Scouting office',
        subject: `Scouting reports updated (${userObservations} new observation${userObservations === 1 ? '' : 's'})`,
        body: 'Your board estimates now include the latest reports. Ranges narrow as evidence accumulates; scouts can still be biased.',
        actions: [], read: false, resolved: false }).run();
    }
    return { date: ctx.date, departmentsCreated, assignmentsCreated, observations, userObservations };
  });
}

// ── Public view (user team only) ──

export interface RangeDto { estimate: number; low: number; high: number }
export interface ScoutDto { id: string; name: string; judgingCurrent: number; judgingPotential: number; strongRegions: Region[]; activeAssignments: number }
export interface AssignmentDto { id: string; scoutId: string; scoutName: string; targetType: string; targetId: string; targetLabel: string; status: string; startDate: string; endDate: string | null }
export interface ScoutingBoardEntryDto {
  prospectId: string; name: string; age: number; position: Position; pathway: ProspectPathway; region: Region;
  teamRank: number; mediaRank: number; composite: RangeDto; potential: RangeDto;
  groups: Record<EvidenceGroup, { grade: LetterGrade; low: number; high: number }>;
  knowledgePct: number; observations: number;
  /** P10-5: your projection (scouting view only): career tier and current-League style comps. */
  projection?: { tier: CareerTier; comps: CompDto[] };
}
export interface ScoutingDto {
  year: number; status: 'NOT_OPEN' | 'NO_DEPARTMENT' | 'READY'; reason: string | null; userTeamId: string | null;
  combineEventId: string; combineOpen: boolean; regions: readonly Region[];
  pathways: { id: string; pathway: ProspectPathway; label: string }[]; regionNotice: string;
  scouts: ScoutDto[]; assignments: AssignmentDto[]; board: ScoutingBoardEntryDto[];
}

const range = (e: { mean: number; sd: number }): RangeDto => ({ estimate: Math.round(e.mean), ...publicRange(e) });

/** Explicit allowlist mapping: estimates and ranges only. */
export function boardEntryDto(t: TeamEstimate, teamRank: number): ScoutingBoardEntryDto {
  const p = t.prospect;
  const groups = Object.fromEntries(EVIDENCE_GROUPS.map((g) => [g, { grade: letterGrade(t.estimate[g].mean), ...publicRange(t.estimate[g]) }])) as ScoutingBoardEntryDto['groups'];
  return { prospectId: p.id, name: p.name, age: p.age, position: p.position, pathway: p.pathway, region: p.region, teamRank, mediaRank: p.mediaRank,
    composite: range(skillComposite(t.estimate)), potential: range(t.estimate.POTENTIAL), groups,
    knowledgePct: knowledgePct(t.prior, t.estimate), observations: t.observations };
}

/** Read only. Never creates a department, an assignment or an observation. */
export function scoutingView(save: SaveHandle): ScoutingDto {
  const year = activeDraftYear(save);
  const meta = save.db.select().from(saveMeta).get()!;
  const userTeamId = meta.userTeamId;
  const reason = scoutingGateReason(save);
  const phase = currentSeasonRow(save)!.phase;
  const base = { year, userTeamId, combineEventId: combineEventId(year), combineOpen: combineOpen(phase), regions: REGIONS,
    pathways: pathwayTargets(year), regionNotice: 'Generated NCAA regions are synthetic coverage buckets, not school locations. Other regions use public pathway and nationality facts.' };
  if (reason || !userTeamId) return { ...base, status: 'NOT_OPEN', reason: reason ?? 'No user team is set.', scouts: [], assignments: [], board: [] };
  const scouts = teamScouts(save, userTeamId);
  const assignments = teamAssignments(save, userTeamId);
  const prospects = classProspects(save, year);
  const names = new Map(classProspects(save, year, true).map((p) => [p.id, p.name]));
  const proj = projectionContext(save, meta.currentDate);
  const board = teamBoard(save, userTeamId, year, prospects).map((t, i) => ({ ...boardEntryDto(t, i + 1), projection: {
    // Seeded by evidence count: the label only moves when your information changes.
    tier: projectedTier(t.estimate.POTENTIAL, proj.cuts, deriveSeed(meta.saveSeed, 'career-tier', userTeamId, t.prospect.id, t.observations)),
    comps: comparisons(t.prospect.position, t.estimate, proj.pool) } }));
  return {
    ...base, status: scouts.length ? 'READY' : 'NO_DEPARTMENT', reason: scouts.length ? null : 'Your scouting department starts work with the first scouting day.',
    scouts: scouts.map((s) => ({ id: s.id, name: s.name, judgingCurrent: s.judgingCurrent, judgingPotential: s.judgingPotential,
      strongRegions: REGIONS.filter((r) => (s.regionFamiliarity[r] ?? 0) >= 65),
      activeAssignments: assignments.filter((a) => a.scoutId === s.id && a.status === 'ACTIVE').length })),
    assignments: assignments.map((a) => ({ id: a.id, scoutId: a.scoutId, scoutName: scouts.find((s) => s.id === a.scoutId)?.name ?? a.scoutId,
      targetType: a.targetType, targetId: a.targetId,
      targetLabel: a.targetType === 'PROSPECT' ? names.get(a.targetId) ?? a.targetId : a.targetType === 'EVENT'
        ? pathwayTargets(year).find((p) => p.id === a.targetId)?.label ?? (a.targetId === combineEventId(year) ? `${year} draft combine` : a.targetId)
        : a.targetId.replaceAll('_', ' ').toLowerCase(),
      status: a.status, startDate: a.startDate, endDate: a.endDate })),
    board,
  };
}
