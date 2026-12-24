import { deriveSeed, Rng } from '@nba/core';
import { AGENCY_RULES, agencyLeverage } from '../../agencies/service.js';
import { person, prospect, prospectHidden, saveMeta, scoutingObservation, staff, type SaveHandle } from '@nba/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { DraftActionError, immediate } from '../select.js';
import { activeDraftYear } from '../service.js';
import { scoutingGateReason } from './service.js';

/**
 * P10-3 medical fog of war. Every number here is a GAME convention.
 *
 * Hidden truth: knee/back/foot durability (0–100, higher = healthier) and chronic degenerative risk
 * (0–100, higher = worse). They are a pure function of fields the draft generator already persists
 * (prospect seed, true `durability` rating, `injuryProneness`), so no table or migration is needed
 * and old classes get the same values on every read.
 *
 * Public view: each team sees one A–F grade whose noise shrinks with its medical staff rating
 * (SD = (100 − rating) / 4). A private exam (15 per team per draft) reveals the truth and red flags;
 * it is persisted as a `MEDICAL` scouting observation, which the skill-estimate model ignores.
 */
export const MEDICAL_MODEL = 'P10_3_MEDICAL_V1';
export const MEDICAL_EXAMS_PER_DRAFT = 15;
export const RED_FLAG_DURABILITY = 45;
export const RED_FLAG_CHRONIC = 60;
const BASELINE_STAFF_RATING = 50;
const MEDICAL_ROLES = ['HEAD_ATHLETIC_TRAINER', 'TEAM_PHYSICIAN'] as const;

export interface MedicalTruth { knee: number; back: number; foot: number; chronic: number }
export type MedicalGrade = 'A' | 'B' | 'C' | 'D' | 'F';
export type RedFlag = 'KNEE' | 'BACK' | 'FOOT' | 'CHRONIC';

const clamp = (v: number) => Math.max(0, Math.min(100, Math.round(v)));

export function prospectMedical(seed: number, trueDurability: number, injuryProneness: number): MedicalTruth {
  const r = new Rng(deriveSeed(seed, 'medical', MEDICAL_MODEL));
  // Proneness 0.35 is the generator's mean; each 0.1 above it costs ~3 points on every joint.
  const center = trueDurability - (injuryProneness - 0.35) * 30;
  return {
    knee: clamp(r.nextNormal(center, 8)), back: clamp(r.nextNormal(center, 8)), foot: clamp(r.nextNormal(center, 8)),
    chronic: clamp(injuryProneness * 100 + r.nextNormal(0, 8)),
  };
}

/** The weakest link decides: the worst joint or the inverse of chronic risk. */
export const medicalHealth = (m: MedicalTruth) => Math.min(m.knee, m.back, m.foot, 100 - m.chronic);

export const gradeOf = (v: number): MedicalGrade => (v >= 85 ? 'A' : v >= 70 ? 'B' : v >= 55 ? 'C' : v >= 40 ? 'D' : 'F');

export function redFlags(m: MedicalTruth): RedFlag[] {
  const out: RedFlag[] = [];
  if (m.knee < RED_FLAG_DURABILITY) out.push('KNEE');
  if (m.back < RED_FLAG_DURABILITY) out.push('BACK');
  if (m.foot < RED_FLAG_DURABILITY) out.push('FOOT');
  if (m.chronic > RED_FLAG_CHRONIC) out.push('CHRONIC');
  return out;
}

/** A team's public grade: stable per team, prospect and draft; better staff = less noise. */
export function publicMedicalGrade(saveSeed: number, teamId: string, year: number, prospectId: string, m: MedicalTruth, staffRating: number): MedicalGrade {
  const sd = (100 - Math.max(0, Math.min(100, staffRating))) / 4;
  return gradeOf(new Rng(deriveSeed(saveSeed, 'medical-grade', teamId, year, prospectId)).nextNormal(medicalHealth(m), sd));
}

/** Best medical rating among the team's trainer and physician; 50 when it has neither. */
export function teamMedicalStaffRating(save: SaveHandle, teamId: string): number {
  const rows = save.db.select().from(staff).where(and(eq(staff.teamId, teamId), inArray(staff.role, [...MEDICAL_ROLES]))).all();
  const ratings = rows.map((r) => r.ratings.medical).filter((v): v is number => typeof v === 'number');
  return ratings.length ? Math.max(...ratings) : BASELINE_STAFF_RATING;
}

function classTruths(save: SaveHandle, year: number): Map<string, { name: string; truth: MedicalTruth }> {
  const rows = save.db.select({ p: prospect, h: prospectHidden, pe: person }).from(prospect)
    .innerJoin(prospectHidden, eq(prospectHidden.prospectId, prospect.personId)).innerJoin(person, eq(person.id, prospect.personId))
    .where(and(eq(prospect.draftYearEligible, year), eq(prospect.withdrawn, false))).all();
  return new Map(rows.map(({ p, h, pe }) => [p.personId, {
    name: `${pe.firstName} ${pe.lastName}`.trim(),
    truth: prospectMedical(p.seed, h.trueRatings.durability ?? 50, h.injuryProneness),
  }]));
}

type ExamReadings = MedicalTruth;
function teamExams(save: SaveHandle, teamId: string, ids: ReadonlySet<string>): Map<string, { date: string; truth: MedicalTruth }> {
  const out = new Map<string, { date: string; truth: MedicalTruth }>();
  for (const o of save.db.select().from(scoutingObservation).where(and(eq(scoutingObservation.teamId, teamId), eq(scoutingObservation.type, 'MEDICAL'))).all()) {
    if (ids.has(o.subjectId)) out.set(o.subjectId, { date: o.date, truth: o.readings as unknown as ExamReadings });
  }
  return out;
}

export interface ProspectMedicalDto {
  prospectId: string; grade: MedicalGrade; examined: boolean;
  /** Present only after your private exam. */
  exam: { date: string; knee: number; back: number; foot: number; chronic: number; redFlags: RedFlag[] } | null;
}
export interface MedicalViewDto { year: number; staffRating: number; examsUsed: number; examsLimit: number; prospects: ProspectMedicalDto[] }

/** The user team's medical view of the upcoming class. Read only; never reveals unexamined truth. */
export function medicalView(save: SaveHandle): MedicalViewDto | null {
  if (scoutingGateReason(save)) return null;
  const meta = save.db.select().from(saveMeta).get()!;
  if (!meta.userTeamId) return null;
  const year = activeDraftYear(save);
  const truths = classTruths(save, year);
  const exams = teamExams(save, meta.userTeamId, new Set(truths.keys()));
  const staffRating = teamMedicalStaffRating(save, meta.userTeamId);
  return {
    year, staffRating, examsUsed: exams.size, examsLimit: MEDICAL_EXAMS_PER_DRAFT,
    prospects: [...truths].sort(([a], [b]) => a.localeCompare(b)).map(([id, { truth }]) => {
      const e = exams.get(id);
      return { prospectId: id, grade: publicMedicalGrade(meta.saveSeed, meta.userTeamId!, year, id, truth, staffRating), examined: !!e,
        exam: e ? { date: e.date, ...e.truth, redFlags: redFlags(e.truth) } : null };
    }),
  };
}

/** Private medical exam for the user team: one per prospect, MEDICAL_EXAMS_PER_DRAFT per draft. */
export function examineProspect(save: SaveHandle, prospectId: string): ProspectMedicalDto {
  return immediate(save, () => {
    const reason = scoutingGateReason(save);
    if (reason) throw new DraftActionError(409, 'SCOUTING_NOT_OPEN', reason);
    const meta = save.db.select().from(saveMeta).get()!;
    if (!meta.userTeamId) throw new DraftActionError(403, 'NOT_USER_SCOUT', 'No user team is set.');
    const year = activeDraftYear(save);
    const truths = classTruths(save, year);
    const target = truths.get(prospectId);
    if (!target) throw new DraftActionError(404, 'UNKNOWN_TARGET', 'That prospect is not in this draft class.');
    const exams = teamExams(save, meta.userTeamId, new Set(truths.keys()));
    if (exams.has(prospectId)) throw new DraftActionError(409, 'ALREADY_EXAMINED', `${target.name} has already had your medical exam.`);
    if (exams.size >= MEDICAL_EXAMS_PER_DRAFT) throw new DraftActionError(409, 'EXAM_LIMIT', `All ${MEDICAL_EXAMS_PER_DRAFT} private medical exams for this draft are used.`);
    // P11-1: a soured agency keeps its clients out of this franchise's private medical exams.
    if (agencyLeverage(save, prospectId, meta.userTeamId).boycottsMedical) throw new DraftActionError(409, 'AGENCY_BOYCOTT', `${target.name}'s agency is refusing your private medical exam (relationship below ${AGENCY_RULES.retaliationBelow}).`);
    save.db.insert(scoutingObservation).values({
      id: `medical-${year}-${meta.userTeamId}-${prospectId}`, teamId: meta.userTeamId, scoutId: null, subjectId: prospectId, type: 'MEDICAL',
      date: meta.currentDate, evidenceWeight: 1, readings: { ...target.truth } as unknown as Record<string, number>,
    }).run();
    const staffRating = teamMedicalStaffRating(save, meta.userTeamId);
    return { prospectId, grade: publicMedicalGrade(meta.saveSeed, meta.userTeamId, year, prospectId, target.truth, staffRating), examined: true,
      exam: { date: meta.currentDate, ...target.truth, redFlags: redFlags(target.truth) } };
  });
}
