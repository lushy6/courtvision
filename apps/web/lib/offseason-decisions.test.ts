import { describe, expect, it } from 'vitest';
import { offseasonDecisions, type DecisionInputs } from './offseason-decisions';

const input = (): DecisionInputs => ({ date: '2027-06-29', userTeamId: 'BOS', userOptions: [], qualifyingOffers: [], freeAgency: { incomingOfferSheets: [], held: [] } });
describe('offseason decision center', () => {
  it('keeps player-owned decisions read-only and omits resolved options', () => {
    const data = input();
    data.userOptions = [
      { contractYearId: 'team:year', playerId: 'team:year-player', playerName: 'Team Choice', optionType: 'TEAM', deadline: '2027-06-30', decider: 'USER', status: 'PENDING', actionable: true, note: null },
      { contractYearId: 'player', playerId: 'player-player', playerName: 'Player Choice', optionType: 'PLAYER', deadline: '2027-06-29', decider: 'PLAYER', status: 'PENDING', actionable: false, note: 'Player decides.' },
      { contractYearId: 'done', playerId: 'done-player', playerName: 'Done', optionType: 'TEAM', deadline: '2027-06-30', decider: 'USER', status: 'EXERCISED', actionable: false, note: null },
    ];
    const view = offseasonDecisions(data, []);
    expect(view.cards).toHaveLength(2);
    expect(view.cards[0]).toMatchObject({ title: 'Player Choice', status: 'WAITING', detail: 'Player decides.' });
    expect(view.cards[1]).toMatchObject({ status: 'ACTION', href: '/offseason#option-team%3Ayear' });
    expect(view.attentionCount).toBe(1);
  });
  it('preserves actual tender and match deadlines and filters other teams held RFAs', () => {
    const data = input();
    data.qualifyingOffers = [{ playerId: 'qo', name: 'Young Player', deadline: '2027-06-29', status: 'PENDING', actionable: true, note: null }];
    data.freeAgency.incomingOfferSheets = [{ sheetId: 'sheet', playerId: 'restricted', playerName: 'Restricted Player', matchDeadline: '2027-07-08', dueToday: true }];
    data.freeAgency.held = [{ playerId: 'mine', name: 'Held Player', priorTeamId: 'BOS' }, { playerId: 'other', name: 'Other Player', priorTeamId: 'LAL' }];
    const original = JSON.stringify(data), view = offseasonDecisions(data, []);
    expect(view.cards.find(c => c.id === 'qo:qo')).toMatchObject({ date: '2027-06-29', status: 'ACTION', href: '/offseason#qo-qo' });
    expect(view.cards.find(c => c.id === 'sheet:sheet')).toMatchObject({ date: '2027-07-08', status: 'BLOCKING', href: '/offseason#sheet-sheet' });
    expect(view.cards.find(c => c.id === 'rfa:mine')).toMatchObject({ date: null, status: 'WAITING' });
    expect(view.cards.some(c => c.title === 'Other Player')).toBe(false);
    expect(JSON.stringify(data)).toBe(original);
  });
  it('shows draft rights without inventing a tender deadline and labels stash return separately', () => {
    const right = { playerId: 'rookie', playerName: 'Unsigned Rookie', isUser: true, status: 'RETAINED' as const, round: 2, stash: null, signBlockedReason: null };
    const view = offseasonDecisions(input(), [right, { ...right, playerId: 'stash', stash: { active: true, electedOn: '2027-06-28', holdReturns: '2028-07-01' } }, { ...right, playerId: 'signed', status: 'SIGNED' }, { ...right, playerId: 'cpu', isUser: false }]);
    expect(view.cards).toHaveLength(2);
    expect(view.cards.find(c => c.id === 'rights:rookie')).toMatchObject({ date: null, dateLabel: 'Deadline unavailable', status: 'ACTION' });
    expect(view.cards.find(c => c.id === 'rights:stash')).toMatchObject({ date: '2028-07-01', dateLabel: 'Hold returns', status: 'WAITING' });
  });
  it('returns an empty summary when every decision is resolved', () => {
    expect(offseasonDecisions(input(), [])).toEqual({ cards: [], attentionCount: 0 });
  });
});
