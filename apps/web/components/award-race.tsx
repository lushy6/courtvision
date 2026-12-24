'use client';

import type { AwardRaceDto, EligibilityPace, RaceAward, RaceEntryDto } from '@nba/server/api';
import Link from 'next/link';
import { useState } from 'react';
import { playerPath, teamPath } from '../lib/api';
import { PlayerPhoto, TeamLogo } from './media';
import { TrophyArt } from './trophy-art';
import { Panel, TableScroll } from './ui';

const TITLES: Record<RaceAward, string> = { MVP: 'Most Valuable Player', DPOY: 'Defensive Player of the Year', ROY: 'Rookie of the Year', SMOY: 'Sixth Man of the Year', MIP: 'Most Improved Player', CLUTCH: 'Clutch Player of the Year' };
const PACE: Record<EligibilityPace, { text: string; tone: string; title: string }> = {
  ON_PACE: { text: 'On pace', tone: 'positive', title: 'On pace for the 65-game minimum' },
  AT_RISK: { text: 'At risk', tone: 'warning', title: 'Behind the pace for the 65-game minimum' },
  INELIGIBLE: { text: 'Ineligible', tone: 'danger', title: 'Can no longer reach 65 qualifying games' },
};

function Movement({ e }: { e: RaceEntryDto }) {
  if (e.previousRank === null) return <span className="text-[11px] text-ochre" title="New to the ladder this week">NEW</span>;
  const d = e.previousRank - e.rank;
  if (d === 0) return <span className="text-muted" aria-label="No change">–</span>;
  return <span className={d > 0 ? 'positive' : 'danger'} aria-label={`${d > 0 ? 'Up' : 'Down'} ${Math.abs(d)}`}>{d > 0 ? '▲' : '▼'}{Math.abs(d)}</span>;
}

/** P10-8: weekly award ladders with a transparent score breakdown. */
export function AwardRace({ race, userTeamId }: { race: AwardRaceDto; userTeamId: string | null }) {
  const [award, setAward] = useState<RaceAward>('MVP');
  const all = race.races[award];
  // Players who can no longer reach 65 games can't win: keep them off the ladder entirely.
  const rows = all.filter((e) => e.pace !== 'INELIGIBLE');
  const hidden = all.length - rows.length;
  const parts = rows[0]?.components.map((c) => c.label) ?? [];
  const top = rows[0]?.score ?? 0;
  return <div className="space-y-3">
    <div role="tablist" aria-label="Award" className="inline-flex rounded-[var(--radius-control)] border border-line bg-white/[.03] p-1">
      {(Object.keys(TITLES) as RaceAward[]).map((a) => <button key={a} type="button" role="tab" aria-selected={award === a} onClick={() => setAward(a)}
        className={`min-h-0 rounded-[calc(var(--radius-control)-2px)] border-0 px-4 py-1.5 text-sm font-semibold shadow-none ${award === a ? 'bg-fg text-bg' : 'bg-transparent text-muted hover:text-fg'}`}>{a}</button>)}
    </div>
    <section aria-label={`${TITLES[award]} leader`} className="glass flex items-center gap-5 rounded-[var(--radius-panel)] p-5">
      <TrophyArt award={award} size={72} muted={!rows[0]} />
      {rows[0] ? <><PlayerPhoto id={rows[0].playerId} name={rows[0].name} teamId={rows[0].teamId} size={56} />
        <div className="min-w-0 flex-1"><p className="text-xs uppercase tracking-[0.14em] text-muted">{TITLES[award]} · current leader</p>
          <p className="mt-1 truncate font-display text-3xl uppercase text-fg"><Link href={playerPath(rows[0].playerId)}>{rows[0].name}</Link></p></div>
        <div className="text-right"><p className="font-mono text-3xl tabular-nums text-fg">{rows[0].score.toFixed(1)}</p><p className="text-xs text-muted">score</p></div></>
        : <div><p className="text-xs uppercase tracking-[0.14em] text-muted">{TITLES[award]}</p><p className="mt-1 text-lg text-soft">The race opens after the first regular-season games.</p></div>}
    </section>
    <Panel title={TITLES[award]} note={`Eligible players only${hidden ? ` · ${hidden} ineligible hidden` : ''} · hover a score part for how it was computed`}>
      {rows.length === 0 ? <p className="muted px-4 py-3">{all.length ? 'No eligible candidates on this ladder yet.' : 'No simulated regular-season games yet.'}</p> :
        <TableScroll><table className="standings-table">
          <caption className="sr-only">{TITLES[award]} ladder</caption>
          <thead><tr><th scope="col" className="numeric">#</th><th scope="col" className="numeric">Wk</th><th scope="col">Player</th>
            {parts.map((p) => <th key={p} scope="col" className="numeric">{p}</th>)}<th scope="col" className="w-[22%]">Score</th>
            <th scope="col" className="numeric" title="Actual games played / team games">GP</th><th scope="col" className="numeric" title="Games counting toward the 65-game rule: 20+ minutes, plus up to two games of 15–20 minutes">Qual. GP</th><th scope="col">65-game pace</th></tr></thead>
          <tbody>{rows.map((e, i) => <tr key={e.playerId} className={e.teamId === userTeamId ? 'user-team' : undefined}>
            <td className="numeric seed">{i + 1}</td><td className="numeric"><Movement e={e} /></td>
            <th scope="row"><span className="flex items-center gap-3"><PlayerPhoto id={e.playerId} name={e.name} teamId={e.teamId} size={36} />
              <span className="min-w-0"><Link href={playerPath(e.playerId)} className="block truncate">{e.name}</Link>
                <Link href={teamPath(e.teamId)} className="inline-flex items-center gap-1.5 text-xs font-normal text-muted hover:text-fg"><TeamLogo id={e.teamId} size={14} />{e.teamId}</Link></span></span></th>
            {e.components.map((c) => <td key={c.label} className="numeric text-soft" title={c.detail}>{c.value.toFixed(1)}</td>)}
            <td><span className="flex items-center gap-3"><span aria-hidden="true" className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/[.06]"><span className={`block h-full rounded-full ${i === 0 ? 'bg-ochre' : 'bg-steel/60'}`} style={{ width: `${top > 0 ? Math.max(4, (e.score / top) * 100) : 0}%` }} /></span>
              <span className="w-10 text-right font-mono text-sm font-semibold tabular-nums text-fg">{e.score.toFixed(1)}</span></span></td>
            <td className="numeric muted">{e.gamesPlayed}/{e.teamGames}</td><td className="numeric muted">{e.countedGames}</td>
            <td><span className={PACE[e.pace].tone} title={PACE[e.pace].title}>{PACE[e.pace].text}</span></td>
          </tr>)}</tbody>
        </table></TableScroll>}
    </Panel>
  </div>;
}
