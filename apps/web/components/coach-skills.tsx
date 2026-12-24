'use client';
import { useState, useTransition } from 'react';
import type { CoachPerkViewDto } from '@nba/server/api';
import { upgradeCoachPerkAction } from '../lib/coaching-actions';

const branches = { OFFENSIVE_ARCHITECT: 'Offensive Architect', DEFENSIVE_COORDINATOR: 'Defensive Coordinator', SIDELINE_TACTICIAN: 'Sideline Tactician', PLAYER_WHISPERER: 'Player Whisperer & Culture' } as const;
const names: Record<CoachPerkViewDto['perks'][number]['id'], string> = {
  PACE_AND_SPACE: 'Pace & Space Maestro', PNR_SURGEON: 'PnR Surgeon', MISMATCH_HUNTER: 'Bloodhound Mismatch Hunter', HALF_COURT_EXECUTIONER: 'Half-Court Executioner',
  COVERAGE_CHAMELEON: 'Coverage Chameleon', PAINT_FORTRESS: 'Paint Fortress', PASSING_LANE_HAWKS: 'Passing Lane Hawks', CLOSEOUT_DISCIPLINE: 'Closeout Discipline',
  ATO_SAVANT: 'ATO Savant', SERIES_CHESSMASTER: 'Series Chessmaster', IRON_LUNGS: 'Iron Lungs Rotation', LATE_GAME_POISE: 'Late-Game Poise',
  ROOKIE_ACCELERATOR: 'Rookie Accelerator', SHOT_DOCTOR: 'Shot Doctor', BADGE_FORGER: 'Badge Forger', LOCKER_ROOM_ZEN: 'Locker Room Zen',
};
const tiers = ['Locked', 'Bronze', 'Silver', 'Gold'];
const effects: Partial<Record<CoachPerkViewDto['perks'][number]['id'], string>> = {
  PACE_AND_SPACE: 'Better three-point quality with at least four capable on-court shooters.', PNR_SURGEON: 'Better shot quality on pick-and-roll actions.',
  MISMATCH_HUNTER: 'Fewer turnovers when hunting a defensive mismatch.', HALF_COURT_EXECUTIONER: 'Less rushed-shot penalty late in the shot clock during playoffs.',
  PAINT_FORTRESS: 'Stronger rim and interior contests.', PASSING_LANE_HAWKS: 'More forced turnovers and a greater live-ball steal share.', CLOSEOUT_DISCIPLINE: 'Stronger three-point contests and fewer three-point shooting fouls.',
  ATO_SAVANT: 'Better after-timeout shot quality.', SERIES_CHESSMASTER: 'Better playoff shot quality from Game 3 of a series.', IRON_LUNGS: 'Less stamina drain for 38+ minute targets in playoff rotations of eight or fewer.', LATE_GAME_POISE: 'Fewer turnovers in the final five minutes with a margin of five or fewer.',
  ROOKIE_ACCELERATOR: 'Faster targeted training for players age 23 or under.', SHOT_DOCTOR: 'Faster shooting-program growth and bounded catch-and-shoot / free-throw ceilings.', LOCKER_ROOM_ZEN: 'Softens morale decay from reduced minutes, bench roles and losing.',
};
const sourceNames = { REGULAR_SEASON_OVERPERFORMANCE: 'Regular-season overperformance', PLAYOFF_SERIES_WIN: 'Playoff series win', DEVELOPMENT_MILESTONE: 'Player development milestone', COACH_OF_THE_YEAR: 'Coach of the Year' };

export function CoachSkills({ skills }: { skills: CoachPerkViewDto }) {
  const [pending, start] = useTransition(), [message, setMessage] = useState('');
  return <section className="mt-8 space-y-5" aria-labelledby="coach-skills-title">
    <div><h2 id="coach-skills-title" className="text-xl font-semibold">Coach skill tree</h2>
      <p className="mt-2 text-sm text-muted"><span className="font-mono text-fg">{skills.xp} XP · {skills.points} skill points</span> · {skills.manual ? 'Manual allocation' : 'Coach allocates automatically'} · Next point at {skills.nextPointAt} XP.</p>
      <p className="mt-2 text-sm text-muted">Upgrading a perk switches this coach to manual allocation. Bronze costs 1 point, Silver 2 more, Gold 3 more. A new coach keeps their own progression.</p>
    </div>
    <p role="status" aria-live="polite" className="text-sm text-soft">{message}</p>
    <div className="grid gap-5 lg:grid-cols-2">{Object.entries(branches).map(([branch, label]) => <section key={branch} className="rounded-lg border border-white/10 p-5" aria-label={label}>
      <h3 className="mb-4 font-semibold">{label}</h3>
      <ul className="space-y-4">{skills.perks.filter(p => p.branch === branch).map(perk => <li key={perk.id}>
        <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium">{names[perk.id]}</span><span className="text-xs text-muted">{perk.unsupported ? 'Unavailable' : tiers[perk.tier]}</span></div>
        {!perk.unsupported && <p className="mt-1 text-xs leading-relaxed text-muted">{effects[perk.id]}</p>}
        {perk.unsupported ? <p className="mt-1 text-xs leading-relaxed text-muted">{perk.unsupported}</p>
          : perk.nextCost === null ? <p className="mt-1 text-xs text-muted">Gold is the maximum tier.</p>
          : <button type="button" className="mt-2 rounded border border-white/20 px-3 py-2 text-xs disabled:opacity-50" disabled={pending || skills.points < perk.nextCost}
            aria-label={`Upgrade ${names[perk.id]} to ${tiers[perk.tier + 1]} for ${perk.nextCost} skill points`}
            onClick={() => start(async () => { const result = await upgradeCoachPerkAction(perk.id, skills.staffId, perk.tier); setMessage(result.ok ? `${names[perk.id]} upgraded. Skill points saved.` : result.error); })}>
            {tiers[perk.tier + 1]} · {perk.nextCost} {perk.nextCost === 1 ? 'point' : 'points'}{skills.points < perk.nextCost ? ' needed' : ''}
          </button>}
      </li>)}</ul>
    </section>)}</div>
    <p className="text-sm leading-relaxed text-muted">Rookie Accelerator adds 15%/25%/35% targeted training speed for players age 23 or under. Shot Doctor adds 10%/15%/20% shooting-program speed, including free throws, and a +1/+2/+3 ceiling for catch-and-shoot and free throws from the player’s first saved exposure, capped at 100. Ceiling bonuses do not stack across seasons.</p>
    <details className="rounded-lg border border-white/10 p-4 text-sm"><summary className="cursor-pointer">XP evidence and model</summary><p className="mt-3 leading-relaxed text-muted">{skills.modelNote}</p>
      {!skills.receipts.length ? <p className="mt-3 text-muted">No XP events recorded for this coach yet.</p> : <ul className="mt-3 space-y-2">{skills.receipts.map(r => <li key={r.key}>{r.season}–{String(r.season + 1).slice(-2)} · {sourceNames[r.source]} · {r.xp} XP</li>)}</ul>}
    </details>
  </section>;
}
