import { buildLeagueCalendar } from '@nba/cba';
import { addDays, isValidIsoDate, type IsoDate } from '@nba/core';
import { contract, contractYear, inboxMessage, person, saveMeta, type SaveHandle } from '@nba/schema';
import { eq, inArray } from 'drizzle-orm';
import { extensionClock } from '../contracts/extensionClock.js';
import { readEffectiveExtensionEvidence } from '../contracts/extensionEvidence.js';
import { gameLifecycle, lastRegularSeasonGame } from './activeLists.js';
import { savedMetaColumnsIfAny } from '../save/settingsMemo.js';

export interface DeadlineReminder {
  id: string; contractId: string; playerId: string; deadline: string;
  kind: 'GUARANTEE' | 'EXTENSION' | 'TWO_WAY'; name: string; detail: string; href: string;
}
const KIND = 'DEADLINE_REMINDER';
/** Last playable noon under the existing day-granular ET clock, including an exclusive window end. */
function lastDecisionDay(at: string, inclusive: boolean): string | null {
  if (!Number.isFinite(Date.parse(at))) return null;
  return [-1, 0, 1].map(n => addDays(at.slice(0, 10) as IsoDate, n))
    .filter(d => inclusive ? Date.parse(extensionClock(d).executedAt) <= Date.parse(at) : Date.parse(extensionClock(d).executedAt) < Date.parse(at)).at(-1) ?? null;
}
function windows(save: SaveHandle, date: string) {
  const clock = extensionClock(date);
  return readEffectiveExtensionEvidence(save, { kind: 'EXTENSION_WINDOWS', subjectId: 'LEAGUE', contractId: null, season: clock.signingCapYear }, clock.evidenceAsOf);
}

/** Own-team read model only. Unknown clocks create no invented deadlines or CPU decisions. */
export function deadlineReminders(save: SaveHandle, date: string, through = date): DeadlineReminder[] {
  const teamId = savedMetaColumnsIfAny(save)?.userTeamId;
  if (!teamId) return [];
  const clock = extensionClock(date), cal = buildLeagueCalendar(clock.signingCapYear);
  const own = save.db.select().from(contract).where(eq(contract.teamId, teamId)).all().filter(c => !c.terminatedDate);
  if (!own.length) return [];
  const years = save.db.select().from(contractYear).where(eq(contractYear.teamId, teamId)).all();
  const authority = windows(save, date), lastGame = lastRegularSeasonGame(save, clock.signingCapYear, teamId);
  const out: DeadlineReminder[] = [];
  const add = (c: typeof own[number], kind: DeadlineReminder['kind'], deadline: string | null, detail: string, identity = '') => {
    if (!deadline || deadline < date || deadline > through) return;
    out.push({ id: `deadline:${kind}:${c.id}:${deadline}:${identity}`, contractId: c.id, playerId: c.playerId, deadline, kind,
      name: c.playerId, detail, href: `/players/${encodeURIComponent(c.playerId)}#contract` });
  };
  for (const c of own) {
    const term = years.filter(y => y.contractId === c.id);
    const active = term.filter(y => y.season >= clock.signingCapYear && !term.some(d => d.optionExercised === false && d.season <= y.season));
    if (!active.length) continue;
    if (c.type === 'TWO_WAY') {
      if (lastGame && gameLifecycle(save, lastGame) === 'PRE_TIPOFF') add(c, 'TWO_WAY', lastGame.date, 'Conversion cutoff: before your final regular-season game tips off. Review the existing contract conversion checks.', lastGame.id);
      continue;
    }
    for (const y of active) if (y.guaranteeAmount < y.baseSalary) {
      if (y.season === clock.signingCapYear) add(c, 'GUARANTEE', cal.keyDates.waiveForGuarantee, 'Last waiver decision day before the league guarantee takes effect; the guarantee date itself is later.', y.id);
      for (const trigger of y.guaranteeTriggerDates ?? []) if (isValidIsoDate(trigger) && trigger !== cal.keyDates.waiveForGuarantee)
        add(c, 'GUARANTEE', trigger, 'Review protection and waiver terms before the saved guarantee trigger takes effect.', y.id);
    }
    if (authority.status !== 'KNOWN' || own.some(other => other.playerId === c.playerId && other.id !== c.id && other.startSeason > clock.signingCapYear)) continue;
    const final = active.reduce((a, b) => a.season > b.season ? a : b);
    if (c.type === 'ROOKIE_SCALE' && final.season === clock.signingCapYear && final.optionType === 'ROOKIE_TEAM_OPTION' && final.optionExercised === true)
      add(c, 'EXTENSION', lastDecisionDay(authority.value.rookieExtensionCloseAt, true), 'Sourced rookie extension window closes after this playable day. Eligibility and acceptance still require the existing extension desk.');
    // Multi-year ordinary veteran extensions starting beyond next season are offseason-only.
    if (c.type === 'STANDARD' && final.season > clock.signingCapYear && term.every(y => y.optionType === 'NONE'))
      add(c, 'EXTENSION', lastDecisionDay(authority.value.regularSeasonStartAt, false), 'Sourced offseason extension window ends before the regular season. Review eligibility in the extension desk; no signing is automatic.');
  }
  if (!out.length) return out;
  const names = new Map(save.db.select({ id: person.id, first: person.firstName, last: person.lastName })
    .from(person).where(inArray(person.id, [...new Set(out.map(d => d.playerId))])).all()
    .map(p => [p.id, `${p.first} ${p.last}`]));
  return out.map(d => ({ ...d, name: names.get(d.playerId) ?? d.playerId }));
}

/** Show the same decision clocks before Continue encounters them, without generating inbox mail. */
export function upcomingDeadlineReminders(save: SaveHandle, date: string): DeadlineReminder[] {
  const through = addDays(date as IsoDate, 7);
  const rollover = `${extensionClock(date).signingCapYear + 1}-07-01` as IsoDate;
  const reminders = through < rollover
    ? deadlineReminders(save, date, through)
    : [...deadlineReminders(save, date, addDays(rollover, -1)), ...deadlineReminders(save, rollover, through)];
  if (!reminders.length) return [];
  const dismissed = new Set(save.db.select().from(inboxMessage).where(eq(inboxMessage.from, 'Contract deadlines')).all()
    .filter(row => row.actions.some(a => a.kind === KIND && (a.payload as { dismissed?: boolean } | undefined)?.dismissed === true))
    .map(row => row.id));
  return reminders.filter(reminder => !dismissed.has(reminder.id));
}

/** Must share the caller's writer transaction, so blocked advances commit inbox entries normally. */
export function syncDeadlineReminders(save: SaveHandle, date: string): DeadlineReminder[] {
  const due = deadlineReminders(save, date), ids = new Set(due.map(d => d.id));
  const rows = save.db.select().from(inboxMessage).where(eq(inboxMessage.from, 'Contract deadlines')).all();
  for (const row of rows) if (!row.resolved && !ids.has(row.id)) save.db.update(inboxMessage).set({ resolved: true }).where(eq(inboxMessage.id, row.id)).run();
  const blocked: DeadlineReminder[] = [];
  for (const d of due) {
    const row = rows.find(r => r.id === d.id);
    const dismissed = (row?.actions.find(a => a.kind === KIND)?.payload as { dismissed?: boolean } | undefined)?.dismissed === true;
    if (dismissed) continue; // Explicit dismissals survive reload and deterministic replay.
    if (row?.resolved) save.db.update(inboxMessage).set({ resolved: false, read: false }).where(eq(inboxMessage.id, row.id)).run();
    if (!row) save.db.insert(inboxMessage).values({ id: d.id, date, category: 'LEAGUE', from: 'Contract deadlines', subject: `Deadline today: ${d.name}`,
      body: `${d.detail}\nContinue is blocked until you resolve this decision or explicitly dismiss this reminder. Dismissal permits the deadline to pass; it makes no contract decision.`,
      actions: [{ id: 'review', label: 'Review contract', kind: KIND, payload: d }], read: false, resolved: false }).run();
    blocked.push(d);
  }
  return blocked;
}

export function dismissDeadlineReminder(save: SaveHandle, id: string): boolean {
  return save.sqlite.transaction(() => {
    const row = save.db.select().from(inboxMessage).where(eq(inboxMessage.id, id)).get();
    if (!row?.actions.some(a => a.kind === KIND)) return false;
    save.db.update(inboxMessage).set({ resolved: true, actions: row.actions.map(a => a.kind === KIND ? { ...a, payload: { ...(a.payload as DeadlineReminder), dismissed: true } } : a) }).where(eq(inboxMessage.id, id)).run();
    return true;
  }).immediate();
}

/** One schedule read per advance; ordinary processed days pay only a Set date check.
 * Include all saved custom triggers so a same-advance trade cannot hide a newly acquired deadline. */
export function deadlineReminderGate(save: SaveHandle, from: string): (date: string) => boolean {
  const m = savedMetaColumnsIfAny(save);
  if (!m?.userTeamId) return () => false;
  const dates = new Set<string>();
  for (const y of save.db.select({ dates: contractYear.guaranteeTriggerDates }).from(contractYear).all()) for (const d of y.dates ?? []) dates.add(d);
  const capYear = extensionClock(from).signingCapYear;
  for (const year of [capYear, capYear + 1]) {
    dates.add(buildLeagueCalendar(year).keyDates.waiveForGuarantee);
    const last = lastRegularSeasonGame(save, year, m.userTeamId);
    if (last) dates.add(last.date);
    const w = windows(save, year === capYear ? from : `${year}-07-01`);
    if (w.status === 'KNOWN') for (const day of [lastDecisionDay(w.value.rookieExtensionCloseAt, true), lastDecisionDay(w.value.regularSeasonStartAt, false)]) if (day) dates.add(day);
  }
  const open = save.db.select().from(inboxMessage).where(eq(inboxMessage.from, 'Contract deadlines')).all().some(r => !r.resolved);
  let first = true;
  return date => {
    const check = dates.has(date) || (first && open);
    first = false;
    return check && save.sqlite.transaction(() => syncDeadlineReminders(save, date).length > 0).immediate();
  };
}
