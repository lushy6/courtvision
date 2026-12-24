import type { buildLeagueCalendar } from '@nba/cba';
import { addDays } from '@nba/core';
import { inboxMessage, lotteryResult, person, team, type SaveHandle } from '@nba/schema';
import { eq, inArray } from 'drizzle-orm';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { draftOrder } from './order.js';
import { draftClassState } from './service.js';

/** Calendar-owned media speculation from public draft order and rankings. */
export function publishDraftRumors(save: SaveHandle, season: number, date: string, dates: ReturnType<typeof buildLeagueCalendar>['keyDates']): void {
  if (date < dates.draftLottery || date > dates.draftNight1) return;
  const year = season + 1;
  const edition = date >= addDays(dates.draftNight1, -7) ? 'draft-week' : 'lottery';
  const id = `draft-rumor:${year}:${edition}`;
  const lotteryId = `draft-rumor:${year}:lottery`;
  save.sqlite.transaction(() => {
    const previous = save.db.select({ id: inboxMessage.id, actions: inboxMessage.actions }).from(inboxMessage)
      .where(inArray(inboxMessage.id, [id, lotteryId, `${lotteryId}:managed`])).all();
    if (previous.some(report => report.id === id)) return;
    if (!save.db.select({ season: lotteryResult.season }).from(lotteryResult).where(eq(lotteryResult.season, season)).get()) return;
    const { board, intact } = draftClassState(save, year);
    if (!intact || !board || board.date > date) return;

    const reported = new Set(previous.flatMap(report => report.actions.map(action => (action.payload as { pickId?: string } | undefined)?.pickId)));
    const order = draftOrder(save, year);
    const firstRound = order.filter(pick => pick.round === 1 && pick.number !== null);
    const picks = firstRound.flatMap(pick => pick.status === 'OPEN' && pick.number !== null
      && (edition === 'draft-week' || pick.number <= 14) && !reported.has(pick.pickId) ? [{ ...pick, number: pick.number }] : []);
    const lead = picks[0];
    if (!lead) return;
    const managedTeam = savedMetaColumns(save).userTeamId;
    const managed = picks.find(pick => pick.teamId === managedTeam && pick.pickId !== lead.pickId);
    const featured = managed && lead.teamId !== managedTeam ? [{ pick: lead, id }, { pick: managed, id: `${id}:managed` }] : [{ pick: lead, id }];

    const selected = new Set(order.flatMap(pick => pick.selectedPlayerId ? [pick.selectedPlayerId] : []));
    const ranked = board.entries.filter(entry => !selected.has(entry.prospectId))
      .sort((a, b) => a.rank - b.rank || a.prospectId.localeCompare(b.prospectId));
    for (const story of featured) {
      const { pick } = story;
      const madeBefore = firstRound.filter(slot => slot.status === 'MADE' && slot.number! < pick.number).length;
      const rankedProspect = ranked[pick.number - 1 - madeBefore];
      if (!rankedProspect) continue;
      const prospect = save.db.select({ first: person.firstName, last: person.lastName }).from(person).where(eq(person.id, rankedProspect.prospectId)).get();
      const owner = save.db.select({ city: team.city, name: team.name }).from(team).where(eq(team.id, pick.teamId)).get();
      if (!prospect || !owner) continue;
      const name = `${prospect.first} ${prospect.last}`.trim();
      const club = `${owner.city} ${owner.name}`.trim();
      save.db.insert(inboxMessage).values({ id: story.id, date, category: 'MEDIA', from: 'Draft Desk',
        subject: `Draft rumor: ${name} at No. ${pick.number}?`,
        body: `The Draft Desk projects ${name} as a possible pick for the ${club} at No. ${pick.number}. The public big board ranks ${name} No. ${rankedProspect.rank}.`,
        actions: [{ id: 'picks', label: 'Team picks', kind: 'DRAFT_RUMOR', payload: { teamId: pick.teamId, pickId: pick.pickId, draftYear: year } }],
        read: false, resolved: false }).onConflictDoNothing().run();
    }
  }).immediate();
}
