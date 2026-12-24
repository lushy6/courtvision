'use client';

import type { HistoricalOptionsDto, OffseasonReadiness } from '@nba/server/api';
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { recordHistoricalOptionAction, startNextSeasonAction } from '../../lib/offseason-actions';
import { TeamLogo } from '../media';

type Destination = { href: string; label: string } | { unavailable: string };

const DRAFT = { href: '/draft/room', label: 'Review draft and rookie rights' };
const CALENDAR = { href: '#offseason-calendar', label: 'Advance the offseason calendar' };
const BOOKS = { href: '#free-agency', label: 'Review offers and team books' };
/** Explicit server blocker codes. Unknown or unsupported checks never get a guessed action. */
const DESTINATIONS: Record<string, Destination> = {
  SEASON_NOT_COMPLETE: { href: '/', label: 'Continue the season' },
  DRAFT_INCOMPLETE: DRAFT, DRAFT_UNAVAILABLE: DRAFT, DRAFT_YEAR_MISMATCH: DRAFT,
  ROOKIE_CONTRACTS_PENDING: { href: '/draft/room?view=contracts', label: 'Review rookie contracts' },
  NEXT_SEASON_FINANCIALS_MISSING: CALENDAR, ROLLOVER_DATE_REQUIRED: CALENDAR,
  LEAGUE_OPTIONS_PENDING: CALENDAR, PLAYER_OPTION_PENDING: CALENDAR,
  TEAM_OPTION_PENDING: { href: '#your-options', label: 'Review contract decisions' },
  OPTION_DEADLINE_PASSED: { href: '#your-options', label: 'Review contract decisions' },
  OPTION_OUTCOME_NOT_RECORDED: { href: '#historical-options', label: 'Record historical outcome' },
  QUALIFYING_OFFER_PENDING: { href: '#qualifying-offers', label: 'Tender or decline' },
  OFFER_SHEET_MATCH_DECISION: { href: '#offer-sheets-incoming', label: 'Match or decline' },
  OFFERS_PENDING: BOOKS, OFFER_SHEETS_PENDING: BOOKS, ROSTER_OVER_OFFSEASON_MAX: BOOKS, ROSTER_NOT_SEASON_READY: BOOKS,
  ROSTER_CONTRACT_MISMATCH: BOOKS, HARD_CAP_EXCEEDED: BOOKS,
  QUALIFYING_OFFERS_UNAVAILABLE: { unavailable: 'Players may accept supported saved STANDARD qualifying offers or sign offer sheets from any team as the calendar advances; on October 1 an unsigned player accepts his qualifying offer (game convention). Unavailable: bonus offer sheets, sheets funded by exceptions other than the Non-Taxpayer MLE, and acceptance without required saved evidence.' },
  // Saved on an offseason calendar day as a GAME projection from the secondary-sourced, user-approved 2026-27 scale (not official).
  ROOKIE_SCALE_MISSING: { href: '#offseason-calendar', label: 'Advance the calendar to save the projected rookie scale (secondary-sourced, user-approved anchor; not official)' },
};
const TEAM_SCOPED = new Set(['ROSTER_OVER_OFFSEASON_MAX', 'ROSTER_NOT_SEASON_READY', 'HARD_CAP_EXCEEDED']);

export function blockerDestination(b: OffseasonReadiness['blockers'][number], userTeamId: string | null): Destination {
  if (TEAM_SCOPED.has(b.code) && b.entityId && b.entityId !== userTeamId) return { unavailable: "Another front office must resolve this; you cannot change another team's roster." };
  return DESTINATIONS[b.code] ?? { unavailable: 'No in-game action is available for this check.' };
}

type Blocker = OffseasonReadiness['blockers'][number];
/** Plain-language names for readiness checks; unknown codes fall back to a readable code. */
const FRIENDLY: Record<string, string> = {
  SEASON_NOT_COMPLETE: 'Finish the current season', DRAFT_INCOMPLETE: 'Complete the draft', DRAFT_UNAVAILABLE: 'Draft not available yet',
  ROOKIE_CONTRACTS_PENDING: 'First-round rookie contracts',
  DRAFT_YEAR_MISMATCH: 'Draft year does not match', NEXT_SEASON_FINANCIALS_MISSING: 'Next season’s cap figures', ROLLOVER_DATE_REQUIRED: 'Reach the day before training camp',
  ROOKIE_SCALE_MISSING: 'Rookie salary scale', LEAGUE_OPTIONS_PENDING: 'Other teams’ option decisions', TEAM_OPTION_PENDING: 'Your team options',
  PLAYER_OPTION_PENDING: 'Your players’ option decisions', OPTION_DEADLINE_PASSED: 'Missed option deadline', OPTION_OUTCOME_NOT_RECORDED: 'Historical option outcomes',
  QUALIFYING_OFFER_PENDING: 'Qualifying offers to decide', QUALIFYING_OFFERS_UNAVAILABLE: 'Qualifying offers (limited support)', OFFER_SHEET_MATCH_DECISION: 'Offer sheets to match or decline',
  OFFERS_PENDING: 'Pending free-agent offers', OFFER_SHEETS_PENDING: 'Pending offer sheets', ROSTER_OVER_OFFSEASON_MAX: 'Roster over the offseason limit',
  ROSTER_NOT_SEASON_READY: 'Rosters not ready for opening night', ROSTER_CONTRACT_MISMATCH: 'Roster spots without next-season contracts', HARD_CAP_EXCEEDED: 'Over the hard cap',
};
const title = (code: string) => FRIENDLY[code] ?? code.replaceAll('_', ' ').toLowerCase().replace(/^./, c => c.toUpperCase());

/** The offseason in the order a GM works through it. Unknown codes land in "League calendar". */
const STAGES: { id: string; label: string; codes: string[] }[] = [
  { id: 'season', label: 'Season', codes: ['SEASON_NOT_COMPLETE'] },
  { id: 'draft', label: 'Draft', codes: ['DRAFT_INCOMPLETE', 'DRAFT_UNAVAILABLE', 'DRAFT_YEAR_MISMATCH', 'ROOKIE_CONTRACTS_PENDING'] },
  { id: 'contracts', label: 'Contracts', codes: ['TEAM_OPTION_PENDING', 'PLAYER_OPTION_PENDING', 'OPTION_DEADLINE_PASSED', 'OPTION_OUTCOME_NOT_RECORDED',
    'QUALIFYING_OFFER_PENDING', 'QUALIFYING_OFFERS_UNAVAILABLE', 'OFFER_SHEET_MATCH_DECISION', 'OFFERS_PENDING', 'OFFER_SHEETS_PENDING'] },
  { id: 'rosters', label: 'Rosters', codes: ['ROSTER_OVER_OFFSEASON_MAX', 'ROSTER_NOT_SEASON_READY', 'ROSTER_CONTRACT_MISMATCH', 'HARD_CAP_EXCEEDED'] },
  { id: 'league', label: 'League calendar', codes: [] },
];
const stageOf = (code: string) => STAGES.find(st => st.codes.includes(code))?.id ?? 'league';

/** One row per code and destination, in server order, with checks you can act on before unresolvable ones. */
export function blockerGroups(blockers: Blocker[], userTeamId: string | null) {
  const groups = new Map<string, { key: string; code: string; action: Destination; items: Blocker[] }>();
  for (const b of blockers) {
    const action = blockerDestination(b, userTeamId);
    const key = `${b.code}|${'href' in action ? action.href : action.unavailable}`;
    const group = groups.get(key) ?? { key, code: b.code, action, items: [] };
    group.items.push(b);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  return [...all.filter(g => 'href' in g.action), ...all.filter(g => !('href' in g.action))];
}

export function ReadinessPanel({ readiness: r, userTeamId = null }: { readiness: OffseasonReadiness; userTeamId?: string | null }) {
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const groups = blockerGroups(r.blockers, userTeamId);
  const stages = STAGES.map(st => ({ ...st, groups: groups.filter(g => stageOf(g.code) === st.id) }));
  const clear = stages.filter(st => !st.groups.length).length;
  const next = `${r.nextSeason}-${String(r.nextSeason + 1).slice(2)}`;
  return <section className="panel" aria-labelledby="offseason-readiness">
    {/* Progress first: how many stages are done, then what is left, stage by stage. */}
    <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line px-5 py-4">
      <div>
        <h2 id="offseason-readiness" className="m-0 font-display text-2xl font-bold uppercase tracking-normal text-fg">Ready for {next}?</h2>
        <p className="m-0 mt-1 text-sm text-soft">{r.canStartNextSeason ? 'Draft, contract decisions, financial inputs, date and league rosters meet the next-season checks.' : 'Work through each stage below. Readiness is checked again when you confirm.'}</p>
      </div>
      <div className="min-w-[16rem] text-right">
        <span className={`badge ${r.canStartNextSeason ? 'positive' : 'warning'}`}>{r.canStartNextSeason ? 'Ready' : `${r.blockers.length} blocker${r.blockers.length === 1 ? '' : 's'}`}</span>
        <div className="mt-2 flex gap-1" role="img" aria-label={`${clear} of ${stages.length} stages clear`}>
          {stages.map(st => <span key={st.id} title={st.label} className={`h-1.5 flex-1 rounded-full ${st.groups.length ? 'bg-white/12' : 'bg-sage'}`} />)}
        </div>
        <p className="m-0 mt-1 text-[11px] text-muted">{clear} of {stages.length} stages clear</p>
      </div>
    </div>

    <ol className="m-0 list-none divide-y divide-[var(--line)] p-0">
      {stages.map((st, i) => {
        const count = st.groups.reduce((n, g) => n + g.items.length, 0);
        return <li key={st.id} className="px-5 py-3.5">
          <div className="flex items-center gap-3">
            <span aria-hidden="true" className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-bold ${count ? 'border border-white/20 text-soft' : 'bg-sage text-bg'}`}>{count ? i + 1 : '✓'}</span>
            <h3 className="m-0 flex-1 text-sm font-semibold normal-case tracking-normal text-fg">{st.label}</h3>
            <span className={`text-xs ${count ? 'text-ochre' : 'text-sage'}`}>{count ? `${count} to resolve` : 'Done'}</span>
          </div>
          {st.groups.length > 0 && <ul className="m-0 mt-2.5 list-none space-y-1.5 p-0 pl-9">{st.groups.map(g => {
            const [first, ...rest] = g.items;
            return <li key={g.key} className="rounded-[var(--radius-control)] bg-white/[.03] px-3 py-2.5">
              <div className="flex items-start gap-3">
                <span aria-hidden="true" className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${'href' in g.action ? 'bg-ochre' : 'bg-muted'}`} />
                <div className="min-w-0 flex-1">
                  <p className="m-0 text-sm font-semibold text-fg">{title(g.code)}{g.items.length > 1 && <span className="ml-2 rounded-full bg-white/[.08] px-1.5 font-mono text-[11px] font-normal tabular-nums text-soft">{g.items.length}</span>}</p>
                  <p className="m-0 mt-0.5 text-[13px] leading-snug text-muted">{first!.detail}</p>
                  {'unavailable' in g.action && <p className="m-0 mt-1 text-xs text-muted"><em>{g.action.unavailable}</em></p>}
                  {rest.length > 0 && <details className="mt-1.5 text-[13px] text-muted"><summary className="cursor-pointer text-soft">Show {rest.length} more</summary>
                    <ul className="m-0 mt-1.5 max-h-64 list-disc space-y-1 overflow-y-auto pl-4">{rest.map(b => <li key={`${b.code}-${b.entityId ?? ''}`}>{b.detail}</li>)}</ul></details>}
                </div>
                {'href' in g.action && <Link href={g.action.href} className="max-w-[16rem] shrink-0 rounded-[var(--radius-control)] border border-line-strong px-3 py-1.5 text-xs font-semibold text-fg hover:bg-white/[.06]">{g.action.label}</Link>}
              </div>
            </li>;
          })}</ul>}
        </li>;
      })}
    </ol>

    {(r.canStartNextSeason || message) && <div className="border-t border-line px-5 py-4">
      {r.canStartNextSeason && (confirm ? <div role="group" aria-label="Confirm next season">
        <p className="m-0 mb-3 text-sm text-soft">Start training camp for {r.nextSeason}? This saves annual development and the new schedule. Previous seasons remain in your save.</p>
        <button className="primary-button" disabled={pending} onClick={() => start(async () => {
          const result = await startNextSeasonAction(r.season);
          setMessage('error' in result ? result.error : 'Next season started.');
          setConfirm(false);
        })}>{pending ? 'Starting…' : 'Confirm start next season'}</button>{' '}
        <button disabled={pending} onClick={() => setConfirm(false)}>Cancel</button>
      </div> : <button className="primary-button" onClick={() => setConfirm(true)}>Start next season</button>)}
      <p aria-live="polite" className="m-0">{message}</p>
    </div>}
  </section>;
}

export function HistoricalOptions({ data, actorTeamId }: { data: HistoricalOptionsDto; actorTeamId: string | null }) {
  const [message, setMessage] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return <section className="panel" aria-labelledby="historical-options">
    <div className="panel-heading"><h2 id="historical-options">Historical option outcomes</h2><p>{data.options.length} records</p></div>
    <div className="px-5 pb-5">
      {!data.options.length ? <p className="text-sm text-muted">No missing historical option outcomes.</p> : <details className="group">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-[var(--radius-control)] border border-white/[.06] bg-white/[.03] px-4 py-3 text-sm text-soft hover:bg-white/[.05]">
        <span>{data.options.filter(o => !o.outcome).length} options from before this save have no recorded outcome. Review only if you want to set them.</span>
        <span className="flex-none text-xs text-muted group-open:hidden">Show list</span><span className="hidden flex-none text-xs text-muted group-open:inline">Hide list</span></summary>
      <p className="mt-3 text-xs text-muted">Record a sourced outcome or choose one for your franchise. The outcome is permanent and uses the imported salary terms.</p>
      <div className="mt-2 max-h-[24rem] overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-white/[.05]">
      {data.options.map(o => <details className="border-b border-white/[.04] px-3 py-2 last:border-b-0 [&[open]]:bg-white/[.02]" key={o.contractYearId}>
        <summary className="flex cursor-pointer list-none items-center gap-3 text-sm"><TeamLogo id={o.teamId} size={18} /><span className="min-w-0 flex-1 truncate text-fg">{o.playerName}</span><span className="text-xs text-muted">{o.teamId} · due {o.deadline}</span><span className={`rounded-full px-2 text-[10px] font-semibold uppercase leading-5 tracking-wider ${o.outcome ? 'bg-sage/15 text-sage' : 'bg-white/[.06] text-muted'}`}>{o.outcome ? 'Recorded' : 'Open'}</span></summary>
        <p>{o.reason ?? o.inputLabel}</p>
        {o.outcome && <p>{o.outcome.input.exercise ? 'Exercised' : 'Declined'} · {o.outcome.input.evidence.kind}</p>}
        {o.canRecord && actorTeamId && <form className="offseason-offer" onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const evidence = form.get('kind') === 'SOURCED_IMPORT'
            ? { kind: 'SOURCED_IMPORT' as const, sourceUrl: String(form.get('url')), excerpt: String(form.get('excerpt')), outcomeDate: String(form.get('date')) }
            : { kind: 'USER_RULING' as const, rationale: String(form.get('rationale')) };
          start(async () => {
            const result = await recordHistoricalOptionAction({ contractYearId: o.contractYearId, exercise: form.get('exercise') === 'true', actorTeamId,
              expectedState: o.expectedState, confirmation: true, evidence });
            setMessage('error' in result ? result.error : `${o.playerName}: historical outcome recorded.`);
          });
        }}>
          <label>Outcome<select name="exercise" required defaultValue=""><option value="" disabled>Choose outcome</option><option value="true">Exercised</option><option value="false">Declined</option></select></label>
          <label>Outcome source<select name="kind" required defaultValue=""><option value="" disabled>Choose a source</option><option value="USER_RULING">Simulation ruling</option><option value="SOURCED_IMPORT">Sourced import</option></select></label>
          <label>Ruling rationale<textarea name="rationale" maxLength={4000} /></label>
          <label>Source URL<input name="url" type="url" maxLength={4000} /></label>
          <label>Source excerpt<textarea name="excerpt" maxLength={4000} /></label>
          <label>Outcome date<input name="date" type="date" max={o.deadline} /></label>
          <label><input type="checkbox" required /> I confirm this explicit historical outcome and understand it will be locked.</label>
          <button type="submit" disabled={pending}>{pending ? 'Recording…' : 'Record historical outcome'}</button>
        </form>}
      </details>)}
      </div></details>}
      <p aria-live="polite" className="mt-2 text-sm">{message}</p>
    </div>
  </section>;
}
