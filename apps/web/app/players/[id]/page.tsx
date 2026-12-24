import { JerseyEditor } from '../../../components/jersey-editor';
import type { JerseyOptionsDto } from '@nba/server/api';
import { PlayerAccolades } from '../../../components/history/player-accolades';
import type { LeagueDto, PlayerDto, PlayerAccoladesDto } from '@nba/server/api';
import Link from 'next/link';
import { DevelopmentPanel } from '../../../components/development-panel';
import { MoralePanel } from '../../../components/morale-panel';
import { DecisionList } from '../../../components/offseason/decision-list';
import { PromisePanel } from '../../../components/promise-panel';
import { PlayerPhoto } from '../../../components/media';
import { SkillProfile } from '../../../components/skill-profile';
import { AttributeGroup } from '../../../components/attribute-bars';
import { WaiveButton } from '../../../components/waive-dialog';
import { ATTRIBUTE_INFO } from '../../../lib/ratings';
import { Attr, Money, Panel, TableScroll } from '../../../components/ui';
import { archetypeLabel, contractTypeLabel, injuryLabel, ovrTier } from '../../../lib/labels';
import { api, teamPath, tryApi, type EntityPageProps } from '../../../lib/api';
import { attributeGroup, attributeGroups, attributeNames } from '../../../lib/attributes';
import { optionLabel } from '../../../lib/contracts';
import type { ExtensionDeskDto, PlayerPromisesDto } from '@nba/server/api';
import { ExtensionEntry } from '../../../components/extension-entry';
import { label, rating, season } from '../../../lib/format';
import { playerBioRows } from '../../../lib/player-bio';
import { PillLink } from '../../../components/page-links';

const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}`);

function SeasonLine({ stats: s }: { stats: NonNullable<PlayerDto['stats']> }) {
  const cells = [
    ['GP', `${s.gp}`, `${s.gs} starts`], ['MIN', s.mpg.toFixed(1), null], ['PTS', s.ppg.toFixed(1), null], ['REB', s.rpg.toFixed(1), null],
    ['AST', s.apg.toFixed(1), null], ['STL', s.spg.toFixed(1), null], ['BLK', s.bpg.toFixed(1), null], ['TOV', s.topg.toFixed(1), null],
    ['FG%', pct(s.fgPct), null], ['3P%', pct(s.fg3Pct), null], ['FT%', pct(s.ftPct), null], ['TS%', pct(s.tsPct), null],
  ] as const;
  return <section className="panel season-line" aria-label={`${season(s.season)} season averages`}>
    <div className="panel-heading"><h2>{season(s.season)} season</h2><p>Per-game averages</p></div>
    <dl>{cells.map(([k, v, sub]) => <div key={k}><dt>{k}</dt><dd>{v}{sub && <small>{sub}</small>}</dd></div>)}</dl>
  </section>;
}

export default async function PlayerPage({ params }: EntityPageProps) {
  const { id } = await params;
  const [p, league, history] = await Promise.all([api<PlayerDto>(`/players/${encodeURIComponent(id)}`), tryApi<LeagueDto>('/league'), tryApi<PlayerAccoladesDto>(`/history/players/${encodeURIComponent(id)}`)]);
  const canWaive = !!p.contract && !!p.teamId && p.teamId === league?.userTeamId;
  const jerseyOptions = p.teamId && p.teamId === league?.userTeamId ? await tryApi<JerseyOptionsDto>(`/players/${encodeURIComponent(id)}/jersey`) : null;
  const extensionDesk = canWaive ? await tryApi<ExtensionDeskDto>('/extensions') : null;
  const promises = await tryApi<PlayerPromisesDto>(`/players/${encodeURIComponent(id)}/promises`);
  const bio = [
    ['Position', p.positions.join(' / ')], ['Age', p.age ?? 'Unknown'], ['Born', p.birthDate ?? 'Unknown'],
    ['Nationality', p.nationality.join(' / ') || 'Unknown'], ...playerBioRows(p),
    ['League experience', `${p.yos} years`],
    ['Status', injuryLabel(p.injuryStatus)],
  ] as const;
  return <>
    <div className="page-heading player-heading"><div className="player-identity"><PlayerPhoto id={p.id} name={p.name} teamId={p.teamId} size={112} className="player-portrait" /><div>
      <p className="eyebrow"><Link href="/">League</Link> / {p.teamId ? <Link href={teamPath(p.teamId)}>{p.teamId} roster</Link> : 'Free agent'}</p>
      <h1>{p.name}</h1><p className="subheading">{[p.archetype, p.archetypeSecondary].filter((v): v is string => v !== null).map(archetypeLabel).join(' / ') || 'Unclassified archetype'}</p>
    </div>
    </div>
      {p.overall !== null && <div className="ovr-block" aria-label={`Overall ${p.overall}, potential ${p.potential ?? p.overall}`}>
        <div><span className={`ovr ovr-lg ${ovrTier(p.overall)}`}>{p.overall}</span><small>Overall</small></div>
        <div><span className={`ovr ovr-lg ovr-ghost ${ovrTier(p.potential ?? p.overall)}`}>{p.potential ?? p.overall}</span><small>Potential</small></div>
      </div>}
    </div>
    <dl className="financial-strip bio-strip" aria-label="Bio">{bio.map(([name, value]) => value === null ? null : <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    {p.injury && <div className="injury-banner" role="status"><strong>{injuryLabel(p.injuryStatus)}</strong><span>{p.injury.class.toLowerCase()} injury since {p.injury.since}{p.injury.expectedReturn ? ` · expected back around ${p.injury.expectedReturn}` : ''}</span></div>}
    {jerseyOptions && <JerseyEditor options={jerseyOptions} />}
    {p.categories && <SkillProfile categories={p.categories} name={p.name} />}
    {p.stats && <SeasonLine stats={p.stats} />}
    <PillLink href={`/players/${encodeURIComponent(p.id)}/stats`} className="mb-5">Full statistics · season, playoffs, career</PillLink>
    <PlayerAccolades playerId={p.id} history={history} />
    {p.recentGames.length > 0 && <Panel title="Recent games" note="Most recent first">
      <TableScroll><table>
        <caption className="sr-only">{p.name} recent games</caption>
        <thead><tr><th scope="col">Date</th><th scope="col">Opponent</th><th scope="col">Result</th><th scope="col" className="numeric">MIN</th><th scope="col" className="numeric">PTS</th><th scope="col" className="numeric">REB</th><th scope="col" className="numeric">AST</th></tr></thead>
        <tbody>{p.recentGames.map((g) => <tr key={g.gameId}>
          <td className="nowrap">{g.date}</td>
          <th scope="row"><span className="muted at">{g.isHome ? 'vs' : '@'}</span><Link href={teamPath(g.opponentId)}>{g.opponentId}</Link></th>
          <td><Link href={`/games/${encodeURIComponent(g.gameId)}`} className={g.result.startsWith('W') ? 'positive' : 'danger'}>{g.result}</Link></td>
          <td className="numeric">{g.minutes.toFixed(0)}</td><td className="numeric strong">{g.pts}</td><td className="numeric">{g.reb}</td><td className="numeric">{g.ast}</td>
        </tr>)}</tbody>
      </table></TableScroll>
    </Panel>}
    {p.development && <DevelopmentPanel dev={p.development} potential={p.potential} />}
    <MoralePanel morale={p.morale} />
    <PromisePanel promises={promises} />
    <div id="contract" className="scroll-mt-20"><Panel title="Contract" note={p.contract ? `${contractTypeLabel(p.contract.type, p.contract.mechanism)} · ${label(p.contract.mechanism)} · Signed ${p.contract.signedDate}` : 'No active contract'}>
      {p.contract ? <TableScroll><table>
        <caption className="sr-only">{p.name} contract years</caption>
        <thead><tr><th scope="col">Season</th><th scope="col" className="numeric">Base salary</th><th scope="col" className="numeric">Cap hit</th><th scope="col">Guarantee</th><th scope="col" className="numeric">Guaranteed amount</th><th scope="col">Option</th></tr></thead>
        <tbody>{p.contract.years.map((y) => <tr key={y.season}>
          <th scope="row">{season(y.season)}</th><td className="numeric"><Money value={y.baseSalary} /></td><td className="numeric"><Money value={y.capHit} /></td>
          <td>{y.guaranteeType === 'NONE' ? 'Non-guaranteed' : `${label(y.guaranteeType)} guarantee`}</td>
          <td className="numeric"><Money value={y.guaranteeAmount} /></td><td>{optionLabel(y.option)}</td>
        </tr>)}</tbody>
      </table></TableScroll> : <p className="panel-note">No contract on the books.</p>}
      <p className="panel-note">PO: player option · TO: team option · ETO: early termination option</p>
      {canWaive && !!p.contract?.options?.length && <DecisionList options={p.contract.options} seasonLabel={season(p.contract.options[0]!.season)} compact />}
      {canWaive && <div className="panel-actions contract-actions">
        <ExtensionEntry desk={extensionDesk} playerId={p.id} owned={canWaive} />
        <WaiveButton contractId={p.contract!.id} playerName={p.name} />
      </div>}
    </Panel></div>
    <div className="section-heading"><h2>Player attributes</h2><p className="muted">1–20 scale · faint bar = potential · <span className="gen-mark">◆</span> generated estimate · hover a name for details</p></div>
    <div className="attribute-grid">{attributeGroups.map((group) => <AttributeGroup key={group} title={group} playerName={p.name}
      rows={p.attributes.filter((a) => attributeGroup(a.key) === group).map((a) => ({ key: a.key, name: attributeNames[a.key] ?? label(a.key), now: rating(a.current), pot: rating(a.potential), info: ATTRIBUTE_INFO[a.key], generated: a.quality === 'GENERATED' }))} />)}</div>
  </>;
}
