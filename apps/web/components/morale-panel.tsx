import type { PlayerMoraleDto } from '@nba/server/api';
import { Panel } from './ui';
import { displayText, label } from '../lib/format';

export interface MoralePanelProps {
  morale: PlayerMoraleDto | null | undefined;
}

const bandStyle = {
  ECSTATIC: { text: 'text-sage', bar: 'bg-sage' },
  HAPPY: { text: 'text-sage', bar: 'bg-sage' },
  CONTENT: { text: 'text-fg', bar: 'bg-fg' },
  UNSETTLED: { text: 'text-ochre', bar: 'bg-ochre' },
  UNHAPPY: { text: 'text-brick', bar: 'bg-brick' },
  FURIOUS: { text: 'text-brick', bar: 'bg-brick' },
} satisfies Record<PlayerMoraleDto['band'], { text: string; bar: string }>;

const factors = [
  { key: 'PLAYING_TIME', title: 'Playing time', match: /playing time|minutes|MPG|rotation expectation|active role/i },
  { key: 'CONTRACT', title: 'Contract', match: /contract|underpaid|compensated|market value/i },
  { key: 'TEAM_SUCCESS', title: 'Team form', match: /losing streak/i },
] as const;

export function MoralePanel({ morale }: MoralePanelProps) {
  if (!morale) return null;
  const band = label(morale.band);
  const tone = bandStyle[morale.band];
  const score = Math.max(0, Math.min(100, morale.morale));

  return (
    <Panel title="Morale & Role Expectations">
      <div className="grid gap-3 p-4">
        {morale.tradeRequest && (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg border border-brick/30 bg-brick/10 px-4 py-3 text-sm" role="status">
            <strong className="text-brick">Trade Request: {label(morale.tradeRequest.stage)}</strong>
            <span className="text-muted">Active since {morale.tradeRequest.enteredDate}</span>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-[minmax(9rem,12rem)_minmax(0,1fr)]">
          <div className="rounded-lg border border-line bg-white/[.04] p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted">Overall morale</p>
            <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="font-display text-4xl font-semibold leading-none tabular-nums text-fg">{score}<span className="ml-1 font-sans text-sm font-normal text-muted">/100</span></span>
              <span className={`text-sm font-semibold ${tone.text}`}>{band}</span>
            </div>
            <div role="meter" aria-label="Overall morale" aria-valuemin={0} aria-valuemax={100} aria-valuenow={score} aria-valuetext={`Score ${score}/100 · ${band}`}
              className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10">
              <div className={`h-full rounded-full ${tone.bar}`} style={{ width: `${score}%` }} />
            </div>
          </div>
          <ul className="grid min-w-0 list-none gap-3 md:grid-cols-2" aria-label="Morale factors and reasons">
            {morale.reasons.map((reason, index) => {
              const factor = factors.find(({ match }) => match.test(reason));
              const signal = factor ? morale.components[factor.key] ?? 0 : 0;
              const color = signal <= -0.2 ? 'text-brick' : signal >= 0.2 ? 'text-sage' : 'text-fg';
              const separator = reason.indexOf(': ');
              const headline = separator >= 0 ? displayText(reason.slice(0, separator)) : null;
              const detail = displayText(separator >= 0 ? reason.slice(separator + 2) : reason);
              return (
                <li key={index} className="min-w-0 rounded-lg border border-line bg-white/[.025] p-4">
                  {factor && <p className="text-xs font-semibold uppercase tracking-wide text-muted">{factor.title}</p>}
                  {headline && <p className={`mt-2 text-sm font-semibold leading-snug ${color}`}>{headline}</p>}
                  <p className={`text-sm leading-relaxed text-soft ${headline || factor ? 'mt-1' : ''}`}>{headline ? detail.charAt(0).toUpperCase() + detail.slice(1) : detail}</p>
                </li>
              );
            })}
          </ul>
        </div>

        {!!morale.activePromises?.length && (
          <section className="rounded-lg border border-line bg-white/[.025] p-4">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Active Front Office Promises</h3>
            <ul className="mt-2 grid list-none gap-2" aria-label="Active promises">
              {morale.activePromises.map((pr) => (
                <li key={pr.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                  <span className="badge">{label(pr.type)}</span>
                  <span>{displayText(pr.description)}</span>
                  {pr.deadline && <span className="text-muted">Deadline: <time dateTime={pr.deadline}>{pr.deadline}</time></span>}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </Panel>
  );
}
