'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import type { ScheduleGameDto } from '@nba/server/api';
import { advanceAction } from '../lib/actions';
import { CupLogo, TeamLogo } from './media';

export type ScheduleRow = {
  id: string; date: string; month: string; weekday: string; home: boolean; opp: string;
  result: 'W' | 'L' | null; score: string | null; record: string | null; next: boolean; postponed: boolean;
  isCupGame?: boolean;
  postseason?: ScheduleGameDto['postseason'] | undefined;
};
const POSTSEASON = {
  PLAY_IN: { name: 'League Play-In Tournament', logo: '/league/play-in-transparent.svg' },
  PLAYOFFS: { name: 'League Playoffs', logo: '/league/playoffs-transparent.svg' },
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (key: string, full = false) => { const [y, m] = key.split('-').map(Number) as [number, number]; return full ? `${FULL[m - 1]} ${y}` : MONTHS[m - 1]!; };
type Result = 'ALL' | 'W' | 'L' | 'UPCOMING';
type Where = 'ALL' | 'HOME' | 'AWAY';

const seg = (on: boolean) => `min-h-0 rounded-full border-0 px-3 py-1 text-sm font-medium shadow-none whitespace-nowrap ${on ? 'bg-fg text-bg' : 'bg-transparent text-muted hover:text-fg'}`;

/** UTC month geometry keeps leap years and weekday placement independent of local time zone. */
export function calendarDays(key: string): (string | null)[] {
  const [year, month] = key.split('-').map(Number) as [number, number];
  const offset = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const length = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Array.from({ length: Math.ceil((offset + length) / 7) * 7 }, (_, i) => i < offset || i >= offset + length ? null : `${key}-${String(i - offset + 1).padStart(2, '0')}`);
}
/** Season calendar retaining the month, result and home/away filters. */
export const STOPPED: Record<string, string> = {
  USER_DECISIONS_PENDING: 'a contract deadline needs your decision in the Inbox',
  REGULAR_SEASON_END: 'the regular season ended',
  SEASON_COMPLETE: 'the season is complete',
};

function monthRange(start: string, end: string): string[] {
  const cursor = new Date(`${start.slice(0, 7)}-01T00:00:00Z`);
  const last = end.slice(0, 7);
  const months: string[] = [];
  for (let key = cursor.toISOString().slice(0, 7); key <= last; key = cursor.toISOString().slice(0, 7)) {
    months.push(key);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

export function ScheduleView({ rows, currentDate, canSim = false, playInStart, playoffsStart, postseasonEnd, finalsStart, finalsGames = [], allStar }: {
  rows: ScheduleRow[]; currentDate?: string | undefined; canSim?: boolean;
  playInStart?: string | undefined; playoffsStart?: string | undefined; finalsStart?: string | undefined;
  postseasonEnd?: string | undefined;
  finalsGames?: { id: string; date: string; number: number }[] | undefined;
  allStar?: { start: string; end: string; game: string; label: string; logoSrc: string | null } | null | undefined;
}) {
  const [simming, startSim] = useTransition();
  const [simTarget, setSimTarget] = useState<string | null>(null);
  const [simNote, setSimNote] = useState('');
  const simTo = (date: string) => {
    setSimTarget(date); setSimNote('');
    startSim(async () => {
      const r = await advanceAction('date', date);
      if ('error' in r) setSimNote(r.error);
      else if (r.to !== date) setSimNote(`Stopped on ${r.to}: ${STOPPED[r.stoppedReason] ?? 'the simulation stopped early'}.`);
      setSimTarget(null);
    });
  };
  const [month, setMonth] = useState('ALL');
  const [result, setResult] = useState<Result>('ALL');
  const [where, setWhere] = useState<Where>('ALL');
  const eventMonths = new Set(finalsGames.map((g) => g.date.slice(0, 7)));
  if (finalsStart) eventMonths.add(finalsStart.slice(0, 7));
  const postseasonStart = playInStart ?? playoffsStart;
  if (postseasonStart && postseasonEnd) for (const m of monthRange(postseasonStart, postseasonEnd)) eventMonths.add(m);
  const months = [...new Set([...rows.map((r) => r.month), ...eventMonths])].sort();
  const finalsById = new Map(finalsGames.map((g) => [g.id, g.number]));
  const teamGameIds = new Set(rows.map((r) => r.id));
  const otherFinalsByDate = new Map(finalsGames.filter((g) => !teamGameIds.has(g.id)).map((g) => [g.date, g]));
  const recordOf = (list: ScheduleRow[]) => `${list.filter((r) => r.result === 'W').length}-${list.filter((r) => r.result === 'L').length}`;
  const shown = rows.filter((r) => (month === 'ALL' || r.month === month)
    && (result === 'ALL' || (result === 'UPCOMING' ? r.result === null : r.result === result))
    && (where === 'ALL' || (where === 'HOME') === r.home));
  const scope = rows.filter((r) => (month === 'ALL' || r.month === month) && (where === 'ALL' || (where === 'HOME') === r.home));
  const shownMonths = months.filter((m) => (month === 'ALL' || month === m) && (eventMonths.has(m) || shown.some((g) => g.month === m)));

  return <section className="panel">
    <div className="flex flex-col gap-3 border-b border-white/[.06] px-5 py-4">
      <div role="radiogroup" aria-label="Month" className="flex flex-wrap gap-1">
        <button type="button" role="radio" aria-checked={month === 'ALL'} className={seg(month === 'ALL')} onClick={() => setMonth('ALL')}>All season</button>
        {months.map((m) => { const list = rows.filter((r) => r.month === m), played = list.some((r) => r.result); return <button key={m} type="button" role="radio" aria-checked={month === m} className={seg(month === m)} onClick={() => setMonth(m)}>
          {monthName(m)}{played && <span className={`ml-1.5 font-mono text-[11px] tabular-nums ${month === m ? 'text-bg/70' : 'text-faint'}`}>{recordOf(list)}</span>}</button>; })}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div role="radiogroup" aria-label="Result" className="inline-flex rounded-full border border-line bg-white/[.03] p-1">
          {([['ALL', 'All games'], ['W', 'Wins'], ['L', 'Losses'], ['UPCOMING', 'Upcoming']] as const).map(([v, t]) => <button key={v} type="button" role="radio" aria-checked={result === v} className={seg(result === v)} onClick={() => setResult(v)}>{t}</button>)}
        </div>
        <div role="radiogroup" aria-label="Location" className="inline-flex rounded-full border border-line bg-white/[.03] p-1">
          {([['ALL', 'Home & away'], ['HOME', 'Home'], ['AWAY', 'Away']] as const).map(([v, t]) => <button key={v} type="button" role="radio" aria-checked={where === v} className={seg(where === v)} onClick={() => setWhere(v)}>{t}</button>)}
        </div>
        <p className="m-0 ml-auto text-sm text-muted"><span className="font-mono tabular-nums text-fg">{recordOf(scope)}</span> in this view · {shown.length} {shown.length === 1 ? 'game' : 'games'}</p>
      </div>
    </div>
    {simNote && <p role="status" className="panel-note px-5 pt-4">{simNote}</p>}
    {shownMonths.length === 0 ? <p className="panel-note px-5 py-6">No games match these filters.</p> : <div className="schedule-calendars">
      {shownMonths.map(m => {
        const monthGames = shown.filter(g => g.month === m);
        const byDay = new Map<string, ScheduleRow[]>();
        for (const game of monthGames) byDay.set(game.date, [...(byDay.get(game.date) ?? []), game]);
        return <section key={m} aria-label={`${monthName(m, true)} schedule`} className="schedule-month">
          <div className="schedule-month-heading"><h3>{monthName(m, true)}</h3><p>{recordOf(scope.filter(g => g.month === m))} <span>· {monthGames.length} games</span></p></div>
          <div className="schedule-weekdays" aria-hidden="true">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => <span key={day}>{day}</span>)}</div>
          <ol className="schedule-calendar-grid">{calendarDays(m).map((date, i) => <li key={date ?? `blank-${i}`} className={`schedule-day${!date ? ' is-blank' : ''}${date === currentDate ? ' is-today' : ''}${date && date === playInStart ? ' is-play-in-start' : ''}${date && date === playoffsStart ? ' is-playoffs-start' : ''}${date && date === finalsStart ? ' is-finals-start' : ''}${date && allStar && date >= allStar.start && date <= allStar.end ? ' is-all-star' : ''}`} aria-hidden={!date || undefined}>
            {date && <><time dateTime={date} aria-label={`${monthName(m, true)} ${Number(date.slice(-2))}`} aria-current={date === currentDate ? 'date' : undefined}>{Number(date.slice(-2))}</time>
              {allStar && date === allStar.game && <Link href="/all-star" className={allStar.logoSrc ? 'calendar-event-logo' : 'calendar-game calendar-event'} aria-label={`${allStar.label}. Open the All-Star event.`}>
                {allStar.logoSrc ? <img className="calendar-event-mark" src={allStar.logoSrc} alt="" /> : <><strong>All-Star</strong><span className="calendar-location">{allStar.label}</span></>}
              </Link>}
              {(byDay.get(date) ?? []).map(g => {
                const postseason = g.postseason ? POSTSEASON[g.postseason] : null;
                return <Link key={g.id} href={`/games/${encodeURIComponent(g.id)}`} className={`calendar-game${g.result === 'W' ? ' is-win' : g.result === 'L' ? ' is-loss' : ''}${g.next ? ' is-next' : ''}`}
                aria-label={`${g.date}: ${g.home ? 'Home versus' : 'Away at'} ${g.opp}${postseason ? `, ${postseason.name}` : g.isCupGame ? ', League Cup' : ''}${g.result ? `, ${g.result === 'W' ? 'win' : 'loss'} ${g.score}` : g.postponed ? ', postponed' : ', scheduled'}. Open game.`}>
                <span className="flex w-full flex-wrap items-center justify-between gap-x-1 gap-y-0.5">
                  <span className="calendar-opponent"><TeamLogo id={g.opp} size={22} /><strong>{g.opp}</strong></span>
                  {g.isCupGame && <CupLogo height={22} className="max-w-full" />}
                  {postseason && <img src={postseason.logo} alt={postseason.name} className="h-[22px] w-auto max-w-full shrink-0 object-contain" />}
                </span>
                <span className="calendar-location">{g.home ? 'Home' : 'Away'}{g.next ? ' · Next' : ''}{finalsById.has(g.id) && ` · Finals Game ${finalsById.get(g.id)}`}</span>
                <span className={`calendar-result ${g.result === 'W' ? 'positive' : g.result === 'L' ? 'danger' : 'muted'}`}>{g.result ? <><b>{g.result}</b> {g.score}</> : g.postponed ? 'Postponed' : 'Scheduled'}</span>
                {g.record && <span className="calendar-record">Record {g.record}</span>}
              </Link>;
              })}
              {date === playInStart && !byDay.get(date)?.some((g) => g.postseason === 'PLAY_IN') &&
                <img className="calendar-event-mark" src={POSTSEASON.PLAY_IN.logo} alt="League Play-In Tournament begins" title="League Play-In Tournament begins" />}
              {date === playoffsStart && !byDay.get(date)?.some((g) => g.postseason === 'PLAYOFFS') &&
                <img className="calendar-event-mark" src={POSTSEASON.PLAYOFFS.logo} alt="League Playoffs begin" title="League Playoffs begin" />}
              {date === finalsStart && <Link href="/playoffs" className="calendar-event-logo" aria-label="League Finals Game 1. Open the playoff bracket.">
                <img className="calendar-event-mark" src="/league/nba-finals.svg" alt="" />
              </Link>}
              {otherFinalsByDate.has(date) && <Link href={`/games/${encodeURIComponent(otherFinalsByDate.get(date)!.id)}`} className="calendar-game calendar-event">
                <strong className="text-xs">Finals Game {otherFinalsByDate.get(date)!.number}</strong>
              </Link>}
              {canSim && currentDate && date > currentDate && <button type="button" className="calendar-sim" disabled={simming}
                aria-label={`Sim to ${monthName(m, true).split(" ")[0]} ${Number(date.slice(-2))}`} onClick={() => simTo(date)}>{simTarget === date ? 'Simulating…' : 'Sim to this date'}</button>}</>}
          </li>)}</ol>
        </section>;
      })}
    </div>}
  </section>;
}
