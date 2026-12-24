import { person, prospectHidden, scoutingObservation, season, staff } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, expectAction, fixture, USER } from '../testFixture.js';
import {
  examineProspect, gradeOf, MEDICAL_EXAMS_PER_DRAFT, medicalHealth, medicalView, prospectMedical, publicMedicalGrade, redFlags,
} from './medical.js';
import { runScoutingPass, scoutingView } from './service.js';

afterEach(cleanup);

describe('P10-3 medical model', () => {
  it('is deterministic, bounded and worse for injury-prone bodies', () => {
    expect(prospectMedical(7, 70, 0.3)).toEqual(prospectMedical(7, 70, 0.3));
    let sound = 0, prone = 0;
    for (let s = 1; s <= 200; s++) {
      const a = prospectMedical(s, 70, 0.2), b = prospectMedical(s, 70, 0.7);
      for (const v of Object.values(a)) expect(v).toBeGreaterThanOrEqual(0), expect(v).toBeLessThanOrEqual(100);
      sound += medicalHealth(a); prone += medicalHealth(b);
    }
    expect(prone / 200).toBeLessThan(sound / 200 - 10);
    expect(redFlags({ knee: 30, back: 80, foot: 80, chronic: 70 })).toEqual(['KNEE', 'CHRONIC']);
    expect([gradeOf(90), gradeOf(72), gradeOf(56), gradeOf(41), gradeOf(10)]).toEqual(['A', 'B', 'C', 'D', 'F']);
  });

  it('a better medical staff misgrades less often', () => {
    const miss = (rating: number) => {
      let n = 0;
      for (let s = 1; s <= 300; s++) {
        const m = prospectMedical(s, 65, 0.35);
        if (publicMedicalGrade(41, 'BOS', 2027, `p${s}`, m, rating) !== gradeOf(medicalHealth(m))) n++;
      }
      return n;
    };
    expect(miss(95)).toBeLessThan(miss(30));
    expect(publicMedicalGrade(41, 'BOS', 2027, 'p1', prospectMedical(1, 65, 0.35), 50))
      .toBe(publicMedicalGrade(41, 'BOS', 2027, 'p1', prospectMedical(1, 65, 0.35), 50));
  });
});

describe('P10-3 private medical exam', () => {
  it('hides the truth until examined, reveals it after, and enforces one exam per prospect and the draft limit', () => {
    const save = fixture(); runScoutingPass(save);
    const before = medicalView(save)!;
    expect(before.examsUsed).toBe(0);
    expect(before.prospects.every((p) => p.exam === null)).toBe(true);
    expect(JSON.stringify(before)).not.toMatch(/"knee"|"chronic"/);

    const board0 = scoutingView(save).board;
    const ids = board0.map((b) => b.prospectId);
    const first = examineProspect(save, ids[0]!);
    const h = save.db.select().from(prospectHidden).where(eq(prospectHidden.prospectId, ids[0]!)).get()!;
    const p = save.db.select().from(scoutingObservation).where(eq(scoutingObservation.type, 'MEDICAL')).all();
    expect(p).toHaveLength(1);
    expect(first.exam).toMatchObject({ knee: expect.any(Number), redFlags: expect.any(Array) });
    expect(h.injuryProneness).toBeGreaterThanOrEqual(0);
    expect(medicalView(save)!.prospects.find((x) => x.prospectId === ids[0])!.exam).toEqual(first.exam);
    expectAction(() => examineProspect(save, ids[0]!), 409, 'ALREADY_EXAMINED');
    expectAction(() => examineProspect(save, 'nobody'), 404, 'UNKNOWN_TARGET');

    for (const id of ids.slice(1, MEDICAL_EXAMS_PER_DRAFT)) examineProspect(save, id);
    expect(medicalView(save)!.examsUsed).toBe(MEDICAL_EXAMS_PER_DRAFT);
    expectAction(() => examineProspect(save, ids[MEDICAL_EXAMS_PER_DRAFT]!), 409, 'EXAM_LIMIT');
    // Exams are private evidence, not scouting coverage: the skills board is unchanged by them.
    expect(scoutingView(save).board.find((b) => b.prospectId === ids[0])).toEqual(board0[0]);
  });

  it('is closed outside the scouting window and uses the team medical staff rating', () => {
    const save = fixture(); runScoutingPass(save);
    const pid = scoutingView(save).board[0]!.prospectId;
    expect(medicalView(save)!.staffRating).toBe(50); // no trainer or physician: baseline
    save.db.insert(person).values({ id: 'doc', firstName: 'Team', lastName: 'Physician', kind: 'STAFF', birthDate: '1975-01-01', nationality: ['USA'] }).run();
    save.db.insert(staff).values({ id: 'doc-staff', personId: 'doc', role: 'TEAM_PHYSICIAN', teamId: USER, ratings: { medical: 92 }, salary: 500_000 }).run();
    expect(medicalView(save)!.staffRating).toBe(92);
    save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).run();
    expect(medicalView(save)).toBeNull();
    expectAction(() => examineProspect(save, pid), 409, 'SCOUTING_NOT_OPEN');
  });
});
