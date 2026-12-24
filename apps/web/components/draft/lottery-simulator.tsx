'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { teamPath } from '../../lib/api';
import { COMBINATIONS, drawLottery, lotteryOdds, type LotteryTeam } from '../../lib/lottery-sim';
import { TeamLogo } from '../media';

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

/** Tankathon-style "Sim lottery" on the projected field. Display only: the real draw happens on the calendar. */
export function LotterySimulator({ field, userTeamId }: { field: LotteryTeam[]; userTeamId: string | null }) {
  const [order, setOrder] = useState<LotteryTeam[] | null>(null);
  const [runs, setRuns] = useState(0);
  const [jackpots, setJackpots] = useState(0);
  const odds = useMemo(() => lotteryOdds(field, 20000), [field]);
  const seedOf = new Map(field.map((t, i) => [t.teamId, i + 1]));
  const shown = order ?? field;
  const sim = () => {
    const next = drawLottery(field);
    setOrder(next); setRuns((n) => n + 1);
    if (userTeamId && next[0]?.teamId === userTeamId) setJackpots((n) => n + 1);
  };
  const userIn = !!userTeamId && seedOf.has(userTeamId);

  return <section className="panel" aria-labelledby="lottery-sim">
    <div className="panel-heading"><h2 id="lottery-sim">Lottery simulator</h2><p>Projected from current standings · just for fun, nothing is saved</p></div>
    <div className="flex flex-wrap items-center gap-3 px-5 py-4">
      <button type="button" onClick={sim} className="press shrink-0 rounded-xl border border-white/15 bg-white/5 px-4 py-2 text-sm font-semibold text-fg hover:border-white/25 hover:bg-white/10">{runs ? 'Sim again' : 'Sim lottery'}</button>
      {order && <button type="button" onClick={() => setOrder(null)} className="rounded-full btn-glass px-4 py-2 text-sm">Reset to projected order</button>}
      <p className="m-0 text-xs text-muted">{runs ? `${runs} ${runs === 1 ? 'sim' : 'sims'}${userIn ? ` · you won No. 1 in ${jackpots}` : ''}` : 'Top four picks are drawn by weighted odds; everyone else stays in record order.'}</p>
    </div>
    <div className="table-scroll"><table>
      <caption className="sr-only">Projected draft lottery order and odds</caption>
      <thead><tr><th scope="col" className="numeric">Pick</th><th scope="col">Team</th><th scope="col" className="numeric">Record</th><th scope="col" className="numeric">Seed</th><th scope="col" className="numeric">Move</th><th scope="col" className="numeric">No. 1 odds</th><th scope="col" className="numeric">Top 4 odds</th></tr></thead>
      <tbody>{shown.map((t, i) => {
        const seed = seedOf.get(t.teamId)!, move = seed - (i + 1), o = odds.get(t.teamId);
        return <tr key={t.teamId} className={t.teamId === userTeamId ? 'user-team' : undefined}>
          <td className="numeric"><strong className={i < 4 && order ? 'text-ochre' : undefined}>{i + 1}</strong></td>
          <th scope="row"><Link href={teamPath(t.teamId)} className="standings-team"><TeamLogo id={t.teamId} size={22} /><span>{t.name}</span></Link></th>
          <td className="numeric">{t.wins}–{t.losses}</td>
          <td className="numeric muted">{seed}</td>
          <td className={`numeric ${move > 0 ? 'positive' : move < 0 ? 'danger' : 'muted'}`}>{!order || move === 0 ? '—' : move > 0 ? `↑ ${move}` : `↓ ${-move}`}</td>
          <td className="numeric">{((COMBINATIONS[seed - 1] ?? 0) / 10).toFixed(1)}%</td>
          <td className="numeric muted">{o ? pct(o.top4) : '—'}</td>
        </tr>;
      })}</tbody>
    </table></div>
    <p className="panel-note px-5 pb-4">Field = conference seeds 9–15 today; play-in results and tiebreak coin flips aren’t projected. Pick protections apply to the real draft only.</p>
  </section>;
}
