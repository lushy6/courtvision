import type { SaveHandle } from '@nba/schema';
import { archivedAdjustments, readAdjustments, type Lever, type LeverValue } from './state.js';

/** Labels and the box-score line for coaching adjustments (no dependency on the coaching services). */
export const LEVER_LABELS: Readonly<Record<Lever, string>> = {
  TEMPO: 'Pace', SHOT_MIX: 'Shot mix', PNR_COVERAGE: 'Pick-and-roll coverage', PNR_HUNT: 'Mismatch hunting', HELP: 'Help rule', TRANSITION: 'Transition', ROTATION_SIZE: 'Rotation size', AGE_TILT: 'Minutes by age',
};
const COVERAGE: Readonly<Record<string, string>> = { DROP: 'drop coverage', SWITCH_ALL: 'switch everything', BLITZ_AND_RECOVER: 'blitz the ball', ICE_SIDE_PNR: 'ice side pick-and-rolls', HIGH_HEDGE: 'high hedge' };
export function valueLabel(lever: Lever, value: LeverValue): string {
  switch (lever) {
    case 'TEMPO': return value === 1 ? 'Faster' : 'Slower';
    case 'SHOT_MIX': return value === 1 ? 'More threes' : 'More paint attacks';
    case 'PNR_COVERAGE': return `Switch to ${COVERAGE[String(value)] ?? String(value)}`;
    case 'PNR_HUNT': return 'Hunt the weakest defender';
    case 'HELP': return value === 'STAY_HOME' ? 'Stay home on shooters' : 'Help at the nail';
    case 'TRANSITION': return value === 'PUSH' ? 'Push in transition' : 'Walk it into set offense';
    case 'ROTATION_SIZE': return value === 1 ? 'One more player in the rotation' : 'One fewer player in the rotation';
    case 'AGE_TILT': return value === 1 ? 'More minutes for young players' : 'More minutes for veterans';
  }
}

/** The adjustments a team's game on `date` used: every change applied before that date (changes start the next day). */
export function adjustmentsOnDate(save: SaveHandle, seasonYear: number, teamId: string, date: string): { lever: Lever; value: LeverValue }[] {
  const hot = readAdjustments(save, seasonYear);
  const doc = hot.log.length || Object.keys(hot.teams).length ? hot : archivedAdjustments(save, seasonYear);
  if (!doc) return [];
  const active = new Map<Lever, LeverValue>();
  for (const e of doc.log) {
    if (e.teamId !== teamId || e.date >= date) continue;
    if (e.kind === 'COACH_CHANGE') active.clear();
    else if ((e.kind === 'APPLY' || e.kind === 'FLIP') && e.lever && e.to !== null) active.set(e.lever, e.to);
    else if (e.kind === 'REVERT' && e.lever) active.delete(e.lever);
  }
  return [...active].map(([lever, value]) => ({ lever, value }));
}

/** One line for the box score, or null when the team played its coach's base plan. */
export function boxScoreAdjustmentNote(save: SaveHandle, seasonYear: number, teamId: string, date: string): string | null {
  const list = adjustmentsOnDate(save, seasonYear, teamId, date);
  return list.length ? `Coach adjustments in effect: ${list.map(a => valueLabel(a.lever, a.value).toLowerCase()).join('; ')}.` : null;
}
