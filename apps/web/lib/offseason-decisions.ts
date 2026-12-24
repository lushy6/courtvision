import type { DraftRightDto, IncomingOfferSheetDto, OffseasonDto, OffseasonOptionDto, QualifyingOfferDto } from '@nba/server/api';

export interface DecisionInputs {
  date: string;
  userTeamId: string | null;
  userOptions: Pick<OffseasonOptionDto, 'contractYearId' | 'playerId' | 'playerName' | 'optionType' | 'deadline' | 'decider' | 'status' | 'actionable' | 'note'>[];
  qualifyingOffers: Pick<QualifyingOfferDto, 'playerId' | 'name' | 'deadline' | 'status' | 'actionable' | 'note'>[];
  freeAgency: {
    incomingOfferSheets: Pick<IncomingOfferSheetDto, 'sheetId' | 'playerId' | 'playerName' | 'matchDeadline' | 'dueToday'>[];
    held: Pick<OffseasonDto['freeAgency']['held'][number], 'playerId' | 'name' | 'priorTeamId'>[];
  };
}
export interface OffseasonDecision {
  id: string;
  title: string;
  playerId?: string;
  category: string;
  status: 'ACTION' | 'WAITING' | 'BLOCKING' | 'REVIEW';
  date: string | null;
  dateLabel: string;
  detail: string;
  href: string;
}
type Right = Pick<DraftRightDto, 'playerId' | 'playerName' | 'isUser' | 'status' | 'round' | 'stash' | 'signBlockedReason'>;

/** Presentation of authoritative DTOs only: no financial decisions, invented deadlines or writes. */
export function offseasonDecisions(input: DecisionInputs, rights: readonly Right[]): { cards: OffseasonDecision[]; attentionCount: number } {
  const cards: OffseasonDecision[] = [];
  for (const option of input.userOptions) {
    if (option.status === 'EXERCISED' || option.status === 'DECLINED') continue;
    const unresolved = option.status === 'DEADLINE_PASSED' || option.status === 'OUTCOME_NOT_RECORDED';
    cards.push({ id: `option:${option.contractYearId}`, playerId: option.playerId, title: option.playerName,
      category: option.optionType === 'PLAYER' || option.optionType === 'ETO' ? 'Player option / termination' : 'Team option',
      status: unresolved ? 'REVIEW' : option.actionable && option.decider === 'USER' ? 'ACTION' : 'WAITING',
      date: option.deadline, dateLabel: 'Deadline',
      detail: option.note ?? (unresolved ? 'The saved outcome needs review.' : option.decider === 'USER' ? 'Review the terms and exercise or decline this option.' : 'The player decides; the front office cannot exercise this option.'),
      href: `/offseason#option-${encodeURIComponent(option.contractYearId)}` });
  }
  for (const offer of input.qualifyingOffers) if (offer.status === 'PENDING') cards.push({
    id: `qo:${offer.playerId}`, playerId: offer.playerId, title: offer.name, category: 'Qualifying offer', status: offer.actionable ? 'ACTION' : 'WAITING',
    date: offer.deadline, dateLabel: 'Tender deadline', detail: offer.note ?? 'Tender or decline through the existing qualifying-offer workflow.', href: `/offseason#qo-${encodeURIComponent(offer.playerId)}`,
  });
  for (const sheet of input.freeAgency.incomingOfferSheets) cards.push({
    id: `sheet:${sheet.sheetId}`, playerId: sheet.playerId, title: sheet.playerName, category: 'RFA matching', status: sheet.dueToday ? 'BLOCKING' : 'ACTION', date: sheet.matchDeadline, dateLabel: 'Match deadline',
    detail: sheet.dueToday ? 'The calendar is waiting for your match or decline decision.' : 'Review the signed offer sheet and its cap consequences before deciding.', href: `/offseason#sheet-${encodeURIComponent(sheet.sheetId)}`,
  });
  for (const held of input.freeAgency.held) if (held.priorTeamId === input.userTeamId && !input.freeAgency.incomingOfferSheets.some(s => s.playerId === held.playerId)) cards.push({
    id: `rfa:${held.playerId}`, playerId: held.playerId, title: held.name, category: 'Restricted rights', status: 'WAITING', date: null, dateLabel: 'No pending decision deadline',
    detail: 'Restricted rights are held. The player may accept a qualifying offer or sign an offer sheet; no outcome is chosen for you.', href: '/offseason#free-agency',
  });
  for (const right of rights) if (right.isUser && right.status !== 'SIGNED') cards.push({
    id: `rights:${right.playerId}`, playerId: right.playerId, title: right.playerName, category: `Round ${right.round} draft rights`, status: right.stash?.active ? 'WAITING' : 'ACTION',
    date: right.stash?.active ? right.stash.holdReturns : null, dateLabel: right.stash?.active ? 'Hold returns' : 'Deadline unavailable',
    detail: right.stash?.active ? 'No-sign election active. Signing becomes available and the first-round hold returns on the saved date.' : right.signBlockedReason ?? 'Review signing, retaining or renouncing these rights. A separate draft-rights tender deadline is not modeled.',
    href: '/draft/room#rights-title',
  });
  cards.sort((a, b) => Number(b.status === 'BLOCKING') - Number(a.status === 'BLOCKING') || (a.date ?? '9999-12-31').localeCompare(b.date ?? '9999-12-31') || a.id.localeCompare(b.id));
  return { cards, attentionCount: cards.filter(c => c.status !== 'WAITING').length };
}
