import type { PlayoffSeriesDto, PlayoffsDto } from '@nba/server/api';
import type { Metadata } from 'next';
import Link from 'next/link';
import { TeamLogo } from '../../components/media';
import { SeriesCard } from '../../components/playoff-series-card';
import { api, teamPath } from '../../lib/api';
import { season } from '../../lib/format';

export const metadata: Metadata = { title: 'Playoffs' };

const STAGE: Record<PlayoffsDto['stage'], string> = {
  REGULAR_SEASON: 'If the season ended today',
  PLAY_IN: 'Play-In Tournament',
  PLAYOFFS: 'Playoffs in progress',
  COMPLETE: 'Season complete',
};

export default async function PlayoffsPage() {
  const p = await api<PlayoffsDto>('/playoffs');
  const pick = (round: PlayoffSeriesDto['round'], conf: 'EAST' | 'WEST' | null) => p.series.filter((s) => s.round === round && s.conference === conf);
  const finals = pick('FINALS', null)[0]!;
  const champ = p.championId ? (finals.high?.teamId === p.championId ? finals.high : finals.low) : null;
  const columns: { label: string; series: PlayoffSeriesDto[]; side: 'east' | 'west' | 'finals' }[] = [
    { label: 'East · First Round', series: pick('R1', 'EAST'), side: 'east' },
    { label: 'East · Semifinals', series: pick('R2', 'EAST'), side: 'east' },
    { label: 'East · Finals', series: pick('CONF_FINALS', 'EAST'), side: 'east' },
    { label: 'League Finals', series: [finals], side: 'finals' },
    { label: 'West · Finals', series: pick('CONF_FINALS', 'WEST'), side: 'west' },
    { label: 'West · Semifinals', series: pick('R2', 'WEST'), side: 'west' },
    { label: 'West · First Round', series: pick('R1', 'WEST'), side: 'west' },
  ];

  return <>
    <div className="page-heading"><div><p className="eyebrow">{season(p.season)} postseason</p><h1><img src="/league/playoffs-transparent.svg" alt="League Playoffs presented by Google" className="postseason-logo" /></h1>
      <p className="subheading">{STAGE[p.stage]}{p.projected ? ' · seeds from the current standings' : ''}</p></div>
    </div>

    {champ && <section className="champion-banner" aria-label="Champion">
      <img src="/awards/champion.svg" alt="Larry O’Brien Trophy" className="champion-banner-trophy" />
      <div><p className="eyebrow">{p.season + 1} League Champions</p><h2><Link href={teamPath(champ.teamId)}>{champ.city} {champ.name}</Link></h2>
        <p className="muted">{finals.summary} over the {(finals.high?.teamId === champ.teamId ? finals.low : finals.high)?.name}{champ.teamId === p.userTeamId ? ' · your franchise' : ''}</p></div>
    </section>}

    <section className="panel" aria-labelledby="bracket-title">
      <div className="panel-heading"><h2 id="bracket-title">Bracket</h2><p>Higher seed hosts games 1, 2, 5 and 7</p></div>
      <div className="bracket">{columns.map((c) => <div key={c.label} className={`bracket-col bracket-${c.side}`}>
        <h3>{c.label}</h3>
        <div className="bracket-stack">{c.series.map((s) => <SeriesCard key={s.id} s={s} userTeamId={p.userTeamId} />)}</div>
      </div>)}</div>
    </section>

    <section className="panel" aria-labelledby="playin-title">
      <div className="panel-heading"><h2 id="playin-title"><img src="/league/play-in-transparent.svg" alt="League Play-In Tournament" className="playin-logo" /></h2><p>7 vs 8 winner is the 7 seed · the loser hosts the 9/10 winner for the 8 seed</p></div>
      <div className="playin-grid">{(['EAST', 'WEST'] as const).map((conf) => <div key={conf}>
        <h3>{conf === 'EAST' ? 'East' : 'West'}</h3>
        <div className="playin-row">{(['PLAY_IN_7_8', 'PLAY_IN_9_10', 'PLAY_IN_FINAL'] as const).map((r) => pick(r, conf).map((s) => <SeriesCard key={s.id} s={s} userTeamId={p.userTeamId} label={s.roundLabel.replace('Play-In: ', '')} />))}</div>
      </div>)}</div>
    </section>
  </>;
}
