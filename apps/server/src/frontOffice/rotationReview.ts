import { draftPick, game, inboxMessage, injury, person, player, rosterSlot, scoutAssignment, season, team, type SaveHandle } from '@nba/schema';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, or } from 'drizzle-orm';
import { loadDelegation } from '../coaching/delegation.js';
import { coachingGuardrailConflicts } from '../coaching/decisions.js';
import { applyRotation, GamePlanError, loadRotation } from '../save/gamePlan.js';
import { buildTeamSnapshot, unavailableStatus } from '../save/exhibition.js';
import { savedMetaColumns, savedSettings, updateSettingsNamespace } from '../save/settingsMemo.js';
import { upcomingDeadlineReminders, type DeadlineReminder } from '../season/deadlineReminders.js';
import { extensionEligibilityRows } from '../contracts/extensionReadService.js';
import { draftRumorReports } from '../media/feed.js';

/**
 * Front Office slice 1: injury → rotation review for the next game (docs/front-office-sidebar-implementation-plan.md).
 * Advisory only; it never blocks Continue. A task exists only when a managed team has an upcoming game and a player
 * the USER planned to use (a saved manual rotation, or Semi-collaborative starter locks / minute floors) is unavailable
 * with an open injury whose event the user has not reviewed. Staff-set and Full-coach rotations already adapt
 * automatically, so those injuries stay informational (Activity only).
 *
 * Reviewed events are a minimal receipt: settings.frontOffice.rotationReviews[teamId] = injury ids. A new injury
 * (new id) reopens the review; receipts for injuries no longer open are pruned on write.
 */

export const ROTATION_TASK_KIND = 'ROTATION_REVIEW' as const;
type Role = 'STARTER' | 'ROTATION' | 'LOCKED_STARTER' | 'MINUTES_FLOOR';

export interface RotationAffectedPlayer {
  playerId: string; name: string; role: Role; status: string; expectedReturn: string | null;
  /** The injury record (the event this review covers) and its medical message, when one was sent. */
  eventId: string; messageId: string | null;
}
export interface RotationReviewTask {
  id: string; kind: typeof ROTATION_TASK_KIND; teamId: string;
  game: { id: string; date: string; opponentId: string; opponentName: string; home: boolean };
  mode: 'MANUAL' | 'SEMI_COLLABORATIVE';
  affected: RotationAffectedPlayer[];
  /** Exact reviewed-event set the confirmation must restate (stale confirmations are refused). */
  eventKey: string;
  confirm: { allowed: true } | { allowed: false; reason: string };
  href: string;
}
/** Where a medical report in Activity links. Only reports whose saved injury and message match (ruling 8). */
export interface MedicalLink { label: string; href: string; taskId: string | null }
/** Draft Prep rows from saved pick ownership and the managed team's active scouting assignments. */
export interface FrontOfficeDraftDto {
  draftYear: number;
  own: { first: number; second: number };
  /** Own picks held by other teams in the next two drafts (obligations). */
  owed: { pickId: string; year: number; round: number; holderId: string }[];
  /** Picks frozen by the second-apron penalty. */
  frozen: number;
  activeScoutingAssignments?: number;
}
export interface FrontOfficeTasksDto {
  teamId: string | null;
  tasks: RotationReviewTask[];
  medicalLinks: Record<string, MedicalLink>;
  draft: FrontOfficeDraftDto | null;
  deadlines: DeadlineReminder[];
  extensions: { contractId: string; name: string }[];
  draftRumors: { id: string; author: string; date: string; text: string; href: string }[];
}

type Receipts = Record<string, string[]>;
const receipts = (save: SaveHandle): Receipts => ((savedSettings(save).frontOffice as { rotationReviews?: Receipts } | undefined)?.rotationReviews) ?? {};

function nextGame(save: SaveHandle, teamId: string, date: string) {
  return save.db.select().from(game)
    .where(and(eq(game.status, 'SCHEDULED'), gte(game.date, date), or(eq(game.homeTeamId, teamId), eq(game.awayTeamId, teamId))))
    .orderBy(asc(game.date), asc(game.id)).get();
}

/** Players the user planned to use, with the role that makes an absence actionable. */
function plannedPlayers(save: SaveHandle, teamId: string): { mode: RotationReviewTask['mode']; planned: Map<string, Role> } | null {
  const control = loadDelegation(save, teamId);
  if (control.mode === 'FULL_COACH') return null;
  const planned = new Map<string, Role>();
  if (control.mode === 'SEMI_COLLABORATIVE') {
    for (const id of control.startingFive) planned.set(id, 'LOCKED_STARTER');
    for (const [id, n] of Object.entries(control.minimumMinutes)) if (n > 0 && !planned.has(id)) planned.set(id, 'MINUTES_FLOOR');
    return { mode: 'SEMI_COLLABORATIVE', planned };
  }
  const plan = loadRotation(save, teamId);
  if (!plan) return null;
  for (const e of plan) if (e.role === 'STARTER' || e.targetMinutes > 0) planned.set(e.playerId, e.role === 'STARTER' ? 'STARTER' : 'ROTATION');
  return { mode: 'MANUAL', planned };
}

function evaluate(save: SaveHandle, teamId: string, date: string) {
  const g = nextGame(save, teamId, date);
  const plan = g ? plannedPlayers(save, teamId) : null;
  if (!g || !plan || !plan.planned.size) return null;
  const ids = [...plan.planned.keys()];
  const onRoster = new Set(save.db.select({ id: rosterSlot.playerId }).from(rosterSlot).where(and(eq(rosterSlot.teamId, teamId), inArray(rosterSlot.playerId, ids))).all().map((r) => r.id));
  const statuses = new Map(save.db.select({ id: player.personId, status: player.injuryStatus }).from(player).where(inArray(player.personId, ids)).all().map((r) => [r.id, r.status]));
  const open = save.db.select().from(injury).where(and(inArray(injury.playerId, ids), isNull(injury.actualReturn))).orderBy(asc(injury.dateOccurred), asc(injury.id)).all();
  const names = new Map(save.db.select().from(person).where(inArray(person.id, ids)).all().map((p) => [p.id, `${p.firstName} ${p.lastName}`.trim()]));
  const affected: RotationAffectedPlayer[] = [];
  for (const id of ids) {
    const status = statuses.get(id) ?? '';
    const inj = open.filter((i) => i.playerId === id).at(-1);
    if (!onRoster.has(id) || !inj || !unavailableStatus(status)) continue;
    affected.push({ playerId: id, name: names.get(id) ?? id, role: plan.planned.get(id)!, status, expectedReturn: inj.expectedReturn ?? null,
      eventId: inj.id, messageId: inj.gameId ? `injury-${inj.gameId}-${id}` : null });
  }
  return { game: g, mode: plan.mode, affected, openIds: new Set(open.map((i) => i.id)) };
}

function confirmability(save: SaveHandle, teamId: string, mode: RotationReviewTask['mode']): RotationReviewTask['confirm'] {
  const snapshot = buildTeamSnapshot(save, teamId);
  if (mode === 'SEMI_COLLABORATIVE') {
    const conflicts = coachingGuardrailConflicts(loadDelegation(save, teamId), snapshot);
    return conflicts.length ? { allowed: false, reason: `Update your starter locks or minute floors on the Coach’s Board first: ${conflicts[0]}` } : { allowed: true };
  }
  const plan = loadRotation(save, teamId);
  return plan && applyRotation(plan, snapshot.players, snapshot.rotation)
    ? { allowed: true } : { allowed: false, reason: 'Too few planned players are available to field this rotation. Edit the rotation instead.' };
}

/** GET: the user's open front-office tasks. Reads only. */
export function frontOfficeTasks(save: SaveHandle): FrontOfficeTasksDto {
  const { userTeamId, currentDate } = savedMetaColumns(save);
  if (!userTeamId) return { teamId: null, tasks: [], medicalLinks: {}, draft: null, deadlines: [], extensions: [], draftRumors: [] };
  const tasks = rotationTasks(save, userTeamId, currentDate);
  const reports = draftRumorReports(save, currentDate);
  const teamIds = [...new Set(reports.flatMap(report => report.teamId ? [report.teamId] : []))];
  const teams = new Set(teamIds.length ? save.db.select({ id: team.id }).from(team).where(inArray(team.id, teamIds)).all().map(row => row.id) : []);
  const draftRumors = reports.map(({ id, author, date, text, teamId }) => ({ id, author, date, text,
    href: teamId && teams.has(teamId) ? `/teams/${encodeURIComponent(teamId)}/picks` : '/draft/room?view=order' }));
  return { teamId: userTeamId, tasks, medicalLinks: medicalLinks(save, userTeamId, tasks), draft: draftRows(save, userTeamId),
    deadlines: upcomingDeadlineReminders(save, currentDate), extensions: extensionEligibilityRows(save, userTeamId, currentDate), draftRumors };
}

function draftRows(save: SaveHandle, teamId: string): FrontOfficeDraftDto | null {
  const current = save.db.select({ s: season.season }).from(season).orderBy(desc(season.season)).get()?.s;
  if (current === undefined) return null;
  const draftYear = current + 1;
  const live = and(eq(draftPick.extinguished, false), isNull(draftPick.conveyed));
  const mine = save.db.select().from(draftPick).where(and(live, eq(draftPick.currentOwnerId, teamId), eq(draftPick.draftYear, draftYear))).all();
  const owed = save.db.select().from(draftPick)
    .where(and(live, eq(draftPick.originalOwnerId, teamId), ne(draftPick.currentOwnerId, teamId), gte(draftPick.draftYear, draftYear), lte(draftPick.draftYear, draftYear + 1)))
    .orderBy(asc(draftPick.draftYear), asc(draftPick.round), asc(draftPick.id)).all();
  const frozen = save.db.select({ id: draftPick.id }).from(draftPick).where(and(live, eq(draftPick.currentOwnerId, teamId), isNotNull(draftPick.frozenTriggerSeason))).all().length;
  const today = savedMetaColumns(save).currentDate;
  const activeScoutingAssignments = save.db.select({ id: scoutAssignment.id }).from(scoutAssignment)
    .where(and(eq(scoutAssignment.teamId, teamId), eq(scoutAssignment.status, 'ACTIVE'), lte(scoutAssignment.startDate, today),
      or(isNull(scoutAssignment.endDate), gte(scoutAssignment.endDate, today)))).all().length;
  return { draftYear, own: { first: mine.filter((p) => p.round === 1).length, second: mine.filter((p) => p.round === 2).length },
    owed: owed.map((p) => ({ pickId: p.id, year: p.draftYear, round: p.round, holderId: p.currentOwnerId })), frozen, activeScoutingAssignments };
}

/**
 * Ruling 6/8: a medical report links to its live task; with a staff-set or Full-coach rotation it links to the
 * coach's plan. Only open injuries whose saved record and inbox message match get a link; everything else
 * (unmatched reports, healed injuries, clearances) stays informational.
 */
function medicalLinks(save: SaveHandle, teamId: string, tasks: readonly RotationReviewTask[]): Record<string, MedicalLink> {
  const roster = save.db.select({ id: rosterSlot.playerId }).from(rosterSlot).where(eq(rosterSlot.teamId, teamId)).all().map((r) => r.id);
  if (!roster.length) return {};
  const open = save.db.select().from(injury).where(and(inArray(injury.playerId, roster), isNull(injury.actualReturn))).all().filter((i) => i.gameId);
  const ids = open.map((i) => `injury-${i.gameId}-${i.playerId}`);
  if (!ids.length) return {};
  const present = new Set(save.db.select({ id: inboxMessage.id }).from(inboxMessage).where(and(inArray(inboxMessage.id, ids), eq(inboxMessage.category, 'INJURY'))).all().map((m) => m.id));
  const control = loadDelegation(save, teamId).mode;
  const delegated = control === 'FULL_COACH' || control === 'NO_COACH_CONTROL' && !loadRotation(save, teamId);
  const out: Record<string, MedicalLink> = {};
  for (const id of ids) {
    if (!present.has(id)) continue;
    const task = tasks.find((t) => t.affected.some((a) => a.messageId === id));
    if (task) out[id] = { label: 'Review rotation', href: task.href, taskId: task.id };
    else if (delegated) out[id] = { label: 'Coach’s plan', href: `/teams/${teamId}/tactics`, taskId: null };
  }
  return out;
}

function rotationTasks(save: SaveHandle, userTeamId: string, currentDate: string): RotationReviewTask[] {
  const e = evaluate(save, userTeamId, currentDate);
  const reviewed = new Set(receipts(save)[userTeamId] ?? []);
  const pending = e?.affected.filter((a) => !reviewed.has(a.eventId)) ?? [];
  if (!e || !pending.length) return [];
  const home = e.game.homeTeamId === userTeamId;
  const opponentId = home ? e.game.awayTeamId : e.game.homeTeamId;
  const opp = save.db.select().from(team).where(eq(team.id, opponentId)).get();
  return [{
    id: `rotation-review:${userTeamId}:${e.game.id}`, kind: ROTATION_TASK_KIND, teamId: userTeamId,
    game: { id: e.game.id, date: e.game.date, opponentId, opponentName: opp ? `${opp.city} ${opp.name}` : opponentId, home },
    mode: e.mode, affected: pending, eventKey: pending.map((a) => a.eventId).sort().join(','),
    confirm: confirmability(save, userTeamId, e.mode), href: `/teams/${userTeamId}/tactics#rotation`,
  }];
}

/** Records every currently affected event as reviewed (after a valid rotation or Coach’s Board save). Write transaction. */
export function markRotationReviewed(save: SaveHandle, teamId: string): void {
  const e = evaluate(save, teamId, savedMetaColumns(save).currentDate);
  if (!e) return;
  writeReceipt(save, teamId, e.affected.map((a) => a.eventId), e.openIds);
}

function writeReceipt(save: SaveHandle, teamId: string, add: string[], openIds: ReadonlySet<string>) {
  const prior = receipts(save)[teamId] ?? [];
  const next = [...new Set([...prior.filter((id) => openIds.has(id)), ...add])].sort();
  if (JSON.stringify(next) === JSON.stringify(prior)) return;
  updateSettingsNamespace(save, 'frontOffice', (v) => {
    const fo = (v ?? {}) as { rotationReviews?: Receipts };
    return { ...fo, rotationReviews: { ...(fo.rotationReviews ?? {}), [teamId]: next } };
  });
}

/**
 * "Confirm current rotation": the user keeps the plan as is. Refused (409) when the next game or reviewed event set
 * changed since the task was shown (another tab, a calendar advance, a newer injury), or when the plan cannot field
 * a lineup. Idempotent: confirming an already reviewed set changes nothing.
 */
export function confirmRotationReview(save: SaveHandle, body: unknown): { applied: boolean } {
  const b = (body ?? {}) as { gameId?: unknown; eventKey?: unknown };
  if (typeof b.gameId !== 'string' || typeof b.eventKey !== 'string') throw new GamePlanError(400, 'gameId and eventKey are required.');
  return save.sqlite.transaction(() => {
    const { userTeamId } = savedMetaColumns(save);
    if (!userTeamId) throw new GamePlanError(403, 'Choose a managed franchise first.');
    const task = frontOfficeTasks(save).tasks[0];
    if (!task) {
      const e = evaluate(save, userTeamId, savedMetaColumns(save).currentDate);
      if (e && e.game.id === b.gameId && e.affected.map((a) => a.eventId).sort().join(',') === b.eventKey) return { applied: false };
      throw new StaleReviewError('This rotation review no longer applies. The task list has been refreshed.');
    }
    if (task.game.id !== b.gameId || task.eventKey !== b.eventKey) throw new StaleReviewError('Something changed since this review was shown (a new injury or a different next game). Review the updated task.');
    if (!task.confirm.allowed) throw new GamePlanError(400, task.confirm.reason);
    const e = evaluate(save, userTeamId, savedMetaColumns(save).currentDate)!;
    writeReceipt(save, userTeamId, task.affected.map((a) => a.eventId), e.openIds);
    return { applied: true };
  }).immediate();
}

export class StaleReviewError extends Error {
  readonly statusCode = 409;
}
