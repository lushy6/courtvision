import { ACADEMY_LESSONS } from './meta.js';
export type AchievementTier = 'Bronze' | 'Silver' | 'Gold' | 'Platinum';
export interface AchievementDefinition { id: string; name: string; category: string; tier: AchievementTier; trigger: string; evidence: string; hidden: boolean; metric: string; target: number }
const rows = [
  ['owner_overdeliverer', 'Overdeliverer', 'Ownership', 'Platinum', 'Win a championship after a preseason Rebuild or Play-In commitment', 'Persisted preseason commitment, deadline memo and assessed rollover championship'],
  ['owner_called_shot', 'Babe Ruth Called Shot', 'Ownership', 'Gold', 'Make an Aggressive Promise and fulfill every original mandate with A+', 'Preseason risk receipt, deadline memo and original-goal rollover scorecard'],
  ['owner_hot_seat', 'Off the Hot Seat', 'Ownership', 'Gold', 'Start on HOT_SEAT with trust 15–24 and finish above 75', 'Persisted preseason trust, deadline memo and rollover endpoint'],
  ['owner_tax_artist', 'Tax Evasion Artist', 'Ownership', 'Gold', 'Duck tax for a Penny-Pincher at the deadline and win a playoff series', 'Preseason financial mandate, immutable deadline payroll and completed playoff series'],
  [
    "first_banner",
    "First Banner",
    "Dynasty",
    "Gold",
    "championships >= 1",
    "Completed Finals winner + tenure"
  ],
  [
    "back_to_back",
    "Back-to-Back",
    "Dynasty",
    "Gold",
    "2 adjacent start-year seasons crowned for same lineage/team",
    "Finals winners by season"
  ],
  [
    "three_peat",
    "Three-Peat",
    "Dynasty",
    "Platinum",
    "3 adjacent championship seasons for same lineage/team",
    "Finals winners by season"
  ],
  [
    "seventy_three",
    "73-9 & The Ring",
    "Dynasty",
    "Platinum",
    "same completed season exactly 73 regular wins, 9 losses and champion",
    "Season totals + Finals"
  ],
  [
    "cinderella",
    "Play-In Cinderella",
    "Dynasty",
    "Gold",
    "champion with recorded R1 seed 7 or 8",
    "R1 bracket seed + Finals"
  ],
  [
    "three_one",
    "Down 3-1 Comeback",
    "Dynasty",
    "Gold",
    "series winner trailed exactly 1-3 after four games",
    "Ordered FINAL series game scores; unavailable without full sequence"
  ],
  [
    "fo_fo",
    "Fo' Fo' Fo' Fo'",
    "Dynasty",
    "Platinum",
    "champion with 16 playoff wins and zero losses, excluding play-in",
    "Complete four best-of-seven series + game evidence"
  ],
  [
    "apron_survivor",
    "Second Apron Survivor",
    "CBA",
    "Gold",
    "champion and end-regular-season assessed apron status SECOND_APRON",
    "Saved team_apron_history; no current-payroll substitute"
  ],
  [
    "fiscal_restraint",
    "Fiscal Restraint",
    "CBA",
    "Gold",
    "champion and assessed season salary strictly below assessed tax line",
    "Completed season tax assessment"
  ],
  [
    "four_way",
    "Four-Way Blockbuster",
    "Trade",
    "Gold",
    "fourTeamTrades >= 1",
    "EXECUTED trade receipt with exactly four unique participants"
  ],
  [
    "presti",
    "Sam Presti Special",
    "Draft",
    "Silver",
    "own >=5 distinct round-one picks in one draft at one evidenced instant",
    "Needs immutable pick-ownership snapshot; current holdings do not establish past peaks"
  ],
  [
    "escape_artist",
    "Escape Artist",
    "CBA",
    "Platinum",
    "one offseason assessed above second apron -> below first apron with original top-three OVR identities retained",
    "Needs dated offseason baseline/end payroll and original top-three snapshot"
  ],
  [
    "homegrown_supermax",
    "Homegrown Supermax",
    "CBA",
    "Gold",
    "one executed designated-veteran supermax with never-left/rookie-traded tenure proof",
    "Accepted extension agreement + validated homegrown eligibility; unavailable without proof"
  ],
  [
    "diamond",
    "Diamond in the Rough",
    "Development",
    "Gold",
    "user-drafted round2 player later earns simulated MVP or All-League",
    "DRAFT_PICK receipt + draft round + effective SIMULATED_FINAL accolade"
  ],
  [
    "g_graduate",
    "G-League Graduate",
    "Development",
    "Silver",
    "assignee aged <=23 at assignment later reaches OVR>=82 and STARTER role",
    "Needs dated assignment age, completion OVR and role evidence"
  ],
  [
    "lab_rat",
    "Lab Rat",
    "Development",
    "Silver",
    "programsCompleted >= 10 distinct completed P10-9 programs",
    "Needs durable completion receipts; progress labels alone do not qualify"
  ],
  [
    "homegrown_five",
    "Homegrown Five",
    "Draft",
    "Gold",
    "all five starters in title-clinching Finals game drafted by same user team",
    "Complete clinching-game starting five + original draft receipts"
  ],
  [
    "clipboard",
    "Drawn Up on the Clipboard",
    "Tactical",
    "Gold",
    "one made ATO shot changes trailing/tied score to final winning score at 0:00",
    "Needs explicit ATO possession, clock and final result telemetry"
  ],
  [
    "up_three",
    "Not on Our Watch",
    "Tactical",
    "Silver",
    "win by1-3 after explicit UP_3_FOUL execution in final possession sequence",
    "Needs foul-rule execution, score and game-end telemetry"
  ],
  [
    "mismatch",
    "Mismatch Abuser",
    "Tactical",
    "Gold",
    "win one game with >=10 scored possessions explicitly tagged successful mismatch hunts",
    "Needs recorded hunt target, possession success and final outcome"
  ],
  [
    "process",
    "The Process",
    "Secret",
    "Platinum",
    "two league-worst completed seasons then ring by first worst season+4 inclusive; ties qualify only with complete league standings",
    "Complete 30-team standings + season windows + Finals"
  ],
  [
    "deadline_frenzy",
    "Trade Deadline Frenzy",
    "Trade",
    "Silver",
    ">=4 executed trades on persisted calendar trade-deadline civil date",
    "Unique trade IDs + league_calendar date"
  ],
  [
    "conference_call",
    "Conference Call",
    "Trade",
    "Bronze",
    "threeTeamTrades >= 1",
    "Executed three-team receipt"
  ],
  [
    "fifty_calls",
    "Fifty Calls Later",
    "Trade",
    "Silver",
    "trades >= 50",
    "Executed managed-tenure trade receipts"
  ],
  [
    "hundred_calls",
    "Switchboard Legend",
    "Trade",
    "Gold",
    "trades >= 100",
    "Executed managed-tenure trade receipts"
  ],
  [
    "draft_desk",
    "Draft Desk Regular",
    "Draft",
    "Bronze",
    "draftPicks >= 10",
    "Unique DRAFT_PICK receipts during tenure"
  ],
  [
    "draft_architect",
    "Blueprint Architect",
    "Draft",
    "Gold",
    "draftPicks >= 50",
    "Unique DRAFT_PICK receipts during tenure"
  ],
  [
    "open_door",
    "Open Door Policy",
    "Trade",
    "Bronze",
    "signings >= 10",
    "SIGN/RE_SIGN receipts, excluding imports and extensions"
  ],
  [
    "sixty_reasons",
    "Sixty Reasons",
    "Historical",
    "Silver",
    "one completed regular season with >=60 wins",
    "Full season retained W-L + regular-season completion"
  ],
  [
    "sixty_club",
    "Sixty Club",
    "Dynasty",
    "Gold",
    "sixtyWinSeasons >= 5",
    "Five complete seasons with >=60 regular wins"
  ],
  [
    "game_seven",
    "Game Seven Department",
    "Dynasty",
    "Gold",
    "gameSevenWins >= 5",
    "FINAL best-of-seven game7 scores + series winner"
  ],
  [
    "century",
    "Century of Wins",
    "Dynasty",
    "Bronze",
    "regularWins >= 100",
    "FINAL regular-season games within tenure"
  ],
  [
    "thousand",
    "The Thousand-Win Desk",
    "Historical",
    "Platinum",
    "regularWins >= 1000",
    "FINAL regular-season games within tenure"
  ],
  [
    "tax_season",
    "Tax Season",
    "CBA",
    "Silver",
    "luxuryTaxPaid >= 100000000",
    "Authoritative completed tax assessments only"
  ],
  [
    "luxury_suite",
    "The Billion-Dollar Suite",
    "CBA",
    "Platinum",
    "luxuryTaxPaid >= 1000000000",
    "Authoritative completed tax assessments only"
  ],
  [
    "bridesmaid",
    "Always the Bridesmaid",
    "Secret",
    "Silver",
    "lose3 consecutive Finals in same lineage/team",
    "Three complete adjacent Finals losing-team receipts"
  ],
  [
    "reverse_sweep",
    "Please Hold My Calls",
    "Secret",
    "Gold",
    "lose best-of-seven series after leading3-0",
    "Full ordered seven-game series sequence"
  ],
  [
    "one_and_done",
    "One and Done",
    "Secret",
    "Bronze",
    "waive player <=30 civil days after own FA signing",
    "SIGN receipt + WAIVE receipt and original player/team identity"
  ],
  [
    "road_office",
    "The Road Office",
    "Historical",
    "Silver",
    ">=30 road regular-season wins in one completed season",
    "Complete FINAL regular-season home/away game evidence"
  ],
  [
    "close_shave",
    "By a Whisker",
    "Secret",
    "Gold",
    "win all four playoff series4-3 in one championship season",
    "Four completed best-of-seven series + championship"
  ],
  [
    "academy_graduate",
    "Academy Graduate",
    "Academy",
    "Bronze",
    "Complete every GM Academy lesson",
    "Lesson completion receipts in the executive profile"
  ]
] as const;
const rules: Record<string, [string, number]> = {
  owner_overdeliverer: ['ownerOverdeliverer', 1], owner_called_shot: ['ownerCalledShot', 1], owner_hot_seat: ['ownerHotSeat', 1], owner_tax_artist: ['ownerTaxArtist', 1],
  first_banner:['championships',1], back_to_back:['consecutiveTitles',2], three_peat:['consecutiveTitles',3], seventy_three:['seventyThreeRing',1],
  cinderella:['cinderella',1],three_one:['comebackSeries',1],fo_fo:['perfectPlayoffs',1],apron_survivor:['apronRing',1],fiscal_restraint:['fiscalRing',1],
  four_way:['fourTeamTrades',1],presti:['firstRoundHoldings',5],escape_artist:['escapeArtist',1],homegrown_supermax:['homegrownSupermax',1],diamond:['secondRoundAward',1],
  g_graduate:['gLeagueGraduates',1],lab_rat:['programsCompleted',10],homegrown_five:['homegrownFive',1],clipboard:['atoWinners',1],up_three:['upThreeWins',1],
  mismatch:['mismatchWin',1],process:['processRing',1],deadline_frenzy:['deadlineTradesPeak',4],conference_call:['threeTeamTrades',1],fifty_calls:['trades',50],
  hundred_calls:['trades',100],draft_desk:['draftPicks',10],draft_architect:['draftPicks',50],open_door:['signings',10],sixty_reasons:['sixtyWinSeasons',1],
  sixty_club:['sixtyWinSeasons',5],game_seven:['gameSevenWins',5],century:['regularWins',100],thousand:['regularWins',1000],tax_season:['luxuryTaxPaid',100000000],
  luxury_suite:['luxuryTaxPaid',1000000000],bridesmaid:['consecutiveFinalsLosses',3],reverse_sweep:['blownThreeZero',1],one_and_done:['quickWaiver',1],road_office:['roadWinsPeak',30],close_shave:['fourGameSevensRing',1],
  academy_graduate:['academyLessons',ACADEMY_LESSONS.length],
};
export const ACHIEVEMENTS: AchievementDefinition[] = rows.map(([id,name,category,tier,trigger,evidence]) => ({id,name,category,tier,trigger,evidence,hidden:category==='Secret',metric:rules[id]![0],target:rules[id]![1]}));
