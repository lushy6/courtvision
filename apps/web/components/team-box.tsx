'use client';
import { useState } from 'react';
import Link from 'next/link';
import type { BoxPlayerDto, GameDto } from '@nba/server/api';
import { PlayerPhoto } from './media';
import { Panel, TableScroll } from './ui';
import { playerPath } from '../lib/api';

export function sortBoxPlayers(players: BoxPlayerDto[], column: number, descending: boolean) {
  const value = (p: BoxPlayerDto) => [p.minutes, p.pts, p.fgm, p.fg3m, p.ftm, p.orb + p.drb, p.ast, p.stl, p.blk, p.tov, p.pf, p.plusMinus][column] ?? 0;
  return [...players].sort((a, b) => (value(b) - value(a)) * (descending ? 1 : -1) || a.name.localeCompare(b.name));
}
const ma = (m: number, a: number) => `${m}–${a}`;
const mins = (m: number) => `${Math.floor(m)}:${String(Math.round((m % 1) * 60)).padStart(2, '0')}`;

export function TeamBox({ side }: { side: GameDto['home'] }) {
  const [sort, setSort] = useState<{ index: number; descending: boolean }>({ index: 0, descending: true });
  const played = sortBoxPlayers(side.players.filter(p => p.minutes > 0), sort.index, sort.descending);
  const dnp = side.players.filter((p) => p.minutes === 0);
  const sum = (k: keyof BoxPlayerDto) => played.reduce((a, p) => a + (p[k] as number), 0);
  const heads = ['MIN', 'PTS', 'FG', '3PT', 'FT', 'REB', 'AST', 'STL', 'BLK', 'TO', 'PF', '+/−'];
  return <Panel title={`${side.city} ${side.name}`} note={`${side.score} points`}>
    <TableScroll><table className="box-table">
      <caption className="sr-only">{side.city} {side.name} box score</caption>
      <thead><tr><th scope="col">Player</th>{heads.map((h, index) => <th key={h} scope="col" className="numeric" aria-sort={sort.index === index ? sort.descending ? 'descending' : 'ascending' : 'none'}><button type="button" className="box-sort" onClick={() => setSort(previous => ({ index, descending: previous.index === index ? !previous.descending : true }))}>{h}<span aria-hidden="true">{sort.index === index ? sort.descending ? ' \u25be' : ' \u25b4' : ''}</span></button></th>)}</tr></thead>
      <tbody>{played.map((p) => <tr key={p.playerId} className={p.started ? 'starter-row' : undefined}>
        <th scope="row"><span className="box-player">{p.profileAvailable === false ? <span className="player-cell">{p.name}</span> : <Link href={playerPath(p.playerId)} className="player-cell"><PlayerPhoto id={p.playerId} name={p.name} size={34} />{p.name}</Link>}{p.started && <span className="starter-mark" title="Starter" aria-label="Starter">S</span>}</span></th>
        <td className="numeric">{mins(p.minutes)}</td><td className="numeric strong">{p.pts}</td>
        <td className="numeric">{ma(p.fgm, p.fga)}</td><td className="numeric">{ma(p.fg3m, p.fg3a)}</td><td className="numeric">{ma(p.ftm, p.fta)}</td>
        <td className="numeric">{p.orb + p.drb}</td><td className="numeric">{p.ast}</td><td className="numeric">{p.stl}</td><td className="numeric">{p.blk}</td><td className="numeric">{p.tov}</td><td className="numeric">{p.pf}</td>
        <td className={`numeric ${p.plusMinus > 0 ? 'positive' : p.plusMinus < 0 ? 'danger' : ''}`}>{p.plusMinus > 0 ? '+' : ''}{p.plusMinus}</td>
      </tr>)}</tbody>
      <tfoot><tr><th scope="row">Totals</th><td /><td className="numeric">{sum('pts')}</td><td className="numeric">{ma(sum('fgm'), sum('fga'))}</td><td className="numeric">{ma(sum('fg3m'), sum('fg3a'))}</td><td className="numeric">{ma(sum('ftm'), sum('fta'))}</td>
        <td className="numeric">{sum('orb') + sum('drb')}</td><td className="numeric">{sum('ast')}</td><td className="numeric">{sum('stl')}</td><td className="numeric">{sum('blk')}</td><td className="numeric">{sum('tov')}</td><td className="numeric">{sum('pf')}</td><td /></tr></tfoot>
    </table></TableScroll>
    {dnp.length > 0 && <p className="panel-note">DNP: {dnp.map((p) => p.name).join(', ')}</p>}
  </Panel>;
}
