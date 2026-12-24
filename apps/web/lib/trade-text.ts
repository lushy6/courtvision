import { money } from './format';

/** One reason a trade is blocked, as the server reports it (CBA violation or persistence blocker). */
export type TradeReason = { code: string; detail: string; teamId?: string | undefined; assetId?: string | undefined };

/**
 * Plain-English headlines for trade rule codes. `{team}` is replaced with the team's name.
 * Unknown codes fall back to the server's own detail sentence, so nothing is ever hidden.
 */
const HEADLINES: Record<string, string> = {
  SALARY_MATCH_FAIL: '{team} would take back more salary than the matching rules allow',
  APRON1_OVER_100_PCT: '{team} would end above the 1st apron, so it can only take back as much salary as it sends',
  HARD_CAP_EXCEEDED: '{team} would go over its hard cap',
  ROSTER_OVER_MAX: '{team} would have more than 15 standard contracts',
  TWO_WAY_OVER_MAX: '{team} would have more than 3 two-way contracts',
  APRON2_NO_AGGREGATION: '{team} is above the 2nd apron and cannot combine player salaries',
  APRON2_NO_CASH: '{team} is above the 2nd apron and cannot send cash',
  APRON2_NO_TPE: '{team} is above the 2nd apron and cannot use a trade exception',
  APRON1_PRIOR_YEAR_TPE: '{team} cannot use last season’s trade exception above the 1st apron',
  CASH_LIMIT_SEND: '{team} would exceed the yearly limit on cash sent in trades',
  CASH_LIMIT_RECEIVE: '{team} would exceed the yearly limit on cash received in trades',
  FROZEN_PICK: 'A selected pick is frozen and cannot be traded',
  CONDITIONAL_PICK_UNSUPPORTED: 'A selected conditional pick cannot be traded outright',
  NOT_OWNER: 'A selected asset is not owned by the team sending it',
  PICK_TOO_FAR: 'Picks can only be traded up to seven drafts ahead',
  STEPIEN_VIOLATION: '{team} cannot be left without a 1st-round pick in back-to-back future drafts',
  NEWLY_SIGNED_RESTRICTION: 'A recently signed player cannot be traded yet',
  RECENT_TRADE_AGGREGATION: 'A recently acquired player cannot be combined with other salaries yet',
  TWO_WAY_AGGREGATION: 'Two-way contracts cannot be combined with other salaries',
  NOT_TRADABLE_TEN_DAY: 'Players on 10-day contracts cannot be traded',
  PLAYER_CONSENT_REQUIRED: 'A player with a no-trade clause would have to approve this deal',
  TRADE_WINDOW_CLOSED: 'The trade window is closed',
  INVALID_PARTIES: 'Every team in the deal must send or receive something',
  UNKNOWN_ASSET: 'A selected asset no longer exists',
  TRADE_AUTHORITY_REQUIRED: '3- and 4-team deals can be checked here, but only two-team trades with your team can be executed for now',
  OWNER_SPENDING_LIMIT_EXCEEDED: 'Your owner will not approve the payroll this deal creates',
  CONSENT_AUTHORITY_UNAVAILABLE: 'Player consent cannot be recorded yet',
};

/** Large raw dollar figures in server details ("212783936") read as money ("$212.8M"). */
export function readableDetail(detail: string): string {
  return detail.replace(/(?<![\w.$])(\d{6,})(?![\w.])/g, (n) => money(Number(n)));
}

export function reasonHeadline(r: TradeReason, teamName: (id: string) => string): string {
  const template = HEADLINES[r.code];
  if (!template) return readableDetail(r.detail);
  return template.replace('{team}', r.teamId ? teamName(r.teamId) : 'A team');
}

/** Cap status after the trade, in the words a GM uses. */
const CAP_STATUS: Record<string, { label: string; tone: 'good' | 'plain' | 'warn' | 'bad' }> = {
  UNDER_CAP: { label: 'Under cap', tone: 'good' },
  OVER_CAP_BELOW_TAX: { label: 'Over cap', tone: 'plain' },
  TAXPAYER_BELOW_APRON1: { label: 'Taxpayer', tone: 'warn' },
  BETWEEN_APRONS: { label: 'Above 1st apron', tone: 'warn' },
  ABOVE_APRON2: { label: 'Above 2nd apron', tone: 'bad' },
};
export function capStatus(status: string) {
  return CAP_STATUS[status] ?? { label: status.replaceAll('_', ' ').toLowerCase(), tone: 'plain' as const };
}

/** Why a CPU team turned a deal down, in a GM's words. Unknown codes keep the evaluator's own sentence. */
const AI_REASONS: Record<string, string> = {
  AI_STAR_CONCENTRATION: 'They would give up the best player in the deal without getting one close to him back.',
  AI_EDGE_NOT_MET: 'The value they get back is not enough to make it worth it for them.',
  AI_PRODUCTION_RETENTION: 'They would lose too much on-court production.',
  AI_NO_INCOMING_VALUE: 'The players they would receive are not expected to help them.',
  AI_ONE_SIDED: 'Each side has to send at least one player.',
  AI_ROSTER_BALANCE: 'It would leave them without any guards, forwards or centers.',
  AI_NEGATIVE_BUNDLE: 'The value comes from bundling several bad contracts together.',
  AI_NEGOTIATION_COOLDOWN: 'They already turned this package down recently; change it meaningfully before asking again.',
  AI_SPLIT_TRADE: 'Together with your recent trades with them, the package falls short.',
  AI_PROSPECT_POOL: 'They are protecting their young prospects.',
  AI_FINANCIALS_UNAVAILABLE: 'Their cap figures are missing, so they cannot judge the deal.',
};
export function aiReason(r: { code: string; detail: string }): string {
  return AI_REASONS[r.code] ?? readableDetail(r.detail);
}
