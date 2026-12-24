'use client';

import type { GameSettings } from '@nba/server';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { createFranchiseAction } from '../../lib/franchise-actions';
import { gameDate } from '../../lib/game-format';
import type { Setup } from '../../lib/host';
import { PlayerPhoto, TeamLogo } from '../media';
import { button, GameplayControls, primary } from './gameplay-controls';

const START_HINT: Record<string, string> = {
  'opening-night': 'A clean slate: every team starts 0-0 on the first day of the regular season.',
  today: 'Uses imported League final scores and published player box scores where available.',
  'real-today': 'Begins on today’s real calendar date.',
};

const START_TITLE: Record<string, string> = {
  'opening-night': 'Opening night',
  today: 'Real results so far',
  'real-today': 'Today',
};

export function NewFranchise({ setup }: { setup: Setup }) {
  const router = useRouter();
  const [teamId, setTeamId] = useState<string | null>(null);
  const [configure, setConfigure] = useState(false);
  // No default: the player chooses where the season starts.
  const [start, setStart] = useState('');
  const [game, setGame] = useState<GameSettings>({ progressionRate: 1, restorePoints: 5, injuryFrequency: 1, cpuTradeFrequency: 1, tradeDifficulty: 1, fatigueRate: 1 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const team = setup.teams.find((t) => t.id === teamId);
  const startOption = setup.startOptions.find((o) => o.id === start);
  const ranked = [...setup.teams].sort((a, b) => b.ovr - a.ovr || a.id.localeCompare(b.id));
  const difficulty = (id: string) => {
    const rank = ranked.findIndex((t) => t.id === id) + 1;
    return rank <= 6 ? 'Contender' : rank <= 14 ? 'Playoff team' : rank <= 22 ? 'Bubble' : 'Rebuild';
  };

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!team || busy) return;
    setBusy(true); setError(null);
    // Franchise name is fixed to the team and every save gets a random seed (server default).
    const result = await createFranchiseAction({ displayName: `${team.city} ${team.name}`, teamId: team.id, startOption: start, game });
    if (result.ok) router.push('/');
    else { setError(result.error); setBusy(false); }
  };

  return <div className={`mx-auto px-6 sm:px-10 ${configure ? 'max-w-[1500px] pb-10' : 'max-w-[1880px] pb-4'}`}>
    <p className={`text-xs uppercase tracking-[0.2em] text-muted ${configure ? 'mb-6' : 'mb-3'}`}>{configure ? '02 / Franchise setup' : '01 / Choose your team'}</p>
    {!configure ? <div className="flex h-[calc(100dvh-10.5rem)] min-h-[34rem] gap-6">
      <div role="group" aria-label="Teams" className="grid flex-[3] grid-cols-5 grid-rows-6 gap-2.5">
        {[...setup.teams].sort((x, y) => x.conference.localeCompare(y.conference) || x.city.localeCompare(y.city)).map((t) => <button key={t.id} type="button" aria-pressed={teamId === t.id} onClick={() => setTeamId(t.id)} className={`press flex min-h-0 min-w-0 flex-col items-center justify-center gap-1 rounded-[var(--radius-panel)] px-2 outline-none transition-[background-color,box-shadow,transform] duration-200 ease-out focus-visible:ring-2 focus-visible:ring-soft motion-reduce:transition-none ${teamId === t.id ? 'glass !border-2 !border-fg !bg-white/[.14]' : 'glass hover:bg-white/5'}`}>
          <TeamLogo id={t.id} size={56} className="!h-[clamp(2rem,6vh,4rem)] !w-[clamp(2rem,6vh,4rem)]" />
          <span className="max-w-full shrink-0 truncate text-sm font-semibold text-fg">{t.name} <span className="font-mono font-normal text-muted">{t.ovr}</span></span>
        </button>)}
      </div>
      <section aria-live="polite" aria-label="Selected team" className="glass flex flex-[2] flex-col justify-between gap-3 overflow-y-auto rounded-[var(--radius-panel)] p-5 xl:p-7">
        {team ? <>
          <div className="flex items-center gap-5"><TeamLogo key={team.id} id={team.id} size={112} className="!h-[clamp(4rem,11vh,8.5rem)] !w-[clamp(4rem,11vh,8.5rem)]" /><div className="min-w-0"><p className="m-0 text-sm text-muted">{team.city}</p><h2 className="m-0 font-display text-4xl font-extrabold uppercase leading-none text-fg xl:text-6xl">{team.name}</h2></div></div>
          <dl className="m-0 flex flex-wrap gap-x-10 gap-y-3">{[['Overall', String(team.ovr)], ['Outlook', difficulty(team.id)], ['Cap', team.capStatus.replaceAll('_', ' ').toLowerCase()]].map(([term, detail]) => <div key={term}><dt className="text-sm text-muted">{term}</dt><dd className="m-0 font-display text-2xl font-extrabold uppercase text-fg xl:text-3xl">{detail}</dd></div>)}</dl>
          <ul aria-label="Star players" className="m-0 flex list-none justify-around gap-3 p-0">{team.stars.map((p) => <li key={p.id} className="flex min-w-0 flex-col items-center gap-1 text-center"><PlayerPhoto id={p.id} name={p.name} teamId={team.id} size={160} className="!h-[clamp(5rem,min(10vw,15vh),12rem)] !w-[clamp(5rem,min(10vw,15vh),12rem)]" /><span className="max-w-full truncate text-base font-semibold text-fg">{p.name}</span><span className="font-mono text-sm text-muted">{p.overall ?? '—'} OVR</span></li>)}</ul>
        </> : <p className="m-auto max-w-xs text-center text-lg text-soft">Select a team to take over its front office and coaching.</p>}
        <button type="button" className={`${primary} w-full shrink-0 !py-3 !text-base`} disabled={!team} onClick={() => setConfigure(true)}>Next: franchise setup</button>
      </section>
    </div>
    : <form onSubmit={(e) => void create(e)} className="space-y-6">
      {team && <header className="glass relative overflow-hidden rounded-[var(--radius-panel)] p-5 sm:p-7">
        <div aria-hidden className="pointer-events-none absolute -right-8 -top-10 opacity-[.07]"><TeamLogo id={team.id} size={280} /></div>
        <div className="relative flex flex-wrap items-center gap-x-10 gap-y-5">
          <div className="flex min-w-0 items-center gap-4">
            <TeamLogo id={team.id} size={88} />
            <div className="min-w-0"><p className="text-xs uppercase tracking-[0.2em] text-muted">{team.city}</p><h2 className="font-display text-4xl font-extrabold uppercase leading-none text-fg sm:text-5xl">{team.name}</h2></div>
          </div>
          <dl className="m-0 flex flex-wrap gap-x-7 gap-y-3">{[['Overall', String(team.ovr)], ['Outlook', difficulty(team.id)], ['Cap', team.capStatus.replaceAll('_', ' ').toLowerCase()]].map(([term, detail]) => <div key={term}><dt className="text-[11px] uppercase tracking-wider text-muted">{term}</dt><dd className="m-0 font-display text-xl font-extrabold uppercase text-fg">{detail}</dd></div>)}</dl>
          <ul aria-label="Star players" className="m-0 flex list-none flex-wrap gap-4 p-0 lg:ml-auto">{team.stars.map((p) => <li key={p.id} className="flex w-24 flex-col items-center gap-1 text-center"><PlayerPhoto id={p.id} name={p.name} teamId={team.id} size={56} /><span className="w-full truncate text-xs text-soft">{p.name}</span><span className="font-mono text-xs text-muted">{p.overall ?? '—'}</span></li>)}</ul>
        </div>
      </header>}
      <div><fieldset className="m-0 border-0 p-0"><legend className="mb-3 font-display text-2xl font-extrabold uppercase text-fg">Where does your season start?</legend>
        <div className="grid gap-3 md:grid-cols-3">{setup.startOptions.map((o) => <label key={o.id} className={`press relative flex cursor-pointer flex-col rounded-[var(--radius-panel)] p-5 transition-[background-color,box-shadow,transform] duration-200 ease-out focus-within:ring-2 focus-within:ring-soft motion-reduce:transition-none ${start === o.id ? 'glass bg-white/[.10] ring-2 ring-fg' : 'glass hover:bg-white/5'}`}>
          <input type="radio" name="start" value={o.id} checked={start === o.id} disabled={busy} onChange={() => setStart(o.id)} className="sr-only" required />
          <span aria-hidden className={`absolute right-4 top-4 grid h-5 w-5 place-items-center rounded-full border ${start === o.id ? 'border-fg bg-fg' : 'border-line-strong'}`}>{start === o.id && <span className="h-2 w-2 rounded-full bg-bg" />}</span>
          <span className="pr-8 font-display text-3xl font-extrabold uppercase leading-none text-fg">{gameDate(o.date)}</span>
          <span className="mt-3 text-sm font-semibold text-fg">{START_TITLE[o.id] ?? o.label}</span>
          <span className="mt-1 text-xs text-muted">{START_HINT[o.id] ?? ''}{o.simulateFrom ? ` Games from ${gameDate(o.simulateFrom)} to today are simulated when you start.` : ''}</span>
        </label>)}</div>
      </fieldset></div>
      <section aria-labelledby="setup-gameplay"><h2 id="setup-gameplay" className="mb-3 font-display text-2xl font-extrabold uppercase text-fg">Gameplay</h2><GameplayControls value={game} onChange={setGame} disabled={busy} /></section>
      {error && <p role="alert" className="text-sm text-brick">{error}</p>}
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 glass-strong rounded-[var(--radius-panel)] p-4">
        <button type="button" className={button} disabled={busy} onClick={() => setConfigure(false)}>Back to teams</button>
        <p className="m-0 min-w-0 flex-1 text-right text-sm text-soft">{startOption ? `Season starts ${gameDate(startOption.date)}` : 'Choose where your season starts.'}</p>
        <button className={primary} disabled={busy || !start}>{busy ? (startOption?.simulateFrom ? 'Simulating to today…' : 'Creating franchise…') : 'Start franchise'}</button>
      </div>
    </form>}
  </div>;
}
