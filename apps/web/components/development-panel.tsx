import type { DevelopmentDto } from '@nba/server/api';
import { season } from '../lib/format';
import { ovrTier } from '../lib/labels';
import { Panel } from './ui';

const STAGE: Record<DevelopmentDto['stage'], { text: string; tone: string; blurb: string }> = {
  RISING: { text: 'Rising', tone: 'positive', blurb: 'Still improving toward his ceiling.' },
  PRIME: { text: 'Prime', tone: 'neutral', blurb: 'At or near his peak.' },
  DECLINING: { text: 'Declining', tone: 'warning', blurb: 'Past his peak; athleticism will fade first.' },
};

/** Expected OVR path for the next five seasons, with a compact line chart and a data table. */
export function DevelopmentPanel({ dev, potential }: { dev: DevelopmentDto; potential: number | null }) {
  const pts = dev.projection;
  // Wide viewBox so the chart renders near 1:1 in the desktop layout (labels stay 11–13px).
  const W = 1100;
  const H = 190;
  const pad = { l: 34, r: 16, t: 14, b: 26 };
  const values = pts.map((p) => p.overall).concat(potential ?? []);
  const lo = Math.max(30, Math.floor((Math.min(...values) - 4) / 5) * 5);
  const hi = Math.min(99, Math.ceil((Math.max(...values) + 3) / 5) * 5);
  const x = (i: number) => pad.l + (i * (W - pad.l - pad.r)) / (pts.length - 1);
  const y = (v: number) => pad.t + ((hi - v) * (H - pad.t - pad.b)) / (hi - lo || 1);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.overall).toFixed(1)}`).join(' ');
  const ticks = [lo, Math.round((lo + hi) / 2), hi];
  const stage = STAGE[dev.stage];

  return <Panel title="Development" note={`Expected path at ~${dev.assumedMpg} MPG · ceiling ${potential ?? '—'}`}>
    <div className="dev-body">
      <div className="dev-summary">
        <span className={`badge ${stage.tone}`}>{stage.text}</span>
        <p>{stage.blurb}</p>
        <dl>
          {dev.stage === 'RISING'
            ? <div><dt>Projected peak</dt><dd><span className={`ovr ${ovrTier(dev.peakOverall)}`}>{dev.peakOverall}</span> at {dev.peakAge}</dd></div>
            : <div><dt>Next 5 seasons</dt><dd className={pts[5] && pts[5].overall < pts[0]!.overall ? 'warning' : undefined}>{pts[5] ? `${pts[5].overall - pts[0]!.overall >= 0 ? '+' : '−'}${Math.abs(pts[5].overall - pts[0]!.overall)} OVR` : '—'}</dd></div>}
          <div><dt>In 3 seasons</dt><dd>{pts[3] ? <span className={`ovr ${ovrTier(pts[3].overall)}`}>{pts[3].overall}</span> : '—'}</dd></div>
        </dl>
      </div>
      <figure className="dev-chart">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Projected overall: ${pts.map((p) => `${season(p.season)} ${p.overall}`).join(', ')}`}>
          {ticks.map((t) => <g key={t}><line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} className="grid" /><text x={pad.l - 8} y={y(t) + 4} textAnchor="end">{t}</text></g>)}
          {potential !== null && potential <= hi && <g><line x1={pad.l} x2={W - pad.r} y1={y(potential)} y2={y(potential)} className="ceiling" /><text x={W - pad.r} y={y(potential) - 5} textAnchor="end" className="ceiling-label">Ceiling {potential}</text></g>}
          <path d={path} className="line" />
          {pts.map((p, i) => <g key={p.season}>
            <circle cx={x(i)} cy={y(p.overall)} r={i === 0 ? 5 : 3.5} className={i === 0 ? 'dot now' : 'dot'} />
            <text x={x(i)} y={y(p.overall) - 9} textAnchor="middle" className="value">{p.overall}</text>
            <text x={x(i)} y={H - 6} textAnchor="middle">{i === 0 ? 'Now' : `Age ${p.age}`}</text>
          </g>)}
        </svg>
        <figcaption className="sr-only">Projection assumes current role and default coaching; actual development varies.</figcaption>
      </figure>
    </div>
    <p className="panel-note">Projection is the expected path with default coaching and facilities. Real seasons add variance, breakouts and setbacks; young players' ceilings also move each offseason.</p>
  </Panel>;
}
