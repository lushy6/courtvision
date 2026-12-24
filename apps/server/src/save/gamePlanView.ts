import { nextGamePlanView } from '../coaching/matchupPlan.js';
import { rosterSlot, saveMeta, season, teamGameLog, type SaveHandle } from '@nba/schema';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { GamePlanDto } from '../api/types.js';
import { seasonStats } from '../season/views.js';
import { buildTeamSnapshot } from './exhibition.js';
import { GamePlanError, loadRotation, loadTactics, saveRotation, saveTactics, type GamePlanRotationEntry, type GamePlanTactics } from './gamePlan.js';
import { loadCoachClutch } from './coachClutch.js';
import type { SaveReader } from './readModel.js';
import { coachBoard, loadDelegation } from '../coaching/delegation.js';
import { coachingGuardrailConflicts, readCoachDecisions } from '../coaching/decisions.js';
import { savedMetaColumns } from './settingsMemo.js';
import { adjustmentsView } from '../coaching/adjustments/view.js';
import { markRotationReviewed } from '../frontOffice/rotationReview.js';

/** The tactics screen: roster with planned and tonight's minutes, tactics, team context. */
export function gamePlanDto(save: SaveHandle, reader: SaveReader, teamId: string): GamePlanDto | undefined {
  const roster = reader.roster(teamId);
  if (!roster) return undefined;
  const userTeamId = savedMetaColumns(save).userTeamId;
  const snapshot = buildTeamSnapshot(save, teamId);
  const tonight = new Map(snapshot.rotation.players.map((e) => [e.playerId, e]));
  const available = new Set(snapshot.players.filter((p) => p.available).map((p) => p.playerId));
  const board = coachBoard(save, teamId);
  board.history = readCoachDecisions(save, teamId);
  board.conflicts = coachingGuardrailConflicts(board.config, snapshot);
  board.adjustments = adjustmentsView(save, teamId);
  board.nextGamePlan = nextGamePlanView(save, teamId);
  const plan = board.config.mode === 'NO_COACH_CONTROL' ? loadRotation(save, teamId) : null;
  const planned = new Map((plan ?? snapshot.rotation.players.map((e): GamePlanRotationEntry => ({ playerId: e.playerId, role: e.starter ? 'STARTER' : 'ROTATION', targetMinutes: e.targetMinutes })))
    .map((e) => [e.playerId, e]));
  const stats = seasonStats(save, roster.players.map((p) => p.id));

  const players = roster.players.map((p) => {
    const e = planned.get(p.id);
    const t = tonight.get(p.id);
    return {
      playerId: p.id, name: p.name, positions: p.positions, overall: p.overall, injuryStatus: p.injuryStatus,
      available: available.has(p.id), twoWay: p.slotType === 'TWO_WAY',
      role: e && e.targetMinutes > 0 ? e.role : 'DNP_CD' as const, targetMinutes: round1(e?.targetMinutes ?? 0),
      tonightMinutes: round1(t?.targetMinutes ?? 0), tonightStarter: t?.starter ?? false,
      seasonMpg: stats.get(p.id)?.mpg ?? null,
    };
  });
  const order = { STARTER: 0, ROTATION: 1, DNP_CD: 2 } as const;
  players.sort((a, b) => order[a.role] - order[b.role] || b.targetMinutes - a.targetMinutes || (b.overall ?? 0) - (a.overall ?? 0));

  return { teamId, editable: teamId === userTeamId, auto: plan === null, tactics: board.tactics, coachBoard: board, coachClutch: loadCoachClutch(save, teamId), players, teamStats: teamContext(save, teamId) };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function teamContext(save: SaveHandle, teamId: string): GamePlanDto['teamStats'] {
  const s = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!.season;
  const T = teamGameLog;
  const mine = save.db.select({
    n: sql<number>`count(*)`, poss: sql<number>`sum(${T.possessionsExact})`, pts: sql<number>`sum(${T.pts})`,
    fga: sql<number>`sum(${T.fga})`, fg3a: sql<number>`sum(${T.fg3a})`,
  }).from(T).where(and(eq(T.teamId, teamId), eq(T.season, s))).get();
  if (!mine?.n) return { pace: null, threeRate: null, ortg: null, drtg: null };
  const opp = save.db.select({ pts: sql<number>`sum(o.pts)` }).from(sql`team_game_log o`)
    .where(sql`o.game_id in (select game_id from team_game_log where team_id = ${teamId} and season = ${s}) and o.team_id <> ${teamId}`).get();
  return {
    pace: round1(mine.poss / mine.n),
    threeRate: mine.fga ? Math.round((1000 * mine.fg3a) / mine.fga) / 1000 : null,
    ortg: round1((100 * mine.pts) / mine.poss),
    drtg: opp?.pts ? round1((100 * opp.pts) / mine.poss) : null,
  };
}

/** PUT body: any of tactics / rotation (null = hand back to staff). Only the user's team is editable. */
export function updateGamePlan(save: SaveHandle, teamId: string, body: unknown): void {
  const userTeamId = savedMetaColumns(save).userTeamId;
  if (teamId !== userTeamId) throw new GamePlanError(403, 'You can only set the game plan for your own team');
  const control = loadDelegation(save, teamId);
  if (control.mode === 'FULL_COACH') throw new GamePlanError(403, 'Coach’s Board is read-only. Change coaching control mode first.');
  const b = (body ?? {}) as { tactics?: GamePlanTactics; rotation?: GamePlanRotationEntry[] | null };
  if (control.mode === 'SEMI_COLLABORATIVE' && b.rotation !== undefined) throw new GamePlanError(400, 'Set starter locks and minute floors on the Coach’s Board. Your coach allocates the remaining minutes.');
  if (!save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, teamId)).get()) throw new GamePlanError(404, `Team ${teamId} not found`);
  save.sqlite.transaction(() => {
    if (b.tactics !== undefined) {
      if (!b.tactics || typeof b.tactics !== 'object' || Array.isArray(b.tactics)) throw new GamePlanError(400, 'tactics must be an object');
      const incoming = control.mode === 'SEMI_COLLABORATIVE' ? Object.fromEntries(Object.entries(b.tactics).filter(([key]) => control.tacticLocks.includes(key as typeof control.tacticLocks[number]))) : b.tactics;
      if (control.mode === 'SEMI_COLLABORATIVE' && !control.tacticLocks.includes('clutch') && b.tactics.clutch && control.clutchLocks?.length)
        incoming.clutch = Object.fromEntries(Object.entries(b.tactics.clutch).filter(([key]) => control.clutchLocks!.includes(key as NonNullable<typeof control.clutchLocks>[number])));
      saveTactics(save, teamId, incoming);
    }
    if (b.rotation !== undefined) {
      if (b.rotation !== null && !Array.isArray(b.rotation)) throw new GamePlanError(400, 'rotation must be an array or null');
      saveRotation(save, teamId, b.rotation);
      // Front Office: a valid rotation save reviews the injuries it was saved with (tactics-only saves do not).
      markRotationReviewed(save, teamId);
    }
  })();
}
