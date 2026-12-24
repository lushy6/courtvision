import type { TeamSummaryDto } from '@nba/server/api';
import { bandTone, capScale, delta, thresholds, TONE, type CapScale, type Financials, type Threshold } from '../../lib/cap';
import { money } from '../../lib/format';
import { Money } from './primitives';

/** Right rail: league cap rules framed around the user's payroll, plus the league distribution. */
export function AnalyticsRail({ teams, financials: f, userTeam }: { teams: TeamSummaryDto[]; financials: Financials; userTeam: TeamSummaryDto | undefined }) {
  const scale = capScale(teams.map((t) => t.payroll), f);
  const exceptions = [['Non-Taxpayer MLE', f.ntMle], ['Taxpayer MLE', f.tpMle], ['Room MLE', f.roomMle], ['Bi-Annual', f.bae]] as const;
  return <aside aria-labelledby="rail-title" className="flex flex-col gap-3 rounded-[var(--radius-panel)] glass-strong p-3">
    <h2 id="rail-title" className="px-1 pt-1 font-display text-lg font-semibold uppercase tracking-[0.04em] text-fg">Cap &amp; Financial Analytics</h2>

    <div className="grid grid-cols-2 gap-2">
      {thresholds(f).map((t) => <ThresholdCard key={t.key} t={t} team={userTeam} scale={scale} />)}
    </div>

    <DistanceChart teams={teams} f={f} scale={scale} userTeamId={userTeam?.id ?? null} />

    <dl className="grid grid-cols-2 gap-2">
      {exceptions.map(([name, value]) => <div key={name} className="rounded-[var(--radius-panel)] glass-flat px-2.5 py-2">
        <dt className="text-[11px] text-muted">{name}</dt>
        <dd className="m-0 text-sm font-semibold text-fg"><Money value={value} className="font-mono" /></dd>
      </div>)}
    </dl>
  </aside>;
}

function ThresholdCard({ t, team, scale }: { t: Threshold; team: TeamSummaryDto | undefined; scale: CapScale }) {
  const d = team ? delta(team.payroll, t) : null;
  const over = team ? team.payroll > t.value : false;
  return <div className="rounded-[var(--radius-panel)] glass-flat p-2.5">
    <p className="text-[11px] text-muted">{t.label}</p>
    <p className="font-display text-xl font-extrabold tracking-[.01em] tabular-nums text-fg"><Money value={t.value} /></p>
    {team && d && <>
      {/* Segmented: track up to the line, then a tinted overrun zone; the white mark is the line itself. */}
      <div role="img" aria-label={`${team.id} ${money(team.payroll)}: ${d.text}`} className="relative mt-2 h-1.5 rounded-full bg-raised">
        <div className="absolute inset-y-0 left-0 rounded-l-full bg-faint" style={{ width: `${Math.min(scale.pct(team.payroll), scale.pct(t.value))}%` }} />
        {over && <div className={`absolute inset-y-0 rounded-r-full ${TONE[d.tone].fill}`} style={{ left: `${scale.pct(t.value)}%`, width: `${scale.pct(team.payroll) - scale.pct(t.value)}%` }} />}
        <div className="absolute -top-1 h-3.5 w-0.5 rounded bg-white" style={{ left: `calc(${scale.pct(t.value)}% - 1px)` }} />
      </div>
      <p className="mt-1.5 text-[10px] text-muted"><span className="font-mono">{team.id} {money(team.payroll)}</span></p>
      <p className={`text-[11px] font-medium ${TONE[d.tone].text}`}>{d.text}</p>
    </>}
  </div>;
}

/**
 * Payroll histogram ($5M bins) with the four threshold lines drawn over it. A radar chart was
 * considered and dropped: its spokes would have no real dimension to encode, whereas bars on a
 * payroll axis show directly how teams bunch up just under the tax and between the aprons.
 */
function DistanceChart({ teams, f, scale, userTeamId }: { teams: TeamSummaryDto[]; f: Financials; scale: CapScale; userTeamId: string | null }) {
  const W = 300, H = 150, padL = 16, padR = 16, padT = 22, padB = 24;
  const binSize = 5_000_000;
  const bins = Array.from({ length: Math.ceil((scale.hi - scale.lo) / binSize) }, (_, i) => ({ start: scale.lo + i * binSize, teams: [] as TeamSummaryDto[] }));
  for (const t of teams) bins[Math.min(bins.length - 1, Math.floor((t.payroll - scale.lo) / binSize))]?.teams.push(t);
  const maxCount = Math.max(1, ...bins.map((b) => b.teams.length));
  const x = (v: number) => padL + ((v - scale.lo) / (scale.hi - scale.lo)) * (W - padL - padR);
  const y = (n: number) => H - padB - (n / maxCount) * (H - padT - padB);
  const bw = x(scale.lo + binSize) - x(scale.lo) - 2;
  const user = teams.find((t) => t.id === userTeamId);
  const bands = [
    { label: 'Under cap', n: teams.filter((t) => t.payroll < f.cap).length, tone: TONE.sage },
    { label: 'Cap–tax', n: teams.filter((t) => t.payroll >= f.cap && t.payroll < f.tax).length, tone: TONE.steel },
    { label: 'Tax–A1', n: teams.filter((t) => t.payroll >= f.tax && t.payroll < f.apron1).length, tone: TONE.ochre },
    { label: 'A1–A2', n: teams.filter((t) => t.payroll >= f.apron1 && t.payroll < f.apron2).length, tone: TONE.clay },
    { label: '> A2', n: teams.filter((t) => t.payroll >= f.apron2).length, tone: TONE.brick },
  ];
  const ticks: number[] = [];
  for (let v = Math.ceil(scale.lo / 20e6) * 20e6; v <= scale.hi; v += 20e6) ticks.push(v);

  return <figure className="m-0 rounded-[var(--radius-panel)] glass-flat p-2.5">
    <figcaption className="mb-1 flex items-center justify-between">
      <span className="text-[13px] font-semibold text-fg">League Distance-to-Cap</span>
      {user && <span className="flex items-center gap-1.5 text-[11px] text-soft"><span className="h-2 w-2 rounded-sm border border-white bg-muted" />{user.id} (You)</span>}
    </figcaption>
    <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img"
      aria-label={`Payroll distribution of ${teams.length} teams. ${bands.map((b) => `${b.label}: ${b.n}`).join('; ')}.${user ? ` ${user.id} at ${money(user.payroll)}.` : ''}`}>
      {[0.5, 1].map((p) => <line key={p} x1={padL} x2={W - padR} y1={y(maxCount * p)} y2={y(maxCount * p)} stroke="#242428" />)}
      <text x={padL - 4} y={y(maxCount) + 3} textAnchor="end" className="fill-muted text-[9px]">{maxCount}</text>
      {bins.map((b) => {
        if (!b.teams.length) return null;
        const mine = b.teams.some((t) => t.id === userTeamId);
        return <rect key={b.start} x={x(b.start) + 1} y={y(b.teams.length)} width={bw} height={y(0) - y(b.teams.length)} rx={1.5}
          fill={TONE[bandTone(b.start + binSize / 2, f)].svg} fillOpacity={mine ? 1 : 0.4} stroke={mine ? '#ffffff' : 'none'} strokeWidth={mine ? 1.25 : 0}>
          <title>{`${money(b.start)}–${money(b.start + binSize)}: ${b.teams.map((t) => t.id).join(', ')}`}</title>
        </rect>;
      })}
      {thresholds(f).map((t, i) => <g key={t.key}>
        <line x1={x(t.value)} x2={x(t.value)} y1={padT - 6} y2={H - padB} stroke={TONE[t.tone].svg} strokeWidth={1} strokeDasharray="3 2" />
        {/* Tax and apron 1 are close together; stagger labels vertically so they never collide. */}
        <text x={x(t.value)} y={i % 2 ? padT - 9 : padT - 1} textAnchor="middle" className="text-[9px] font-semibold" fill={TONE[t.tone].svg}>{t.short}</text>
      </g>)}
      <line x1={padL} x2={W - padR} y1={H - padB} y2={H - padB} stroke="#3a3a40" />
      {ticks.map((v) => <text key={v} x={x(v)} y={H - padB + 10} textAnchor="middle" className="fill-muted text-[9px]">${v / 1e6}M</text>)}
      {user && <path d={`M${x(user.payroll)} ${H - padB + 12} l-4 7 h8z`} fill="#ffffff"><title>{`${user.id} ${money(user.payroll)}`}</title></path>}
    </svg>
    <ul className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted">
      {bands.map((b) => <li key={b.label} className="flex items-center gap-1"><span className={`h-1.5 w-1.5 rounded-full ${b.tone.fill}`} />{b.label} <span className="font-mono text-fg">{b.n}</span></li>)}
    </ul>
  </figure>;
}
