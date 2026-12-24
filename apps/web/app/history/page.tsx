import { SeasonBracket } from '../../components/history/season-bracket';
import Link from 'next/link';
import { CoachPortrait } from '../../components/coach-portrait';
import type { Metadata } from 'next';
import type { HistoryArchiveDto } from '@nba/server/api';
import { api } from '../../lib/api';
import { PlayerPhoto } from '../../components/media';
import { LeagueStats } from '../../components/league-stats';
import { SeasonStandings } from '../../components/history/season-standings';
import { TrophyArt } from '../../components/trophy-art';

export const metadata: Metadata = { title: 'League History' };
const year = (s: number) => `${s}–${String(s + 1).slice(-2)}`;
const missing = <p className="py-3 text-sm text-muted">Not recorded yet.</p>;
const AWARD_MARKS: Record<string, string> = { ALL_NBA_1: '/awards/all-nba-first-team.svg', ALL_NBA_2: '/awards/all-nba-second-team.svg', ALL_NBA_3: '/awards/all-nba-third-team.svg', ALL_ROOKIE_1: '/awards/all-rookie-first-team.svg', ALL_ROOKIE_2: '/awards/all-rookie-second-team.svg', ALL_DEF_1: '/awards/all-defensive-first-team.svg', ALL_DEF_2: '/awards/all-defensive-second-team.svg' };
const TABS = [['awards', 'Season awards'], ['all-nba', 'All-League'], ['all-rookie', 'All-Rookie'], ['all-defense', 'All-Defense'], ['all-star', 'All-Star'], ['cup', 'League Cup'], ['results', 'Season results']] as const;

export default async function HistoryPage({ searchParams }: { searchParams: Promise<{ season?: string; tab?: string }> }) {
  const { season, tab: requestedTab } = await searchParams;
  const tab = TABS.find(([key]) => key === requestedTab)?.[0] ?? 'awards';
  const archive = await api<HistoryArchiveDto>(`/history${season ? `?season=${encodeURIComponent(season)}` : ''}`);
  const cupNotHeld = tab === 'cup' && archive.selectedSeason !== null && archive.selectedSeason < 2023
    && !archive.cupChampion && archive.standingsProvider?.provider === 'League Stats';
  const missingAward = (type: string) => {
    const introduced = type === 'CLUTCH' ? 2022 : type === 'ECF_MVP' || type === 'WCF_MVP' ? 2021 : null;
    return introduced !== null && archive.selectedSeason !== null && archive.selectedSeason < introduced && archive.standingsProvider?.provider === 'League Stats'
      ? `First awarded in ${year(introduced)}.` : 'TBD';
  };
  const selectedAwards = archive.awards.filter(a => tab === 'all-star' ? a.type === 'ALL_STAR' : tab === 'all-nba' ? a.type.startsWith('ALL_NBA_') : tab === 'all-rookie' ? a.type.startsWith('ALL_ROOKIE_') : tab === 'all-defense' ? a.type.startsWith('ALL_DEF_') : tab === 'cup' ? a.type === 'CUP_MVP' || (a.type === 'CUP' && a.winners.length > 0) : tab === 'awards' ? !a.type.startsWith('ALL_') && !a.type.startsWith('CUP') : false);
  const portraitSize = tab.startsWith('all-') ? 44 : 32;
  const tabHref = (value: string) => `/history?tab=${value}${archive.selectedSeason === null ? '' : `&season=${archive.selectedSeason}`}`;
  return <>
    <div className="page-heading"><div className="flex items-center gap-4"><img src="/awards/performance-awards.svg" alt="Season Performance Awards" className="h-16 w-40 max-w-[35vw] object-contain" /><div><p className="eyebrow">League archive</p><h1>League History</h1>
      <p className="subheading">The champions, award winners and defining seasons.</p></div></div></div>
    <form method="get" className="season-picker"><input type="hidden" name="tab" value={tab} />
      <label htmlFor="history-season" className="text-sm text-muted">Season</label>
      <select id="history-season" name="season" defaultValue={archive.selectedSeason ?? ''} className="rounded-md border border-white/20 bg-bg px-3 py-2">
        {archive.seasons.map(s => <option key={s} value={s}>{year(s)}</option>)}
      </select><button type="submit" disabled={!archive.seasons.length} className="rounded-md bg-white/10 px-4 py-2 text-sm">View season</button>
    </form>
    <nav aria-label="History categories" className="mb-5 flex flex-wrap gap-2">{TABS.map(([key, text]) => <Link key={key} href={tabHref(key)} aria-current={tab === key ? 'page' : undefined} className={`rounded-full border px-4 py-2 text-sm font-medium transition-colors ${tab === key ? 'border-fg bg-fg text-bg' : 'border-white/10 bg-white/[.03] text-soft hover:border-white/20 hover:bg-white/[.07] hover:text-fg'}`}>{text}</Link>)}</nav>
    {tab === 'results' && <section aria-label="Season champion" className="flex items-center gap-5 rounded-lg border border-white/10 bg-white/[.03] p-5">
      <TrophyArt award="CHAMPION" size={64} muted={!archive.champion} />
      <div><p className="text-xs uppercase tracking-wide text-muted">{archive.selectedSeason === null ? 'Season' : year(archive.selectedSeason)} League champion</p>
        <p className="mt-1 text-2xl font-semibold">{archive.champion?.name ?? 'To be decided'}</p>
        <p className="mt-1 text-sm text-muted">{archive.champion?.source ? <a href={archive.champion.source}>League Finals history</a> : archive.champion ? 'Recorded simulated Finals winner' : 'No Finals winner recorded for this season.'}</p></div>
    </section>}
    {cupNotHeld && <p role="status" className="rounded-lg border border-line p-5 text-muted">The League Cup began in 2023–24. No tournament was held in {year(archive.selectedSeason!)}.</p>}
    {tab === 'cup' && !cupNotHeld && <section aria-label="League Cup champion" className="mt-4 flex items-center gap-5 rounded-lg border border-white/10 bg-white/[.03] p-5">
      <TrophyArt award="CUP" size={64} muted={!archive.cupChampion} />
      <div><p className="text-xs uppercase tracking-wide text-muted">League Cup champion</p><p className="mt-1 text-xl font-semibold">{archive.cupChampion?.name ?? 'No Cup winner recorded'}</p><p className="mt-1 text-sm text-muted">In-season tournament · separate from the League championship</p></div>
    </section>}
    {tab !== 'results' && !cupNotHeld && <section aria-labelledby="history-awards" className="mt-7"><h2 id="history-awards" className="mb-3 text-lg font-semibold">{TABS.find(([key]) => key === tab)?.[1]}</h2>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{selectedAwards.map(award => <article key={award.type} className={`flex gap-4 rounded-lg border border-white/10 p-4 ${award.winners.length ? 'bg-white/[.03]' : ''}`}>
        {!AWARD_MARKS[award.type] && <div className="grid w-11 shrink-0 justify-items-center self-start"><TrophyArt award={award.type} size={44} muted={!award.winners.length} /></div>}
        <div className="min-w-0 flex-1"><h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-muted">{AWARD_MARKS[award.type] ? <img src={AWARD_MARKS[award.type]} alt={award.label} className="mb-3 h-24 w-full max-w-56 object-contain object-left" /> : award.label}</h3>
        {award.winners.length ? <ul className="mt-2 space-y-2">{award.winners.map(w => <li key={`${w.playerId}-${w.provenance}`} className="flex min-h-12 items-center gap-3" title={w.source ?? undefined}>
          <span className="grid shrink-0 place-items-center" style={{ width: portraitSize, height: portraitSize }}>
            {w.coachPortrait ? <CoachPortrait id={w.coachPortrait.id} name={w.name} headshotUrl={w.coachPortrait.headshotUrl} playerId={w.coachPortrait.playerId} size={portraitSize} /> : <PlayerPhoto id={w.photoId ?? w.playerId} name={w.name} size={portraitSize} />}
          </span>
          <span className="min-w-0 flex-1"><span className="block truncate font-medium text-fg">{w.name}</span>
            {w.stat && <span className="block truncate text-xs text-muted">{award.type === 'COY' || award.type === 'EOY' ? `Team record ${w.stat}` : w.stat}</span>}</span>
        </li>)}</ul> : <p className="mt-2 text-sm text-faint">{missingAward(award.type)}</p>}</div>
      </article>)}</div>
      {!selectedAwards.length && <p className="rounded-xl border border-line bg-white/[.025] p-5 text-sm text-muted">No awards recorded in this category for the selected season.</p>}
    </section>}
    {tab === 'results' && <><section aria-labelledby="history-standings" className="mt-7"><h2 id="history-standings" className="text-lg font-semibold">Recorded standings</h2>
      <p className="text-sm text-muted">Ranked by win percentage. Official seeds appear in the Seed column when available.</p>
      {archive.standingsSource && <p className="text-sm text-muted">League regular-season records and scoring averages. <a href={archive.standingsSource}>Basketball Reference</a></p>}
      {archive.standingsProvider && <p className="text-sm text-muted">League regular-season records by <a href={archive.standingsProvider.url}>{archive.standingsProvider.provider}</a> · retrieved {archive.standingsProvider.retrievedOn} · <a href={archive.standingsProvider.license}>{archive.standingsProvider.licenseLabel ?? 'CC BY 4.0'}</a>.{archive.standingsProvider.estimates && <> Advanced estimates: <a href={archive.standingsProvider.estimates.url}>{archive.standingsProvider.estimates.provider}</a> (<a href={archive.standingsProvider.estimates.license}>CC BY 4.0</a>).</>}</p>}
      {!archive.standings.length ? missing : <SeasonStandings key={archive.selectedSeason} rows={archive.standings} />}
    </section>
    <section aria-labelledby="history-bracket" className="mt-7"><h2 id="history-bracket" className="text-lg font-semibold">Recorded playoff bracket</h2>
      {archive.bracketSource && <a className="text-sm text-muted hover:text-fg" href={archive.bracketSource}>League playoff results</a>}
      {!archive.bracket.length ? missing : <SeasonBracket series={archive.bracket} />}
    </section>
    <section aria-labelledby="history-voting" className="mt-7"><h2 id="history-voting" className="text-lg font-semibold">Final award voting · top five</h2>
      {!archive.voting.length ? missing : <div className="mt-3 grid gap-3 md:grid-cols-2">{archive.voting.map(v => <article key={`${v.model}-${v.award}`} className="rounded-lg border border-white/10 p-4">
        <h3 className="font-semibold">{v.award}</h3>{v.finishers ? <ol className="mt-2 space-y-1">{v.finishers.map(p => <li key={p.playerId}>{p.rank}. {p.name} <span className="text-muted">· {v.source ? `${p.score} voting points` : `${p.score.toFixed(1)} mean ballot score`}</span></li>)}</ol> : missing}
        {v.source ? <a className="mt-3 inline-block text-xs text-muted hover:text-fg" href={v.source}>{v.label}</a>
          : <details className="mt-3 text-xs text-muted"><summary>Saved voting method</summary><p className="mt-2 break-words">{v.label}</p></details>}
      </article>)}</div>}
    </section>
    <section aria-labelledby="history-leaders" className="mt-7"><h2 id="history-leaders" className="mb-4 text-lg font-semibold">Player stats</h2>
      {archive.playerStats ? <LeagueStats key={archive.selectedSeason} stats={archive.playerStats} teams={archive.standings.map(t => ({ id: t.teamId, name: t.name }))} userTeamId={null} /> : missing}
    </section>
    </>}
  </>;
}
