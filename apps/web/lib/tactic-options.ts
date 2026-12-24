import type { TeamTactics } from '@nba/engine';

/** Tactics wave 1: shared by the game plan editor, the Coach's Board and the live-game controls. */
export type SchemeTactics = {
  defenseScheme: NonNullable<TeamTactics['defenseScheme']>;
  helpPolicy: NonNullable<TeamTactics['helpPolicy']>;
  playbook: NonNullable<TeamTactics['playbook']>;
  isoHunt: boolean;
  transitionPolicy: NonNullable<TeamTactics['transitionPolicy']>;
  reboundPolicy: NonNullable<TeamTactics['reboundPolicy']>;
  foulTroublePolicy: NonNullable<TeamTactics['foulTroublePolicy']>;
};
export type SchemeKey = keyof SchemeTactics;

/** An absent field and its neutral value behave identically in the engine. */
export function schemeTactics(t: { [K in keyof SchemeTactics]?: TeamTactics[K] | undefined }): SchemeTactics {
  return {
    defenseScheme: t.defenseScheme ?? 'MAN',
    helpPolicy: t.helpPolicy ?? 'STANDARD',
    playbook: t.playbook ?? 'BALANCED',
    isoHunt: t.isoHunt ?? false,
    transitionPolicy: t.transitionPolicy ?? 'STANDARD',
    reboundPolicy: t.reboundPolicy ?? 'NORMAL',
    foulTroublePolicy: t.foulTroublePolicy ?? 'STANDARD',
  };
}

export type SchemeGroup = { key: SchemeKey; label: string; options: { value: string | boolean; label: string; hint: string }[] };

export const SCHEME_GROUPS: SchemeGroup[] = [
  { key: 'playbook', label: 'Playbook emphasis', options: [
    { value: 'BALANCED', label: 'Balanced', hint: 'No extra emphasis on any action' },
    { value: 'HORNS', label: 'Horns', hint: 'More pick-and-roll and post; fewer handoffs and off-ball looks' },
    { value: 'FIVE_OUT', label: 'Five out', hint: 'More drives and threes; little post play, fewer offensive boards' },
    { value: 'CHICAGO', label: 'Chicago', hint: 'More handoffs and off-ball action; less post, more turnovers' },
    { value: 'SPAIN_PNR', label: 'Spain PnR', hint: 'More pick-and-roll and rollers; riskier passes' },
  ] },
  { key: 'isoHunt', label: 'Isolation hunting', options: [
    { value: false, label: 'Off', hint: 'Your top option plays whoever guards them' },
    { value: true, label: 'Hunt', hint: 'Top option attacks their weakest defender; slower setup, fewer assists' },
  ] },
  { key: 'transitionPolicy', label: 'Transition', options: [
    { value: 'STANDARD', label: 'Standard', hint: 'Run when it is there' },
    { value: 'PUSH', label: 'Push', hint: 'More fast breaks; more turnovers and fatigue' },
    { value: 'SET', label: 'Set up', hint: 'Fewer turnovers; fewer fast breaks, longer possessions' },
  ] },
  { key: 'reboundPolicy', label: 'After your shot', options: [
    { value: 'NORMAL', label: 'Balanced', hint: 'No extra commitment either way' },
    { value: 'CRASH', label: 'Crash glass', hint: 'More offensive boards; opponents run more' },
    { value: 'GET_BACK', label: 'Get back', hint: 'Opponents run less; fewer offensive boards' },
  ] },
  { key: 'defenseScheme', label: 'Base defense', options: [
    { value: 'MAN', label: 'Man', hint: 'Straight matchups' },
    { value: 'ZONE_2_3', label: '2-3 zone', hint: 'Protects the paint; concedes threes and defensive boards' },
    { value: 'MATCHUP_ZONE', label: 'Match-up zone', hint: 'Some rim protection and steals; more threes, more fatigue' },
  ] },
  { key: 'helpPolicy', label: 'Help rules', options: [
    { value: 'STANDARD', label: 'Standard', hint: 'Help on instinct' },
    { value: 'LOW_MAN_TAG', label: 'Low-man tag', hint: 'Takes away the roller; leaves the corner open' },
    { value: 'NAIL_HELP', label: 'Nail help', hint: 'Slows drives; gives up kick-out threes' },
    { value: 'STAY_HOME', label: 'Stay home', hint: 'Fewer threes; drivers and rollers finish easier' },
  ] },
  { key: 'foulTroublePolicy', label: 'Foul-trouble sitting', options: [
    { value: 'STANDARD', label: 'Standard', hint: 'Usual caution with players in foul trouble' },
    { value: 'CONSERVATIVE', label: 'Sit early', hint: 'Fewer foul-outs; key players lose minutes' },
    { value: 'IGNORE', label: 'Play on', hint: 'No added caution; more minutes now, more foul-out risk' },
  ] },
];

export const SCHEME_LABELS = Object.fromEntries(SCHEME_GROUPS.map((g) => [g.key, g.label])) as Record<SchemeKey, string>;
export const EXPOSURE_NOTE = 'With a zone or help rule set, long stretches of zone, blitz, hedge or switching get read: corner threes and rim looks open up.';
