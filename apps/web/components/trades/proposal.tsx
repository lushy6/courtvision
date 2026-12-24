'use client';

import type { TeamPicksDto, TeamRosterDto, TeamSummaryDto, TradeCommitCommand, TradePreview, TradeProposalDto } from '@nba/server/api';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { money } from '../../lib/format';
import { commitCounterofferAction, saveCounterofferAction, validateCounterofferAction, commitTradeAction, loadTradeTeamAction, validateTradeAction } from '../../lib/trade-actions';
import type { TradeFailure } from '../../lib/trade-api';
import { cashInputError } from '../../lib/trade-input';
import { aiReason, capStatus, readableDetail, reasonHeadline, type TradeReason } from '../../lib/trade-text';
import { cbaBlockerHelp } from '../../lib/cba-blocker-help';
import { TeamPicker } from './team-picker';
import { PlayerPhoto, TeamLogo } from '../media';
import { TradeAnalysis } from './analysis';
import { ClaimModeOffer } from './review';
import { play } from '../../lib/sound';

type Leg = TradeProposalDto['assets'][number];
type Side = { roster: TeamRosterDto; picks: TeamPicksDto };
const MAX_TEAMS = 4;
const MAX_VISIBLE_TRADE_ISSUES = 4;

export function TradeBlockers({ preview, nameOf }: { preview: TradePreview; nameOf: (id: string) => string }) {
  const reasons: TradeReason[] = [...preview.validation.violations, ...preview.blockers];
  if (!reasons.length) return null;

  const pickTeams = [...new Set(reasons.flatMap(r => r.code === 'STEPIEN_VIOLATION' && r.teamId ? [nameOf(r.teamId)] : []))];
  const pickSummary = `${new Intl.ListFormat('en-US').format(pickTeams)} could go two drafts in a row without a first-round pick`;
  const items = reasons.map(r => {
    const teamId = r.teamId ?? (r.code === 'COUNTERPARTY_REJECTED' ? preview.acceptance?.teamId : undefined);
    const headline = r.code === 'COUNTERPARTY_REJECTED' && teamId ? `${nameOf(teamId)} turned the deal down` : reasonHeadline(r, nameOf);
    const reaction = r.code === 'COUNTERPARTY_REJECTED'
      ? (teamId ? preview.acceptances?.find(a => a.teamId === teamId) : undefined) ?? (preview.acceptance?.teamId === teamId ? preview.acceptance : undefined)
      : undefined;
    const details = reaction?.reasons.length ? reaction.reasons.map(aiReason) : [readableDetail(r.detail)];
    const isPickRule = r.code === 'STEPIEN_VIOLATION';
    const summary = isPickRule ? (r.teamId ? pickSummary : 'First-round pick eligibility could not be verified') : headline;
    return { summary, headline, remedy: cbaBlockerHelp(r), details: details.filter(detail => detail !== headline) };
  });
  const summaries = [...new Set(items.map(item => item.summary))];
  const more = summaries.length - MAX_VISIBLE_TRADE_ISSUES;
  const detailGroups = new Map<string, Set<string>>();
  for (const { headline, details } of items) {
    const group = detailGroups.get(headline) ?? new Set<string>();
    for (const detail of details) group.add(detail);
    detailGroups.set(headline, group);
  }

  return <>
    <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-fg">
      {summaries.slice(0, MAX_VISIBLE_TRADE_ISSUES).map(summary => {
        const remedy = items.find(item => item.summary === summary && item.remedy)?.remedy;
        return <li key={summary}><span className="line-clamp-2">{summary}</span>{remedy && <small className="block text-muted">{remedy}</small>}</li>;
      })}
    </ul>
    <details className="mt-3 text-sm text-soft">
      <summary className="cursor-pointer font-semibold">{more > 0 ? `View details (${more} more ${more === 1 ? 'issue' : 'issues'})` : 'View details'}</summary>
      <ul className="mt-2 space-y-2 border-l border-line pl-3">{[...detailGroups].map(([headline, details]) => <li key={headline} className="break-words">
        <span className="text-fg">{headline}</span>
        {[...details].map(detail => <span key={detail} className="block text-xs text-muted">{detail}</span>)}
      </li>)}</ul>
    </details>
  </>;
}

/**
 * Trade machine (2–4 teams). Each team column lists its players, picks and cash; selected assets carry a
 * destination ("Send to") once a third team joins. The server stays the only authority: Validate asks it
 * for the CBA verdict per team and, for two-team deals with the managed team, the counterparty's reaction.
 */
export function TradeProposal({ rosters, picks, allTeams = [], userTeamId = null, children, initialProposal, counteroffer, rights = [], returnToDraft = false }: {
  counteroffer?: import('@nba/server/api').CounterofferDto | undefined; rights?: import('@nba/server/api').TradeRightsInventoryDto['rights']; returnToDraft?: boolean;
  rosters: TeamRosterDto[]; picks: TeamPicksDto[]; allTeams?: TeamSummaryDto[]; userTeamId?: string | null; children?: ReactNode; initialProposal?: TradeProposalDto | undefined;
}) {
  const router = useRouter();
  const [board, setBoard] = useState<Side[]>(() => rosters.map((roster, i) => ({ roster, picks: picks[i] ?? { teamId: roster.team.id, owned: [], owedAway: [] } })));
  const [assets, setAssets] = useState<Leg[]>([...(initialProposal?.assets.filter(a => a.kind !== 'CASH') ?? [])]);
  const [cash, setCash] = useState<Record<string, { value: string; to: string }>>(() => Object.fromEntries((initialProposal?.assets ?? []).flatMap(a => a.kind === 'CASH' ? [[a.from, { value: String(a.amount), to: a.to }]] : [])));
  // Per-team asset tab, so picks and cash are one click away instead of below the whole roster.
  const [tabOf, setTabOf] = useState<Record<string, AssetTab>>({});
  const [preview, setPreview] = useState<TradePreview | null>(null);
  const [command, setCommand] = useState<TradeCommitCommand | null>(null);
  const [failure, setFailure] = useState<TradeFailure | null>(null);
  const [message, setMessage] = useState('');
  const [completed, setCompleted] = useState(false);
  const [pending, setPending] = useState(false);
  const [loadingTeam, setLoadingTeam] = useState(false);
  const busy = useRef(false);

  const [editingCounter, setEditingCounter] = useState(!counteroffer);
  const [draftStatus, setDraftStatus] = useState('');
  const draftWrite = useRef<Promise<unknown>>(Promise.resolve());
  const teams = board.map((b) => b.roster.team.id);
  const locked = pending || command !== null || !editingCounter;
  const nameOf = (id: string) => board.find((b) => b.roster.team.id === id)?.roster.team.name ?? allTeams.find((t) => t.id === id)?.name ?? id;
  const invalidCash = Object.values(cash).some((c) => cashInputError(c.value) !== null);
  const invalidate = () => { setPreview(null); setCommand(null); setFailure(null); setMessage(''); setCompleted(false); };
  const defaultTo = (from: string) => (userTeamId && from !== userTeamId && teams.includes(userTeamId) ? userTeamId : teams.find((t) => t !== from)!);

  const cashLegs = (next: Record<string, { value: string; to: string }>) => Object.entries(next)
    .filter(([, c]) => c.value && !cashInputError(c.value))
    .map(([from, c]) => ({ kind: 'CASH' as const, from, to: c.to, amount: Number(c.value) }));
  const draftJson = JSON.stringify({ teams, assets: [...assets, ...cashLegs(cash)] });
  useEffect(() => {
    if (!counteroffer || !editingCounter || command) return;
    setDraftStatus('Saving counteroffer...');
    const timer = setTimeout(() => {
      draftWrite.current = draftWrite.current.catch(() => undefined).then(async () => {
        const result = await saveCounterofferAction(counteroffer.offerId, JSON.parse(draftJson));
        setDraftStatus('error' in result ? result.error : 'Counteroffer draft saved.');
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [draftJson, counteroffer?.offerId, editingCounter, command]);
  const setLegs = (update: (old: Leg[]) => Leg[]) => { invalidate(); setAssets(update); };
  const isPlayer = (a: Leg, id: string) => a.kind === 'PLAYER' && a.playerId === id;
  const isPick = (a: Leg, id: string) => a.kind === 'PICK' && a.pickId === id;
  const togglePlayer = (from: string, playerId: string) => setLegs((old) => old.some((a) => isPlayer(a, playerId))
    ? old.filter((a) => !isPlayer(a, playerId)) : [...old, { kind: 'PLAYER', playerId, from, to: defaultTo(from) }]);
  // A pick is removed whatever its mode (outright or conditional claim): one leg per pick id.
  const togglePick = (from: string, pickId: string) => setLegs((old) => old.some((a) => isPick(a, pickId))
    ? old.filter((a) => !isPick(a, pickId)) : [...old, { kind: 'PICK', pickId, from, to: defaultTo(from) }]);
  const redirect = (match: (a: Leg) => boolean, to: string) => setLegs((old) => old.map((a) => (match(a) ? { ...a, to } : a)));
  // Only the mode changes; the server supplies and re-checks every term on the next validation.
  const assignClaim = (pickId: string) => setLegs((old) => old.map((a) => (a.kind === 'PICK' && a.pickId === pickId ? { ...a, assignment: 'CONDITIONAL_CLAIM' as const } : a)));
  const editCash = (from: string, patch: Partial<{ value: string; to: string }>) => {
    invalidate();
    setCash((old) => ({ ...old, [from]: { value: old[from]?.value ?? '', to: old[from]?.to ?? defaultTo(from), ...patch } }));
  };

  /** Adds a team, or replaces the team at `index`; that team's selections are cleared either way. */
  const loadTeam = async (teamId: string, index?: number) => {
    if (!teamId || teams.includes(teamId) || loadingTeam) return;
    setLoadingTeam(true);
    try {
      const side = await loadTradeTeamAction(teamId);
      if (!side) { setFailure({ error: `Could not load ${teamId}. Try again.`, code: 'TEAM_UNAVAILABLE', retrySameCommand: false, reasons: [] }); return; }
      const replaced = index === undefined ? null : teams[index]!;
      invalidate();
      if (replaced) dropTeamAssets(replaced);
      setBoard((old) => (index === undefined ? [...old, side] : old.map((s, i) => (i === index ? side : s))));
    } finally { setLoadingTeam(false); }
  };
  const dropTeamAssets = (id: string) => {
    setAssets((old) => old.filter((a) => a.from !== id && a.to !== id));
    setCash((old) => Object.fromEntries(Object.entries(old).filter(([from, c]) => from !== id && c.to !== id)));
  };
  const removeTeam = (id: string) => { invalidate(); dropTeamAssets(id); setBoard((old) => old.filter((s) => s.roster.team.id !== id)); };

  const proposal = (): TradeProposalDto => ({ teams, assets: [...assets, ...cashLegs(cash)] });
  const validate = async () => {
    if (busy.current || invalidCash) return;
    busy.current = true; setPending(true); invalidate();
    try {
      await draftWrite.current;
      const result = counteroffer ? await validateCounterofferAction(counteroffer.offerId, proposal()) : await validateTradeAction(proposal());
      if ('error' in result) { setFailure(result); play('error'); } else { setPreview(result.data); play(result.data.committable ? 'success' : 'error'); }
    } catch { setFailure({ error: 'Validation could not be read. Try again.', code: 'CONNECTION_ERROR', retrySameCommand: false, reasons: [] }); }
    finally { busy.current = false; setPending(false); }
  };
  const commit = async () => {
    if (busy.current || (!command && !preview?.committable)) return;
    busy.current = true; setPending(true); setFailure(null);
    let attempted = false;
    try {
      if (!command && !preview?.committable) return;
      const next = command ?? { proposal: proposal(), expectedVersion: preview!.version, idempotencyKey: crypto.randomUUID() };
      setCommand(next);
      attempted = true;
      const result = counteroffer ? await commitCounterofferAction(counteroffer.offerId, next) : await commitTradeAction(next);
      if ('error' in result) {
        setFailure(result); play('error');
        if (!result.retrySameCommand) { setCommand(null); setPreview(null); }
      } else {
        play('commit'); setCompleted(true);
        setMessage(result.data.applied ? 'Trade completed. Rosters, cap sheets and history are updated.' : 'This trade was already completed; its receipt was recovered.');
        setPreview(null); setCommand(null); setAssets([]); setCash({}); router.refresh();
      }
    } catch {
      if (!attempted) setCommand(null);
      setFailure({ error: attempted ? 'Commit outcome is unknown. Retry the same command to recover its receipt.' : 'Could not prepare a request ID. No commit was sent. Use a secure local browser context and try again.',
        code: attempted ? 'CONNECTION_ERROR' : 'CLIENT_COMMAND_ERROR', retrySameCommand: attempted, reasons: [] });
    }
    finally { busy.current = false; setPending(false); }
  };

  const allLegs = [...assets, ...cashLegs(cash)];
  const capHitOf = (playerId: string) => board.flatMap((b) => b.roster.players).find((p) => p.id === playerId)?.capHit ?? 0;
  const flows = (id: string) => {
    const out = assets.filter((a) => a.kind === 'PLAYER' && a.from === id);
    const inc = assets.filter((a) => a.kind === 'PLAYER' && a.to === id);
    const sum = (legs: Leg[]) => legs.reduce((s, a) => s + (a.kind === 'PLAYER' ? capHitOf(a.playerId) : 0), 0);
    return { outgoing: sum(out), incoming: sum(inc), rosterDelta: inc.length - out.length };
  };
  const addable = allTeams.filter((t) => !teams.includes(t.id));
  const assetName = (assetId: string) => {
    const player = board.flatMap((b) => b.roster.players).find((p) => p.id === assetId);
    if (player) return player.name;
    const right = rights.find(r => r.playerId === assetId);
    if (right) return right.name;
    const pick = board.flatMap((b) => b.picks.owned).find((p) => p.id === assetId);
    return pick ? `${pick.draftYear} ${pick.round === 1 ? "1st" : "2nd"}-round pick (${pick.originalOwnerId})` : assetId;
  };

  return <div className="space-y-4">
    {children}
    {returnToDraft && <Link className="inline-block broadcast-link" href="/draft/room">{completed ? 'Return to Draft Room' : 'Cancel trade and return to Draft Room'}</Link>}
    {counteroffer && <section className="panel" aria-label="Counteroffer comparison"><div className="lottery-copy">
      <h2>Trade review / counteroffer</h2>
      <p>The original offer stays unchanged. Edited terms require fresh legality and acceptance checks from every CPU participant.</p>
      {!editingCounter && <button type="button" disabled={counteroffer.originalStatus !== 'PROPOSED'} onClick={() => setEditingCounter(true)}>Counteroffer</button>}
      <div className="grid gap-4 md:grid-cols-2">{[{ label: 'Original offer', value: counteroffer.original.assets }, { label: 'Your counteroffer', value: allLegs }].map(side => <div key={side.label}><h3>{side.label}</h3><ul>{side.value.map((a, i) => <li key={i}>{a.from} to {a.to}: {a.kind === 'CASH' ? money(a.amount) : assetName(a.kind === 'PICK' ? a.pickId : a.playerId)}{a.kind === 'DRAFT_RIGHTS' ? ' (unsigned rights)' : ''}</li>)}</ul></div>)}</div>
      <p role="status">{draftStatus}</p>{editingCounter && <button type="button" disabled={pending || command !== null || !allLegs.length} onClick={async () => { await draftWrite.current; const result = await saveCounterofferAction(counteroffer.offerId, proposal()); setDraftStatus('error' in result ? result.error : 'Counteroffer draft saved.'); }}>Save counteroffer draft</button>}
    </div></section>}

    {/* Verdict: one plain answer first, the reasons after it. */}
    {(preview || failure || message) && <section role="status" aria-live="polite"
      className={`rounded-[var(--radius-panel)] border px-5 py-4 ${message || preview?.committable ? 'border-sage/40 bg-sage/10' : 'border-brick/40 bg-brick/10'}`}>
      {message ? <p className="font-display text-2xl font-bold uppercase text-sage">{message}</p>
        : failure ? <>
          <p className="font-display text-2xl font-bold uppercase text-brick">Could not check this trade</p>
          <p className="mt-1 text-sm text-soft">{readableDetail(failure.error)}</p>
          {failure.reasons.length > 0 && <details className="mt-2 text-sm text-soft"><summary className="cursor-pointer font-semibold">View details</summary>
            <ul className="mt-2 list-disc pl-5">{failure.reasons.map((r, i) => <li key={i}>{readableDetail(r)}</li>)}</ul>
          </details>}
          <p className="mt-2 text-xs text-muted">{failure.retrySameCommand ? 'Keep this page open and retry the exact command. Editing is locked until the outcome is resolved.' : 'Adjust the deal and check it again.'}</p>
          {failure.retrySameCommand && command && <button type="button" className="primary-button mt-3" disabled={pending} onClick={commit}>Retry same commit</button>}
        </>
        : preview && <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className={`font-display text-2xl font-bold uppercase ${preview.committable ? 'text-sage' : 'text-brick'}`}>{preview.committable ? 'Trade works' : 'Trade blocked'}</p>
            <TradeBlockers preview={preview} nameOf={nameOf} />
            {preview.committable && <p className="mt-1 text-sm text-soft">Every team passes the salary, apron, hard-cap and roster rules{preview.acceptance ? `, and ${nameOf(preview.acceptance.teamId)} would accept` : ''}.</p>}
          </div>
          {preview.committable && <div className="text-right">
            <button type="button" data-sound="none" className="primary-button" disabled={pending} onClick={commit}>{pending ? 'Executing…' : 'Execute trade'}</button>
            <p className="mt-1.5 max-w-xs text-[11px] text-muted">Writes the trade to your save permanently. Player moves reset standing rotations to automatic.</p>
          </div>}
        </div>}
    </section>}

    {preview && command === null && <ClaimModeOffer preview={preview} assets={assets} onAssign={assignClaim} />}

    {/* The board: one column per team; teams 3–4 join from the toolbar button so a 2-team deal uses the full width. */}
    <fieldset id="trade-board" disabled={locked} className="m-0 min-w-0 border-0 p-0"><legend className="sr-only">Trade board</legend>
      <div className="mb-2 flex items-center justify-between gap-3">
        <p className="text-xs text-muted">{board.length} of {MAX_TEAMS} teams{board.length > 2 ? ' · pick where each asset goes with “Send to”' : ''}</p>
        {board.length < MAX_TEAMS && <TeamPicker teams={addable} disabled={loadingTeam || locked} label="Add a team to the trade" onPick={(next) => void loadTeam(next)}
          trigger={<span className="inline-flex items-center gap-1.5 rounded-[var(--radius-control)] border border-dashed border-white/25 px-3 py-1.5 text-sm text-soft transition-colors hover:bg-white/[.04] hover:text-fg">
            <span aria-hidden="true">+</span>{loadingTeam ? 'Loading…' : `Add team (up to ${MAX_TEAMS})`}
          </span>} />}
      </div>
      <div className="trade-board" style={{ "--trade-teams": board.length } as React.CSSProperties}>
        {board.map((side, index) => {
          const t = side.roster.team; const id = t.id; const mine = id === userTeamId;
          const f = flows(id); const after = preview?.validation.teams[id];
          const status = after ? capStatus(after.statusAfter) : null;
          const reaction = preview?.acceptances?.find(a => a.teamId === id) ?? (preview?.acceptance && preview.acceptance.teamId === id ? preview.acceptance : null);
          const others = teams.filter((x) => x !== id);
          const multi = board.length > 2;
          const c = cash[id]; const cashError = cashInputError(c?.value ?? '');
          return <section key={id} aria-label={`${t.city} ${t.name}`} className="trade-team-panel glass">
            <header className="flex min-h-[3.75rem] items-center gap-2.5 border-b border-line px-3 py-2.5">
              {mine ? <>
                <TeamLogo id={id} size={30} />
                <div className="min-w-0 flex-1">
                  <p className="m-0 truncate font-display text-lg font-bold uppercase leading-tight text-fg">{t.name} <span className="ml-1 rounded bg-fg px-1 align-middle font-sans text-[10px] text-bg">YOU</span></p>
                  <p className="m-0 truncate text-[11px] text-muted">{t.city}</p>
                </div>
              </> : <TeamPicker teams={addable} disabled={loadingTeam} label={`Swap ${t.name} for another team`} onPick={(next) => void loadTeam(next, index)}
                trigger={<span className="group flex items-center gap-2.5">
                  <TeamLogo id={id} size={30} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-display text-lg font-bold uppercase leading-tight text-fg">{t.name}</span>
                    <span className="block truncate text-[11px] text-muted group-hover:text-soft">{t.city} · change team</span>
                  </span>
                  <svg aria-hidden="true" viewBox="0 0 12 12" className="h-3 w-3 shrink-0 text-muted group-hover:text-fg"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
                </span>} />}
              {!mine && board.length > 2 && <button type="button" onClick={() => removeTeam(id)} aria-label={`Remove ${t.name} from the trade`} className="grid h-7 w-7 min-h-0 place-items-center p-0 text-muted hover:text-fg">×</button>}
            </header>

            {/* Money in/out, cap status after and roster change: the four numbers a GM checks first. */}
            <dl className="m-0 grid grid-cols-2 gap-x-3 gap-y-1.5 border-b border-line px-3 py-2.5 text-xs [&_dd]:m-0 [&_dd]:font-sans [&_dd]:text-[13px] [&_dd]:font-semibold [&_dd]:normal-case [&_dd]:tracking-normal [&_dt]:text-[11px]">
              <div><dt className="text-muted">Sends</dt><dd className="font-mono tabular-nums text-fg">{money(after?.outgoing ?? f.outgoing)}</dd></div>
              <div><dt className="text-muted">Takes back</dt><dd className="font-mono tabular-nums text-fg">{money(after?.incoming ?? f.incoming)}</dd></div>
              <div><dt className="text-muted">After trade</dt><dd className={`truncate ${status?.tone === 'bad' ? 'text-brick' : status?.tone === 'warn' ? 'text-ochre' : status?.tone === 'good' ? 'text-sage' : 'text-soft'}`}>
                {after ? <>{money(after.postSalary)} · {status!.label}</> : <span className="text-muted">Check to see</span>}</dd></div>
              <div><dt className="text-muted">Roster</dt><dd className={`font-mono tabular-nums ${t.rosterCount + f.rosterDelta > 15 ? 'text-ochre' : 'text-fg'}`}>{t.rosterCount + f.rosterDelta}/15{f.rosterDelta !== 0 && <span className="text-muted"> ({f.rosterDelta > 0 ? '+' : ''}{f.rosterDelta})</span>}</dd></div>
            </dl>

            {mine ? <p className="border-b border-line px-3 py-2 text-[11px] text-muted">Your front office · pick what you send</p> : <AiReaction reaction={reaction} checked={!!preview} multi={multi} />}

            <AssetTabs value={tabOf[id] ?? 'players'} onChange={(v) => setTabOf((m) => ({ ...m, [id]: v }))} teamName={t.name}
              counts={{
                players: [side.roster.players.length, assets.filter((a) => side.roster.players.some((p) => isPlayer(a, p.id))).length],
                picks: [side.picks.owned.length, assets.filter((a) => side.picks.owned.some((p) => isPick(a, p.id))).length],
                cash: [null, (c?.value ?? '') !== '' ? 1 : 0],
              }} />
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2 py-2.5">
              {(tabOf[id] ?? 'players') === 'players' && <AssetGroup title="Players" empty="No roster players.">
                {side.roster.players.map((p) => {
                  const leg = assets.find((a) => isPlayer(a, p.id));
                  return <AssetRow key={p.id} selected={!!leg} onToggle={() => togglePlayer(id, p.id)} label={p.name}
                    media={<PlayerPhoto id={p.id} name={p.name} size={30} />}
                    sub={`${p.positions.join('/')} · ${p.overall ?? '—'} OVR`} value={money(p.capHit)} valueSub={`${p.yearsLeft} yr${p.yearsLeft === 1 ? '' : 's'}`}
                    destination={leg && multi ? <SendTo value={leg.to} options={others} nameOf={nameOf} onChange={(to) => redirect((a) => isPlayer(a, p.id), to)} /> : null} />;
                })}
              </AssetGroup>}
              {(tabOf[id] ?? 'players') === 'players' && <AssetGroup title="Unsigned draft rights" empty="No unsigned rights.">
                {rights.filter(r => r.owner === id).map(r => {
                  const leg = assets.find(a => a.kind === 'DRAFT_RIGHTS' && a.playerId === r.playerId);
                  return <AssetRow key={r.playerId} selected={!!leg} disabled={r.capHold === null} onToggle={() => setLegs(old => leg ? old.filter(a => a !== leg) : [...old, { kind: 'DRAFT_RIGHTS', playerId: r.playerId, from: id, to: defaultTo(id) }])}
                    label={r.name} media={<span aria-hidden="true">DR</span>} sub={`${r.year} - round ${r.round}, pick ${r.number ?? '?'} - drafted by ${r.draftedBy ?? '?'}`} value="$0 matching" valueSub={r.capHold === null ? 'Hold unavailable' : `${money(r.capHold)} rookie hold`}
                    destination={leg && multi ? <SendTo value={leg.to} options={others} nameOf={nameOf} onChange={to => redirect(a => a.kind === 'DRAFT_RIGHTS' && a.playerId === r.playerId, to)} /> : null} />;
                })}
              </AssetGroup>}
              {tabOf[id] === 'picks' && <AssetGroup title="Draft picks" empty="No owned picks.">
                {[...side.picks.owned].sort((a, b) => a.round - b.round || a.draftYear - b.draftYear).map((p) => {
                  const leg = assets.find((a) => isPick(a, p.id));
                  const blocked = p.frozen || p.lockedToEnd;
                  return <AssetRow key={p.id} selected={!!leg} disabled={blocked} onToggle={() => togglePick(id, p.id)}
                    label={`${p.draftYear} ${p.round === 1 ? '1st' : '2nd'}${p.originalOwnerId !== id ? ` (${p.originalOwnerId})` : ''}`}
                    media={<span className="flex items-center gap-1.5"><RoundBadge round={p.round} /><TeamLogo id={p.originalOwnerId} size={22} /></span>}
                    sub={blocked ? (p.lockedToEnd ? 'Locked to #30 · not tradable' : 'Frozen · not tradable') : p.protection ?? 'Unprotected'}
                    destination={leg && multi ? <SendTo value={leg.to} options={others} nameOf={nameOf} onChange={(to) => redirect((a) => isPick(a, p.id), to)} /> : null} />;
                })}
              </AssetGroup>}
              {tabOf[id] === 'cash' && <div className="px-1">
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted">Cash</h4>
                <div className="flex items-center gap-2">
                  <input type="text" inputMode="numeric" placeholder="0" aria-label={`Cash from ${t.name} (USD)`} aria-invalid={!!cashError}
                    value={c?.value ?? ''} onChange={(e) => editCash(id, { value: e.target.value })} className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-line bg-white/[.04] px-2 py-1 text-sm" />
                  {multi && (c?.value ?? '') !== '' && <SendTo value={c?.to ?? defaultTo(id)} options={others} nameOf={nameOf} onChange={(to) => editCash(id, { to })} />}
                </div>
                {cashError && <p className="mt-1 text-xs text-brick">{cashError}</p>}
              </div>}
            </div>
          </section>;
        })}

      </div>
    </fieldset>

    <div className="trade-board-actions">
      <p className="text-sm text-muted">{allLegs.length ? `${allLegs.length} asset${allLegs.length === 1 ? '' : 's'} selected` : 'Click players, picks or add cash to build the deal.'}</p>
      <div className="flex gap-2">
        {allLegs.length > 0 && <button type="button" disabled={locked} onClick={() => { setLegs(() => []); setCash({}); }}>Clear</button>}
        <button type="button" data-sound="check" className="primary-button" disabled={locked || invalidCash || !allLegs.length} onClick={validate}>{pending ? 'Checking…' : 'Check trade'}</button>
      </div>
    </div>

    {/* Raw evaluator and cap-sheet diagnostics stay one click away, closed by default. */}
    {preview && <details className="rounded-[var(--radius-panel)] border border-line px-4 py-3">
      <summary className="cursor-pointer text-sm font-semibold text-soft">Front-office analysis</summary>
      <div className="mt-3"><TradeAnalysis preview={preview} nameOf={nameOf} assetName={assetName} /></div>
    </details>}

    <details className="rounded-[var(--radius-panel)] border border-line px-4 py-3 text-sm text-muted">
      <summary className="cursor-pointer text-soft">How trades are checked</summary>
      <div className="mt-2 space-y-2">
        <p>Select directed assets for diagnostic validation; cash uses whole dollars. Protected picks cannot move outright. When validation finds that a protected first is a supported single-year conditional claim, it offers to transfer the whole claim with its recorded terms; other conditional picks, swaps and unsupported special salary inputs remain blocked by the server. Unsigned draft rights carry rookie cap holds and no matching salary.</p>
        <p>New saves with usable prior-season public stats and BPM can support trade acceptance. Older saves without that historical evidence remain unavailable unless usable current-season evidence is present. In-season stats accumulation remains separate work; current-season evidence takes precedence when present. Confirming a proposal cannot supply acceptance. The evaluator checks each CPU participant using its own incoming and outgoing assets; unavailable valuation evidence blocks execution. Players requiring no-trade-clause or implicit-veto consent remain unavailable until an authoritative consent workflow exists.</p>
        <p>3- and 4-team deals get the full salary, apron, hard-cap and roster check for every team. Execution requires every CPU participant to accept its incoming and outgoing assets.</p>
      </div>
    </details>
  </div>;
}

type AssetTab = 'players' | 'picks' | 'cash';
const TAB_LABEL: Record<AssetTab, string> = { players: 'Players', picks: 'Picks', cash: 'Cash' };

/** Players / Picks / Cash switch for one team column; shows owned count and how many are in the deal. */
function AssetTabs({ value, onChange, counts, teamName }: {
  value: AssetTab; onChange: (v: AssetTab) => void; counts: Record<AssetTab, [number | null, number]>; teamName: string;
}) {
  return <div role="tablist" aria-label={`${teamName} assets`} className="flex gap-1 border-b border-line px-2 py-1.5">
    {(Object.keys(TAB_LABEL) as AssetTab[]).map((k) => {
      const [total, picked] = counts[k];
      const on = value === k;
      return <button key={k} type="button" role="tab" aria-selected={on} onClick={() => onChange(k)}
        className={`flex min-h-0 flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-control)] border-0 px-2 py-1 text-xs font-semibold transition-colors ${on ? 'bg-white/[.10] text-fg' : 'bg-transparent text-muted hover:bg-white/[.05] hover:text-soft'}`}>
        {TAB_LABEL[k]}
        {total !== null && <span className="font-mono text-[10px] tabular-nums text-faint">{total}</span>}
        {picked > 0 && <span className="grid h-4 min-w-4 place-items-center rounded-full bg-fg px-1 font-mono text-[10px] tabular-nums text-bg" aria-label={`${picked} selected`}>{picked}</span>}
      </button>;
    })}
  </div>;
}

/** 1st-rounders in ochre (gold), 2nd-rounders in steel, so the two read apart at a glance. */
function RoundBadge({ round }: { round: number }) {
  const first = round === 1;
  return <span className={`grid h-5 w-7 place-items-center rounded font-mono text-[10px] font-bold ${first ? 'bg-ochre/20 text-ochre ring-1 ring-ochre/40' : 'bg-steel/15 text-steel ring-1 ring-steel/30'}`}>
    {first ? '1st' : '2nd'}
  </span>;
}

function AssetGroup({ title, empty, children }: { title: string; empty: string; children: ReactNode[] }) {
  return <div>
    <h4 className="mb-1 px-1 text-[11px] font-semibold uppercase tracking-wider text-muted">{title}</h4>
    {children.length ? <ul className="space-y-0.5">{children}</ul> : <p className="px-1 text-xs text-muted">{empty}</p>}
  </div>;
}

function AssetRow({ selected, disabled, onToggle, label, sub, media, value, valueSub, destination }: {
  selected: boolean; disabled?: boolean; onToggle: () => void; label: string; sub: string; media: ReactNode; value?: string; valueSub?: string; destination: ReactNode;
}) {
  return <li className={`trade-board-asset rounded-[var(--radius-control)] transition-colors ${selected ? 'bg-white/[.09] ring-1 ring-fg/70' : ''}`}>
    <button type="button" aria-pressed={selected} data-sound={selected ? 'deselect' : 'select'} disabled={disabled} onClick={onToggle}
      className="flex w-full min-h-0 items-center gap-2.5 rounded-[var(--radius-control)] border-0 bg-transparent px-2 py-1.5 text-left font-normal hover:bg-white/[.05] disabled:cursor-not-allowed disabled:opacity-45">
      <span className="shrink-0">{media}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-fg">{label}</span>
        <span className="block truncate text-[11px] text-muted">{sub}</span>
      </span>
      {value && <span className="text-right"><span className="block font-mono text-xs tabular-nums text-fg">{value}</span>{valueSub && <span className="block text-[10px] text-muted">{valueSub}</span>}</span>}
      <span aria-hidden="true" className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border text-[10px] ${selected ? 'border-fg bg-fg text-bg' : 'border-line-strong'}`}>{selected ? '✓' : ''}</span>
    </button>
    {destination && <div className="px-2 pb-1.5">{destination}</div>}
  </li>;
}

function SendTo({ value, options, nameOf, onChange }: { value: string; options: string[]; nameOf: (id: string) => string; onChange: (to: string) => void }) {
  return <label className="flex items-center gap-1.5 text-[11px] text-muted">Send to
    <select value={value} onChange={(e) => onChange(e.target.value)} className="min-w-0 flex-1 py-0.5 text-xs">
      {options.map((o) => <option key={o} value={o}>{nameOf(o)}</option>)}
    </select>
  </label>;
}

/** Counterparty read from the server's evaluator: a value meter with the team's required edge marked. */
function AiReaction({ reaction, checked, multi }: { reaction: TradePreview['acceptance'] | null; checked: boolean; multi: boolean }) {
  if (!reaction) return <p className="border-b border-line px-3 py-2 text-[11px] text-muted">
    {!checked ? 'Check the trade to see how they react.' : 'No reaction available for this deal.'}
  </p>;
  const scale = Math.max(Math.abs(reaction.utility), Math.abs(reaction.minimumEdge) * 3, 1);
  const at = (v: number) => `${Math.min(100, Math.max(0, 50 + (50 * v) / scale))}%`;
  return <div className="border-b border-line px-3 py-2">
    <div className="flex items-baseline justify-between text-xs">
      <span className={`font-semibold ${reaction.accepted ? 'text-sage' : 'text-brick'}`}>{reaction.accepted ? 'Would accept' : 'Would reject'}</span>
      <span className="font-mono tabular-nums text-soft">{reaction.utility >= 0 ? '+' : '−'}{money(Math.abs(reaction.utility))} value</span>
    </div>
    <div className="relative mt-1.5 h-1.5 rounded-full bg-white/10" role="meter" aria-valuemin={-scale} aria-valuemax={scale} aria-valuenow={reaction.utility} aria-label="Value of the deal to this team">
      <span className={`absolute inset-y-0 left-1/2 rounded-full ${reaction.utility >= 0 ? (reaction.accepted ? 'bg-sage' : 'bg-ochre') : 'bg-brick'}`}
        style={reaction.utility >= 0 ? { width: `calc(${at(reaction.utility)} - 50%)` } : { left: at(reaction.utility), width: `calc(50% - ${at(reaction.utility)})` }} />
      <span aria-hidden="true" className="absolute -top-0.5 h-2.5 w-px bg-fg" style={{ left: at(reaction.minimumEdge) }} title="Value they need" />
    </div>
    <p className="mt-1 text-[10px] text-muted">Needs {money(reaction.minimumEdge)} · {reaction.direction.toLowerCase()} mode</p>
  </div>;
}
