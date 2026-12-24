import type { AllStarViewDto } from '@nba/server/api';
import Image from 'next/image';
import Link from 'next/link';
import { AllStarGameSim } from '../../components/all-star-game-sim';
import { AllStarLive } from '../../components/all-star-live';
import { PlayerPhoto } from '../../components/media';
import { Panel, TableScroll } from '../../components/ui';
import { api } from '../../lib/api';
import { WeekendSim } from './weekend-sim';

export const metadata = { title: 'All-Star' };
const STATUS = { UPCOMING: 'Upcoming', WEEKEND: 'This weekend', COMPLETE: 'Complete' } as const;
const ROLE = { STARTER: 'Starters', RESERVE: 'Reserves' } as const;
const SLOT = { G: 'Guard', FC: 'Frontcourt', WILD: 'Wild card' } as const;
const WEEKEND_DATE = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const GAME_DATE = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

export default async function AllStarPage({ searchParams }: { searchParams: Promise<{ season?: string | string[] }> }) {
  const q = (await searchParams).season;
  const season = Array.isArray(q) ? q[0] : q;
  const v = await api<AllStarViewDto>(`/all-star${season && /^\d{4}$/.test(season) ? `?season=${season}` : ''}`);
  if (!v.available) return <div className="grid gap-4 p-3 sm:p-5"><Panel title="All-Star Weekend"><p className="panel-note">{v.reason}</p></Panel><History v={v} /></div>;
  const e = v.event;
  const phoenix = e.season === 2026 && e.host === 'Phoenix' && e.dateSource.kind === 'OFFICIAL';
  return <div className="grid gap-4 p-3 sm:p-5">
    <section className={`panel grid overflow-hidden ${phoenix ? 'min-[900px]:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]' : ''}`} aria-labelledby="all-star-title">
      {phoenix && <div className="grid min-w-0 place-items-center border-b border-line bg-[radial-gradient(ellipse_at_center,#2b1a42_0%,#18151d_78%)] p-6 sm:p-9 min-[900px]:border-r min-[900px]:border-b-0">
        <Image src="/league/all-star-2027-phoenix.svg" alt="League All-Star 2027 Phoenix" width={1116} height={556}
          unoptimized loading="eager" className="h-auto w-full max-w-[460px]" />
      </div>}
      <div className="grid min-w-0 content-center gap-4 p-5 sm:p-7">
        <header>
          <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">{STATUS[v.status]}{e.host && ` · ${e.host}`}</p>
          <h1 id="all-star-title" className="text-3xl leading-none sm:text-4xl">All-Star Weekend</h1>
        </header>
        <div className="grid gap-3 border-y border-line py-3 min-[480px]:grid-cols-2">
          <div><p className="text-xs text-muted">Weekend</p>
            <p className="mt-1 font-semibold">{WEEKEND_DATE.formatRange(new Date(e.weekendStart), new Date(e.weekendEnd))}</p></div>
          <div><p className="text-xs text-muted">All-Star Game</p>
            <time dateTime={e.game} className="mt-1 block font-semibold">{GAME_DATE.format(new Date(e.game))}</time></div>
        </div>
        <p className="text-sm">East vs. West · {e.format.starters} starters and {e.format.reserves} reserves per conference</p>
      </div>
    </section>
    <Weekend weekend={v.weekend} />
    <Showcase v={v} />
    <Selections v={v} />
    <History v={v} />
  </div>;
}

function History({ v }: { v: AllStarViewDto }) {
  if (v.history.length < 2 && !v.history.some((h) => h.result || Object.values(h.weekendWinners ?? {}).some(Boolean))) return null;
  return <Panel title="All-Star history">
    <ul className="m-0 list-none px-4 py-3">{v.history.map((h) => <li key={h.season} className="flex flex-wrap gap-2 py-1">
      <Link href={`/all-star?season=${h.season}`} aria-current={h.season === v.season ? 'page' : undefined}>{h.season}-{String(h.season + 1).slice(2)} · {h.game}{h.host ? ` · ${h.host}` : ''}</Link>
      <span className="text-muted">{h.result ? <>{CONF[h.result.winner]} won {h.result.score.EAST}–{h.result.score.WEST} (East–West){h.result.mvp ? ` · MVP ${h.result.mvp.name}` : ''}</> : 'No All-Star Game result saved'}</span>
      {h.weekendWinners?.risingStars && <span className="text-muted">Rising Stars · {h.weekendWinners.risingStars}</span>}
      {h.weekendWinners?.threePoint && <span className="text-muted">3-Point Contest · {h.weekendWinners.threePoint.name}</span>}
      {h.weekendWinners?.dunk && <span className="text-muted">Dunk Contest · {h.weekendWinners.dunk.name}</span>}
    </li>)}</ul>
  </Panel>;
}

const CONF = { EAST: 'East', WEST: 'West' } as const;
const CONFERENCES = ['EAST', 'WEST'] as const;
const BOX_STATS = [['minutes', 'MIN'], ['pts', 'PTS'], ['reb', 'REB'], ['ast', 'AST']] as const;

function Weekend({ weekend }: { weekend: AllStarViewDto['weekend'] }) {
  if (!weekend) return null;
  const { canSim, results, risingStarsTeams } = weekend;
  const rising = results['rising-stars'];
  const lines = new Map(rising?.participation.players.map((p) => [p.playerId, p]));
  const contests = [['3-Point Contest', results['three-point-contest'], '/league/three-point-contest.svg'], ['Dunk Contest', results['dunk-contest'], '/league/dunk-contest.svg']] as const;
  return <Panel title="All-Star Weekend">
    <div className="grid gap-4 p-4">
      {canSim && <WeekendSim results={results} />}
      <section aria-label="Rising Stars">
        <img src="/league/rising-stars.svg" alt="" className="event-mark" />
        <h3 className="mb-2 font-semibold">Rising Stars</h3>
        {rising ? <>
          <p className="mb-2 text-sm">{risingStarsTeams.EAST} {rising.game.score.EAST} – {rising.game.score.WEST} {risingStarsTeams.WEST}
            {rising.game.mvp && ` · MVP ${rising.game.mvp.name}`}</p>
          <div className="grid gap-3 min-[900px]:grid-cols-2">
            {CONFERENCES.map((side) => <TableScroll key={side}><table>
              <thead><tr><th scope="col">{risingStarsTeams[side]}</th>{BOX_STATS.map(([key, label]) => <th key={key} scope="col" className="numeric">{label}</th>)}</tr></thead>
              <tbody>{rising.rosters[side].map((p) => <tr key={p.playerId}>
                <th scope="row"><RosterPlayer player={p} detail={p.teamId} /></th>
                {BOX_STATS.map(([key]) => <td key={key} className="numeric tabular-nums">{lines.get(p.playerId)?.[key] ?? '—'}</td>)}
              </tr>)}</tbody>
            </table></TableScroll>)}
          </div>
        </> : <p className="text-sm text-muted">Awaiting results</p>}
      </section>
      <div className="grid gap-3 min-[900px]:grid-cols-2">
        {contests.map(([title, result, mark]) => <section key={title} aria-label={title} className="min-w-0">
          <img src={mark} alt="" className="event-mark" />
          <h3 className="mb-2 font-semibold">{title}</h3>
          {result ? <>
            <p className="mb-2 text-sm">Winner · {result.winner.name}</p>
            <TableScroll><table>
              <thead><tr><th scope="col">Player</th><th scope="col" className="numeric">Qualifying</th><th scope="col" className="numeric">Final</th></tr></thead>
              <tbody>{result.qualifying.map((p) => <tr key={p.playerId}>
                <th scope="row"><RosterPlayer player={p} /></th>
                <td className="numeric tabular-nums">{p.score}</td>
                <td className="numeric tabular-nums">{result.final.find((f) => f.playerId === p.playerId)?.score ?? '—'}</td>
              </tr>)}</tbody>
            </table></TableScroll>
          </> : <p className="text-sm text-muted">Awaiting results</p>}
        </section>)}
      </div>
    </div>
  </Panel>;
}

function RosterPlayer({ player, detail, size = 32 }: {
  player: { playerId: string; name: string; teamId?: string | null }; detail?: string; size?: number;
}) {
  return <span className="flex min-w-0 items-center gap-2.5">
    <PlayerPhoto id={player.playerId} name={player.name} teamId={player.teamId} size={size} />
    <span className="min-w-0">
      <Link href={`/players/${encodeURIComponent(player.playerId)}`} className="block font-semibold text-fg hover:text-ochre">{player.name}</Link>
      {detail && <span className="mt-0.5 block text-xs font-normal text-muted">{detail}</span>}
    </span>
  </span>;
}

function Showcase({ v }: { v: Extract<AllStarViewDto, { available: true }> }) {
  const sc = v.showcase;
  if (!sc) return null;
  const g = sc.game;
  const mvp = g?.mvp;
  const lines = new Map(sc.participation?.players.map((p) => [p.playerId, p]));
  return <Panel title="All-Star Game" note={g ? `Final · ${g.via === 'SIM' ? 'simulated' : g.via === 'LIVE' ? `played live${g.commands ? ` · ${g.commands} coaching ${g.commands === 1 ? 'command' : 'commands'}` : ''}` : 'played on the calendar'}` : `Rosters frozen ${sc.frozenOn} · ${CONF[sc.home]} at home`}>
    <div className="grid gap-4 p-4">
      {g && <div className="flex flex-wrap items-stretch gap-3">
        <div role="group" aria-label="All-Star result" className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg border border-line bg-white/[.025] px-4 py-3">
          {CONFERENCES.map((c) => <div key={c} className="flex items-baseline gap-2">
            <span className="text-sm text-soft">{CONF[c]}</span>
            <strong className={`text-2xl tabular-nums ${g.winner === c ? 'text-ochre' : 'text-fg'}`}>{g.score[c]}</strong>
          </div>)}
          <span className="text-xs text-muted">{CONF[g.winner]} wins{g.periods > 4 ? ` · ${g.periods > 5 ? g.periods - 4 : ''}OT` : ''}</span>
        </div>
        {mvp && <section aria-labelledby="all-star-mvp-title" className="grid content-center gap-1.5 rounded-lg border border-line bg-white/[.025] px-4 py-2.5">
          <h3 id="all-star-mvp-title" className="text-xs font-medium uppercase tracking-wider text-muted">All-Star Game MVP</h3>
          <RosterPlayer player={mvp} size={36} />
        </section>}
      </div>}
      {sc.canSim && !sc.liveInProgress && <AllStarGameSim />}
      {sc.canSim && <AllStarLive season={v.season} coach={sc.coach} inProgress={sc.liveInProgress} />}
      <div className="grid gap-3 min-[1200px]:grid-cols-2">
        {CONFERENCES.map((c) => <section key={c} aria-label={`${CONF[c]} game roster`} className="min-w-0 overflow-hidden rounded-lg border border-line">
          <h3 className="border-b border-line px-3 py-2 text-sm font-semibold">{CONF[c]}</h3>
          <TableScroll><table>
            <thead><tr><th scope="col">Player</th>{g && BOX_STATS.map(([key, label]) => <th key={key} scope="col" className="numeric">{label}</th>)}</tr></thead>
            <tbody>{sc.rosters[c].map((p) => {
              const l = lines.get(p.playerId);
              return <tr key={p.playerId}>
                <th scope="row"><RosterPlayer player={p} detail={`${p.teamId} · ${p.starter ? 'Starter' : 'Reserve'}`} /></th>
                {g && (l?.status === 'PLAYED'
                  ? BOX_STATS.map(([key]) => <td key={key} className="numeric tabular-nums">{l[key]}</td>)
                  : <td colSpan={BOX_STATS.length} className="text-xs text-muted">{l ? l.reason ?? 'Did not play' : '—'}</td>)}
              </tr>;
            })}</tbody>
          </table></TableScroll>
        </section>)}
      </div>
      <p className="muted">Event-only game: it does not count toward standings, season stats, fatigue or injuries. Selection honors are separate from game participation.</p>
    </div>
  </Panel>;
}

function Selections({ v }: { v: Extract<AllStarViewDto, { available: true }> }) {
  const sel = v.selections;
  if (!sel) return <Panel title="Selections"><p className="panel-note">Rosters are announced {v.rules.selectionDaysBeforeGame} days before the game.</p></Panel>;
  if (sel.status !== 'SELECTED') return <Panel title="Selections"><p className="panel-note">{sel.reason}</p></Panel>;
  const note = `Selected ${sel.date}${sel.lockedOn ? ` · rosters locked ${sel.lockedOn}` : ''}`;
  const names = new Map(sel.players.map((p) => [p.playerId, p.name]));
  return <Panel title="All-Star Selections" note={note}>
    <div className="grid items-start gap-3 p-4 min-[1200px]:grid-cols-2">
      {CONFERENCES.map((c) => {
        const reps = sel.replacements.filter((x) => x.conference === c);
        return <section key={c} className="min-w-0 overflow-hidden rounded-lg border border-line">
          <h3 className="border-b border-line px-3 py-2 text-sm font-semibold">{c === 'EAST' ? 'Eastern Conference' : 'Western Conference'}</h3>
          <div className="divide-y divide-line">
            {(['STARTER', 'RESERVE'] as const).map((r) => <section key={r} aria-label={`${CONF[c]} ${ROLE[r].toLowerCase()}`}>
              <h4 className="bg-white/[.025] px-3 py-2 text-xs font-semibold text-muted">{ROLE[r]}</h4>
              <ul className="m-0 list-none divide-y divide-line p-0">{sel.players.filter((p) => p.conference === c && p.role === r).map((p) => <li key={p.playerId} className="grid gap-1.5 px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                  <RosterPlayer player={p} detail={[p.teamId, SLOT[p.slot]].filter(Boolean).join(' · ')} />
                  <span aria-label="Season averages" className="pl-[2.625rem] text-xs tabular-nums text-soft sm:pl-0">{p.ppg ?? '—'} PPG · {p.rpg ?? '—'} RPG · {p.apg ?? '—'} APG</span>
                </div>
                {p.available === false && <p className="pl-[2.625rem] text-xs text-brick">Unavailable{p.unavailableReason && ` · ${p.unavailableReason}`}</p>}
              </li>)}</ul>
            </section>)}
            {reps.length > 0 && <section aria-label={`${CONF[c]} replacements`}>
              <h4 className="bg-white/[.025] px-3 py-2 text-xs font-semibold text-muted">Replacements</h4>
              <ul className="m-0 list-none divide-y divide-line p-0">{reps.map((x) => <li key={x.playerId} className="px-3 py-2">
                <RosterPlayer player={x} detail={[x.teamId, `Replaces ${names.get(x.replaces) ?? x.replaces}`].filter(Boolean).join(' · ')} />
              </li>)}</ul>
            </section>}
          </div>
        </section>;
      })}
      <p className="muted min-[1200px]:col-span-2">{v.rules.replacementPolicy} Game participation is decided at the event.</p>
    </div>
  </Panel>;
}
