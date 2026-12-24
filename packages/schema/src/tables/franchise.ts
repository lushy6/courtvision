import { index, primaryKey, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, money, num, ref, seasonCol } from '../columns.js';
import {
  ARENA_OWNERSHIP_MODELS,
  CONFIDENCE_EVENT_TYPES,
  EXPENSE_CATEGORIES,
  FACILITY_REQUEST_STATUSES,
  FACILITY_TYPES,
  MARKET_SIZES,
  OBJECTIVE_CATEGORIES,
  OBJECTIVE_ISSUERS,
  OBJECTIVE_STATUSES,
  OWNER_PERSONALITIES,
  PERK_TREES,
  REVENUE_STREAMS,
  SPENDING_AUTHORITIES,
  SPONSORSHIP_TYPES,
  STAFF_ROLES,
  TICKET_TIERS,
  UPGRADE_WINDOWS,
} from '../enums.js';
import { team } from './league.js';
import { person } from './people.js';
import { staff } from './staff.js';

/** `franchise` tables (R1 Data Model + C8). */

/** Merged owner (C8): R1 personality/spending authority/weights + R4 numeric traits. */
export const owner = sqliteTable(
  'owner',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    personId: ref('person_id').references(() => person.id),
    name: ref('name').notNull(),
    personality: enumCol('personality', OWNER_PERSONALITIES).notNull(),
    spendingAuthority: enumCol('spending_authority', SPENDING_AUTHORITIES).notNull(),
    /** { win, objectives, finances, fans, development } */
    weights: json<Record<string, number>>('weights').notNull(),
    patience: int('patience').notNull(),
    meddling: int('meddling').notNull(),
    winNowPressure: int('win_now_pressure').notNull(),
    frugality: int('frugality').notNull(),
    /** Max luxury tax $ the owner tolerates (R4 budgetTolerance). */
    budgetTolerance: money('budget_tolerance'),
    volatility: num('volatility').notNull(),
    cashReserves: money('cash_reserves').notNull(),
    budgetedProfit: money('budgeted_profit').notNull(),
    firingThreshold: num('firing_threshold').notNull(),
    acquiredDate: isoDate('acquired_date'),
    /** null while current owner */
    soldDate: isoDate('sold_date'),
  },
  (t) => [index('owner_team_idx').on(t.teamId)],
);

export const ownershipChangeEvent = sqliteTable('ownership_change_event', {
  id: idPk(),
  teamId: ref('team_id')
    .notNull()
    .references(() => team.id),
  oldOwnerId: ref('old_owner_id').references(() => owner.id),
  newOwnerId: ref('new_owner_id')
    .notNull()
    .references(() => owner.id),
  salePrice: money('sale_price').notNull(),
  date: isoDate('date').notNull(),
});

export const objective = sqliteTable(
  'objective',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    category: enumCol('category', OBJECTIVE_CATEGORIES).notNull(),
    description: ref('description').notNull(),
    metricKey: ref('metric_key').notNull(),
    threshold: num('threshold').notNull(),
    horizonSeasons: int('horizon_seasons').notNull(),
    startSeason: seasonCol('start_season').notNull(),
    weight: num('weight').notNull(),
    status: enumCol('status', OBJECTIVE_STATUSES).notNull(),
    negotiated: bool('negotiated').notNull(),
    issuedBy: enumCol('issued_by', OBJECTIVE_ISSUERS).notNull(),
    relatedPlayerId: ref('related_player_id').references(() => person.id),
  },
  (t) => [index('objective_team_status_idx').on(t.teamId, t.status)],
);

/** The user (single GM + Head Coach mode, D4: no `mode` column). */
export const manager = sqliteTable('manager', {
  id: idPk(),
  personId: ref('person_id').references(() => person.id),
  name: ref('name').notNull(),
  level: int('level').notNull(),
  xp: int('xp').notNull(),
  unspentPoints: int('unspent_points').notNull(),
  reputation: num('reputation').notNull(),
  careerHistory: json<unknown[]>('career_history').notNull(),
});

export const boardConfidence = sqliteTable(
  'board_confidence',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    managerId: ref('manager_id')
      .notNull()
      .references(() => manager.id),
    date: isoDate('date').notNull(),
    value: num('value').notNull(),
    honeymoon: bool('honeymoon').notNull(),
  },
  (t) => [index('board_confidence_team_date_idx').on(t.teamId, t.date)],
);

export const confidenceEvent = sqliteTable(
  'confidence_event',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    managerId: ref('manager_id')
      .notNull()
      .references(() => manager.id),
    type: enumCol('type', CONFIDENCE_EVENT_TYPES).notNull(),
    delta: num('delta').notNull(),
    note: ref('note'),
    date: isoDate('date').notNull(),
  },
  (t) => [index('confidence_event_team_date_idx').on(t.teamId, t.date)],
);

export const fanApproval = sqliteTable(
  'fan_approval',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    date: isoDate('date').notNull(),
    value: num('value').notNull(),
    /** { winPct, playoff, starPower, hope, priceFairness, identityFit, events } */
    components: json<Record<string, number>>('components').notNull(),
  },
  (t) => [index('fan_approval_team_date_idx').on(t.teamId, t.date)],
);

export const perkDefinition = sqliteTable('perk_definition', {
  id: idPk(),
  tree: enumCol('tree', PERK_TREES).notNull(),
  name: ref('name').notNull(),
  tierReq: int('tier_req').notNull(),
  pointsInTreeReq: int('points_in_tree_req').notNull(),
  effects: json<Record<string, number>>('effects').notNull(),
});

export const managerPerk = sqliteTable(
  'manager_perk',
  {
    managerId: ref('manager_id')
      .notNull()
      .references(() => manager.id),
    perkId: ref('perk_id')
      .notNull()
      .references(() => perkDefinition.id),
    unlockedAt: isoDate('unlocked_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.managerId, t.perkId] })],
);

export const xpEvent = sqliteTable('xp_event', {
  id: idPk(),
  managerId: ref('manager_id')
    .notNull()
    .references(() => manager.id),
  source: ref('source').notNull(),
  amount: int('amount').notNull(),
  date: isoDate('date').notNull(),
});

/** GM / HC employment contracts (R1 EmploymentContract). */
export const employmentContract = sqliteTable(
  'employment_contract',
  {
    id: idPk(),
    personId: ref('person_id')
      .notNull()
      .references(() => person.id),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    role: enumCol('role', STAFF_ROLES).notNull(),
    salary: money('salary').notNull(),
    startSeason: seasonCol('start_season').notNull(),
    years: int('years').notNull(),
    guaranteedYearsRemaining: int('guaranteed_years_remaining').notNull(),
    terminatedDate: isoDate('terminated_date'),
  },
  (t) => [index('employment_contract_team_idx').on(t.teamId)],
);

export const facility = sqliteTable(
  'facility',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    type: enumCol('type', FACILITY_TYPES).notNull(),
    tier: int('tier').notNull(),
    annualUpkeep: money('annual_upkeep').notNull(),
    upgradeInProgress: bool('upgrade_in_progress').notNull(),
    targetTier: int('target_tier'),
    upgradeStart: isoDate('upgrade_start'),
    upgradeEnd: isoDate('upgrade_end'),
    upgradeCost: money('upgrade_cost'),
  },
  (t) => [uniqueIndex('facility_team_type_uq').on(t.teamId, t.type)],
);

export const facilityTierDefinition = sqliteTable(
  'facility_tier_definition',
  {
    type: enumCol('type', FACILITY_TYPES).notNull(),
    tier: int('tier').notNull(),
    upgradeCost: money('upgrade_cost').notNull(),
    durationMonths: int('duration_months').notNull(),
    upkeep: money('upkeep').notNull(),
    upgradeWindow: enumCol('upgrade_window', UPGRADE_WINDOWS).notNull(),
    /** { gateMult, faAppeal, injuryMult, recoveryMult, rangeWidth, ortgBonus, devWeight, campSlots } */
    effects: json<Record<string, number>>('effects').notNull(),
  },
  (t) => [primaryKey({ columns: [t.type, t.tier] })],
);

export const facilityRequest = sqliteTable('facility_request', {
  id: idPk(),
  teamId: ref('team_id')
    .notNull()
    .references(() => team.id),
  type: enumCol('type', FACILITY_TYPES).notNull(),
  targetTier: int('target_tier').notNull(),
  submittedAt: isoDate('submitted_at').notNull(),
  status: enumCol('status', FACILITY_REQUEST_STATUSES).notNull(),
  approvalProbability: num('approval_probability'),
  ownerResponse: ref('owner_response'),
});

export const arena = sqliteTable('arena', {
  id: idPk(),
  teamId: ref('team_id')
    .notNull()
    .unique()
    .references(() => team.id),
  name: ref('name').notNull(),
  namingSponsorId: ref('naming_sponsor_id'),
  capacity: int('capacity').notNull(),
  suites: int('suites').notNull(),
  clubSeats: int('club_seats').notNull(),
  homeCourtBonus: num('home_court_bonus').notNull(),
  builtYear: int('built_year'),
  ownershipModel: enumCol('ownership_model', ARENA_OWNERSHIP_MODELS).notNull(),
});

export const ticketPricing = sqliteTable(
  'ticket_pricing',
  {
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    tier: enumCol('tier', TICKET_TIERS).notNull(),
    price: money('price').notNull(),
    elasticity: num('elasticity').notNull(),
    seats: int('seats').notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.season, t.tier] })],
);

export const gLeagueAffiliate = sqliteTable('g_league_affiliate', {
  id: idPk(),
  parentTeamId: ref('parent_team_id')
    .notNull()
    .unique()
    .references(() => team.id),
  name: ref('name').notNull(),
  city: ref('city').notNull(),
  distanceMiles: int('distance_miles').notNull(),
  tier: int('tier').notNull(),
  headCoachId: ref('head_coach_id').references(() => staff.id),
});

export const market = sqliteTable('market', {
  teamId: ref('team_id')
    .primaryKey()
    .references(() => team.id),
  city: ref('city').notNull(),
  marketSize: enumCol('market_size', MARKET_SIZES).notNull(),
  /** e.g. GRIT, GLAMOUR */
  identityTags: json<string[]>('identity_tags').notNull(),
  localMediaDealId: ref('local_media_deal_id').references(() => mediaDeal.id),
});

export const mediaDeal = sqliteTable('media_deal', {
  id: idPk(),
  /** null = national deal */
  teamId: ref('team_id').references(() => team.id),
  annualValue: money('annual_value').notNull(),
  startSeason: seasonCol('start_season').notNull(),
  endSeason: seasonCol('end_season').notNull(),
  escalator: num('escalator').notNull(),
});

export const sponsorshipDeal = sqliteTable('sponsorship_deal', {
  id: idPk(),
  teamId: ref('team_id')
    .notNull()
    .references(() => team.id),
  type: enumCol('type', SPONSORSHIP_TYPES).notNull(),
  sponsorName: ref('sponsor_name').notNull(),
  annualValue: money('annual_value').notNull(),
  startSeason: seasonCol('start_season').notNull(),
  years: int('years').notNull(),
  performanceClauses: json<Record<string, unknown>[]>('performance_clauses').notNull(),
});

/** Only `@nba/franchise.ledger` writes the ledgers (§4.5). */
export const revenueLedger = sqliteTable(
  'revenue_ledger',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    stream: enumCol('stream', REVENUE_STREAMS).notNull(),
    amount: money('amount').notNull(),
    date: isoDate('date').notNull(),
    note: ref('note'),
  },
  (t) => [index('revenue_ledger_team_season_idx').on(t.teamId, t.season)],
);

export const expenseLedger = sqliteTable(
  'expense_ledger',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    category: enumCol('category', EXPENSE_CATEGORIES).notNull(),
    amount: money('amount').notNull(),
    date: isoDate('date').notNull(),
    note: ref('note'),
  },
  (t) => [index('expense_ledger_team_season_idx').on(t.teamId, t.season)],
);

export const teamFinanceSeason = sqliteTable(
  'team_finance_season',
  {
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    revenueTotal: money('revenue_total').notNull(),
    expenseTotal: money('expense_total').notNull(),
    operatingProfit: money('operating_profit').notNull(),
    payrollAtTaxDate: money('payroll_at_tax_date'),
    taxPaid: money('tax_paid').notNull(),
    isRepeater: bool('is_repeater').notNull(),
    /** Taxpayer flags for the previous 4 seasons, oldest first. */
    taxpayerHistory: json<boolean[]>('taxpayer_history').notNull(),
    cashSentInTrades: money('cash_sent_in_trades').notNull(),
    cashReceivedInTrades: money('cash_received_in_trades').notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.season] })],
);
