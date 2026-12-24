import { buildLeagueCalendar, minSalary, QO_RULE_ROOKIE_SCALE_Y4, qualifyingOfferAcceptanceViolations, type Contract, type QualifyingOfferEvidence } from '@nba/cba';
import { diffDays, isValidIsoDate } from '@nba/core';
import { capHold, contract, contractYear, freeAgent, inboxMessage, offerSheet, player, qualifyingOffer, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { seasonFinancials } from '../save/financials.js';
import { declinedContractsBy } from '../save/liveContractYears.js';
import { averageSalary, nextSeasonFinancials } from './financials.js';
import { birdClock, checkSigning, commitSigning, priorTwoWaySeasons, teamSigningState, type FaOffer } from './freeAgency.js';
import { askingSalary, buildMarketModel, marketSalary, offerValue, playerProfiles, type MarketModel } from './market.js';
import { offseasonContext } from './options.js';
import { isTwoWayQo, qoLedger, savedQoSupportsPrior, twoWaySlotMax } from './qualifyingOffers.js';
import { rankTwoWayRelease, waiveBeforeSeason } from './rosterTrim.js';
import { offseasonSettings, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { qualifyingOfferConventionDate } from './qoDeadline.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

/**
 * User-approved game convention (2026-11-07), NOT a CBA rule: the end of restricted free agency
 * is October 1 or the earlier final offseason day (calendar clarification approved 2026-11-17).
 * The sourced acceptance validator still rejects a later-than-October-1 signing. On the convention
 * boundary a still-held player with a supported tender and no signed offer
 * sheet who is still holding out accepts the one-year QO through this same path, with every
 * evidence and legality check applied. Like every accepted QO it carries the one-year trade
 * consent right (`QO_TRADE_VETO`). QO withdrawal does not exist.
 */
export const QO_SEASON_START_ACCEPT = 'User-approved game convention (2026-11-07), not a CBA rule; earlier final-offseason boundary approved 2026-11-17';

/**
 * User-ruled 2026-11-07; citation as given, not independently verified: League/NBPA CBA 2023-30
 * Art. VII Sec. 8(b), Consent to Trade — a player on a one-year contract who will hold Bird or
 * Early Bird rights at season end may veto trades during that league year. Applied to EVERY
 * accepted qualifying offer (the player's own acceptance and the October 1 convention alike) as
 * `player.implicitVetoUntil` = June 30 of the contract season, which the trade service enforces
 * as a consent requirement. Per the ruling, an acceptor whose end-of-season Bird level would be
 * Non-Bird is not skipped: the veto still applies and the response flags `vetoBirdLevel`.
 */
export const QO_TRADE_VETO = 'User-ruled (2026-11-07); citation as given, not independently verified: CBA 2023-30 Art. VII Sec. 8(b)';

export interface QoPlayerResponse {
  date: string;
  status: 'ACCEPTED' | 'HELD' | 'UNAVAILABLE';
  reason: string;
  /** Accepted under `QO_SEASON_START_ACCEPT` rather than the player's own economic choice. */
  convention?: boolean;
  /** Trade consent right granted on acceptance (`QO_TRADE_VETO`): its last day and the Bird level the player holds at that season's end. */
  vetoUntil?: string;
  vetoBirdLevel?: 'FULL_BIRD' | 'EARLY_BIRD' | 'NON_BIRD';
  ask?: number;
  value?: number;
  contractId?: string;
  /** On acceptance: the signed contract's type (TWO_WAY for a two-way tender) and the tender's amount rule. */
  contractType?: string;
  rule?: { id: string; label: string };
}

/** Calendar-only player choice, with no GM acceptance endpoint. A declined economic choice
 * leaves the tender available for a later day's existing easing ask. Missing evidence never
 * turns a restricted player into a UFA. The transaction also nests in calendar-day rollback. */
export function respondToQualifyingOffers(save: SaveHandle, model?: MarketModel): OffseasonEvent[] {
  return save.sqlite.transaction(() => {
    const ctx = offseasonContext(save);
    const { date, nextSeason: next, season: s } = ctx;
    const cal = buildLeagueCalendar(next);
    if (!ctx.seasonComplete || !isValidIsoDate(date) || date < cal.keyDates.moratoriumEnd || date > `${next}-10-01`) return [];
    if (!(offseasonSettings(save).qoHeld?.[next]?.length)) return [];
    const events: OffseasonEvent[] = [];
    const nsf = nextSeasonFinancials(save, next);
    const market = model ?? buildMarketModel(save, s);
    const seed = savedMetaColumns(save).saveSeed;
    const endedNext = declinedContractsBy(save, next);
    // The acceptance deadline; see QO_SEASON_START_ACCEPT.
    const lastDay = qualifyingOfferConventionDate(next);
    // Each player's response and its event are written in one batch (Item 10 perf: the settings
    // document is rewritten whole on every write). Only the player's own response and event keys are
    // read later in this loop, so deferring is invisible to it; the batch is flushed before any branch
    // that writes settings itself (a release or an acceptance), keeping the document's keys and order
    // exactly those of the former per-player writes.
    const pending: { k: string; response: QoPlayerResponse; event: OffseasonEvent }[] = [];
    const flush = () => {
      if (!pending.length) return;
      const batch = pending.splice(0);
      writeOffseasonSettings(save, current => {
        const responses = { ...current.qoPlayerResponses };
        const evs = { ...current.events };
        for (const b of batch) { responses[b.k] = b.response; evs[b.event.id] = b.event; }
        return { ...current, qoPlayerResponses: responses, events: evs };
      });
    };
    for (const pid of [...new Set(offseasonSettings(save).qoHeld?.[next] ?? [])].sort()) {
      const k = `${next}:${pid}`;
      const off = offseasonSettings(save);
      const previous = off.qoPlayerResponses?.[k];
      const eventId = `${s}:QO_PLAYER:${pid}:${date}`;
      // A restored save may already have today's HELD response from the old October-only rule.
      const conventionNowDue = date >= lastDay && previous?.status === 'HELD';
      if (previous?.status === 'ACCEPTED' || (!conventionNowDue && (previous?.date === date || off.events?.[eventId]))) continue;
      // A signed offer sheet binds the player until the prior team matches or lets it lapse.
      if (save.db.select().from(offerSheet).where(and(eq(offerSheet.playerId, pid), eq(offerSheet.status, 'PENDING'))).get()) continue;
      const entry = qoLedger(save)[k];
      const offer = entry?.offer;
      const prior = entry ? save.db.select().from(contract).where(eq(contract.id, entry.contractId)).get() : undefined;
      const p = save.db.select().from(player).where(eq(player.personId, pid)).get();
      const profile = playerProfiles(save, [pid], date).get(pid);
      const tender = off.events?.[`${s}:QO:${pid}`];
      const unavailable = (reason: string): QoPlayerResponse => ({ date, status: 'UNAVAILABLE', reason });
      let response: QoPlayerResponse;
      // The original saved tender event establishes execution; never reconstruct missing terms.
      // Primary STANDARD tenders need their signature evidence; GAME-rule tenders (user ruling 2026-11-07) their labelled rule.
      if (!entry?.tendered || entry.playerId !== pid || entry.season !== next || !prior || !savedQoSupportsPrior(offer, prior.type) || prior.terminatedDate ||
        prior.playerId !== pid || prior.teamId !== entry.teamId || !offer || offer.version !== 1 || offer.evidence?.contractId !== entry.contractId ||
        offer.evidence?.season !== next || entry.acceptedContractId || !offer.july1Terms || !offer.tenderTerms ||
        !offer.evidence.contractYearId ||
        ![offer.evidence.priorBase, offer.evidence.priorLikely, offer.evidence.priorUnlikely,
          offer.july1Terms.baseSalary, offer.july1Terms.likelyBonus, offer.july1Terms.unlikelyBonus,
          offer.tenderTerms.baseSalary, offer.tenderTerms.likelyBonus, offer.tenderTerms.unlikelyBonus]
          .every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0) ||
        offer.july1EffectiveOn !== `${next}-07-01` || !isValidIsoDate(entry.date) ||
        entry.date > `${next}-06-29` || entry.date < `${next}-01-01` || tender?.kind !== 'QO_TENDER' || tender.date !== entry.date ||
        !isDeepStrictEqual(tender.qualifyingOffer, offer)) {
        response = unavailable('The saved supported tender and exact July 1 terms cannot be established. Restricted rights remain held.');
      } else if (!p || p.retiredSeason !== null) {
        // No health guard (user ruling 2026-11-07, QO_INJURED_MAY_ACCEPT): a tendered QO is a binding
        // unilateral tender; an injured player keeps his right to accept it and his injury status.
        response = unavailable('The player record is missing or the player has retired. Restricted rights remain held.');
      } else if (!nsf || !seasonFinancials(save, s).ok || !profile || !Number.isFinite(profile.ovr) || !Number.isFinite(profile.potential) ||
        // A missing birth date (age null) never blocks a one-year QO: age only weighs multi-year value (A3 fix, 2026-11-08).
        (profile.age !== null && !Number.isFinite(profile.age)) || !Number.isInteger(profile.nextYos) || profile.nextYos !== offer.evidence.yos ||
        // A rookie finishing Year 4 carries 4 YOS into his QO season; only that rule allows more than 3.
        profile.nextYos < 0 || (profile.nextYos > 3 && offer.rule?.id !== QO_RULE_ROOKIE_SCALE_Y4) || !Number.isFinite(seed) ||
        !Number.isFinite(market.shareFor(profile.ovr!)) || market.shareFor(profile.ovr!) <= 0) {
        response = unavailable('Financial or player decision evidence is unavailable. Restricted rights remain held.');
      } else {
        const terms = offer.july1Terms;
        const qoShape: Contract = { id: `qo-accepted-${next}-${pid}`, playerId: pid, teamId: entry.teamId,
          type: 'QUALIFYING_OFFER_ACCEPTED', mechanism: 'NON_BIRD', years: [{ season: next, ...terms,
            guarantee: { type: 'FULL', amount: terms.baseSalary }, option: 'NONE' }] };
        // A two-way RFA's accepted QO is a one-year two-way contract in a two-way slot (user ruling
        // 2026-11-07, QO_TWO_WAY_ACCEPTS_TWO_WAY): same id, terms (QO_TWO_WAY_STANDARD_MINIMUM_V1) and
        // full protection; the tender's own acceptance rules are still checked against `qoShape`.
        const twoWay = isTwoWayQo(entry);
        const accepted: Contract = twoWay ? { ...qoShape, type: 'TWO_WAY', mechanism: 'TWO_WAY_SLOT' } : qoShape;
        const evidence: QualifyingOfferEvidence = { playerId: pid, teamId: entry.teamId, season: next, tenderedOn: entry.date,
          terms, withdrawn: false, accepted: false, knownDisability: false, teamConsentsToDisability: false };
        let st = { ...teamSigningState(save, entry.teamId, s), qualifyingOffer: evidence };
        const fa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, pid), eq(freeAgent.season, next))).get();
        // This lane owns the saved tender ledger. A separate schema QO record is an unsupported
        // competing authority (including withdrawal/extension evidence), never assumed available.
        const competingTender = fa && save.db.select().from(qualifyingOffer).where(eq(qualifyingOffer.freeAgentId, fa.id)).get();
        const active = save.db.select({ c: contract }).from(contract).innerJoin(contractYear, eq(contractYear.contractId, contract.id))
          .where(and(eq(contract.playerId, pid), eq(contractYear.season, next))).all().some(({ c }) => !c.terminatedDate && !endedNext.has(c.id));
        const roster = save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, pid)).get();
        const missingHeldBooks = (off.qoHeld?.[next] ?? []).some(other => other !== pid &&
          (!off.qualifyingOffers?.[`${next}:${other}`] || (off.qualifyingOffers[`${next}:${other}`]?.teamId === entry.teamId &&
          !save.db.select().from(capHold).where(and(eq(capHold.playerId, other), eq(capHold.teamId, entry.teamId),
            eq(capHold.season, next), eq(capHold.renounced, false))).all().some(h => Number.isFinite(h.amount) && h.amount >= 0))));
        const sp = { playerId: pid, yos: profile.nextYos, birdRights: birdClock(prior, s).level, priorSalary: offer.evidence.priorBase,
          ...waivedSigningEvidence(save, pid, next, date) };
        const validate = () => {
          const v = checkSigning(accepted, sp, st, nsf, averageSalary(save, s), date, twoWay ? priorTwoWaySeasons(save, pid, entry.teamId, next) : 0);
          if (twoWay) {
            v.violations.push(...qualifyingOfferAcceptanceViolations(qoShape, evidence, date));
            v.legal = v.violations.length === 0;
          }
          return v;
        };
        let validation = validate();
        const value = offerValue([terms.baseSalary], profile.age);
        const salary = marketSalary(market, profile, nsf.lf);
        const ask = askingSalary(seed, next, profile, salary, diffDays(cal.keyDates.moratoriumEnd, date), minSalary(profile.nextYos, nsf.lf));
        const conflict = competingTender || active || roster || fa?.signedContractId || (fa && (fa.type !== 'RFA' || fa.priorTeamId !== entry.teamId));
        // Acceptance-time two-way guard (user ruling 2026-11-07): only when the player would accept today
        // and the full two-way slots are the sole obstacle. A CPU team releases its lowest-rated
        // non-guaranteed two-way contract; the user team is never touched and gets a readable reason.
        let slotsFull: string | null = null;
        if (twoWay && !missingHeldBooks && !conflict && [ask, value, salary].every(Number.isFinite) && (value >= ask || date === lastDay)
          && !validation.legal && validation.violations.every(v => v.code === 'TWO_WAY_SLOTS_FULL')) {
          const max = twoWaySlotMax(next);
          const cand = entry.teamId === ctx.userTeamId ? null : rankTwoWayRelease(save, entry.teamId, next)[0];
          if (cand) {
            flush();
            waiveBeforeSeason(save, ctx, cand, `released to open a two-way slot for ${pid}'s accepted two-way qualifying offer (user ruling 2026-11-07)`);
            st = { ...teamSigningState(save, entry.teamId, s), qualifyingOffer: evidence };
            validation = validate();
          } else {
            slotsFull = entry.teamId === ctx.userTeamId
              ? `He accepts his two-way qualifying offer, but all ${max} of your two-way slots are full. Free a two-way slot (trade a two-way player) so the acceptance can be signed by ${lastDay}. Restricted rights remain held.`
              : `He accepts his two-way qualifying offer, but all ${max} of ${entry.teamId}'s two-way slots are full and none holds a non-guaranteed contract that can be released. Restricted rights remain held.`;
          }
        }
        if (missingHeldBooks) {
          response = unavailable('Saved cap-hold evidence for other restricted rights is unavailable. Restricted rights remain held.');
        } else if (conflict) {
          response = unavailable('The player is already contracted/rostered or the saved restricted rights conflict. Restricted rights remain held.');
        } else if (slotsFull) {
          response = unavailable(slotsFull);
        } else if (!validation.legal) {
          response = unavailable(`Acceptance cannot currently be signed: ${validation.violations.map(v => v.detail).join(' ')} Restricted rights remain held.`);
        } else if (![ask, value, salary].every(Number.isFinite)) {
          response = unavailable('Player decision values are unavailable. Restricted rights remain held.');
        } else if (value < ask && date < lastDay) {
          response = { date, status: 'HELD', ask, value, reason: `The player continues to hold out: ask $${ask}, saved one-year base value $${value}. Restricted rights remain held.` };
        } else {
          flush();
          if (!fa) save.db.insert(freeAgent).values({ id: `fa-${next}-${pid}`, playerId: pid, season: next, type: 'RFA',
            priorTeamId: entry.teamId, birdLevel: birdClock(prior, s).level }).run();
          const signing: FaOffer = { id: `qo-${next}-${pid}`, season: next, playerId: pid, teamId: entry.teamId, mechanism: twoWay ? 'TWO_WAY_SLOT' : 'NON_BIRD',
            salaries: [terms.baseSalary], raisePct: 0, status: 'ACCEPTED', createdDate: entry.date, decidedDate: date, explanation: null, contractId: accepted.id };
          commitSigning(save, nsf, signing, validation, date, accepted);
          const byConvention = value < ask;
          // QO_TRADE_VETO: every accepted QO, through June 30 of the contract season; never shortens a longer saved veto.
          const until = cal.keyDates.capYearEnd;
          const vetoBirdLevel = birdClock(prior, next).level;
          save.db.update(player).set({ implicitVetoUntil: p.implicitVetoUntil && p.implicitVetoUntil > until ? p.implicitVetoUntil : until }).where(eq(player.personId, pid)).run();
          const veto = ` He may not be traded without his consent through ${until} (${QO_TRADE_VETO})${vetoBirdLevel === 'NON_BIRD'
            ? '; note: he would not hold Bird or Early Bird rights at season end, and the veto is applied anyway under the ruling' : ''}.`;
          save.db.update(capHold).set({ renounced: true }).where(and(eq(capHold.playerId, pid), eq(capHold.season, next))).run();
          writeOffseasonSettings(save, current => ({ ...current, qoHeld: { ...current.qoHeld,
            [next]: (current.qoHeld?.[next] ?? []).filter(id => id !== pid) }, qualifyingOffers: { ...current.qualifyingOffers,
            [k]: { ...entry, acceptedContractId: accepted.id, acceptedDate: date } } }));
          const kind = twoWay ? `two-way qualifying offer, signed as a one-year two-way contract in a two-way slot (${offer.rule?.id ?? 'rule unrecorded'}; ${offer.rule?.label ?? ''}; user ruling 2026-11-07)` : 'July 1 qualifying offer';
          const injured = p.injuryStatus !== 'HEALTHY' ? ` He is ${p.injuryStatus.toLowerCase()} and keeps that status on the new contract (user ruling 2026-11-07).` : '';
          const provenance = { contractType: accepted.type, ...(offer.rule ? { rule: { id: offer.rule.id, label: offer.rule.label } } : {}) };
          response = byConvention
            ? { date, status: 'ACCEPTED', ask, value, contractId: accepted.id, convention: true, vetoUntil: until, vetoBirdLevel, ...provenance,
              reason: `Restricted free agency ended unsigned on ${date}: the player accepted the saved one-year fully guaranteed ${kind} from ${entry.teamId} (${QO_SEASON_START_ACCEPT}).${veto}${injured}` }
            : { date, status: 'ACCEPTED', ask, value, contractId: accepted.id, vetoUntil: until, vetoBirdLevel, ...provenance,
              reason: `The player accepted the saved one-year fully guaranteed ${kind} from ${entry.teamId}.${veto}${injured}` };
        }
      }
      // Preserve daily evaluations for replay/audit, but send only changed outcomes to the inbox.
      // A continuing holdout's reason changes daily with the easing ask; that is not a new outcome.
      const event: OffseasonEvent = { id: eventId, season: s, date, kind: `QO_${response.status}`, entityId: pid,
        summary: response.reason, ...(offer ? { qualifyingOffer: offer } : {}) };
      pending.push({ k, response, event });
      events.push(event);
      if (entry?.teamId === ctx.userTeamId && (previous?.status !== response.status || (response.status === 'UNAVAILABLE' && previous.reason !== response.reason))) {
        const receipt = conventionNowDue && previous?.date === date ? '-convention' : '';
        save.db.insert(inboxMessage).values({ id: `qo-player-${next}-${pid}-${date}${receipt}`, date, category: 'AGENT', from: `${profile?.name ?? pid}'s agent`,
          subject: `${profile?.name ?? pid}: qualifying offer ${response.status.toLowerCase()}`, body: response.reason, actions: [], read: false, resolved: false }).run();
      }
    }
    flush();
    return events;
  }).immediate();
}
import { waivedSigningEvidence } from '../roster/waivedEvidence.js';
