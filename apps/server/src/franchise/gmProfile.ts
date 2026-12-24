import { asc, eq, or } from 'drizzle-orm';
import { game, manager, playoffSeries, saveMeta, season, team, teamApronHistory, teamSeasonSnapshot, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { seasonTaxAssessment } from '../offseason/seasonTaxAssessment.js';
import { readGmTenure } from './gmCareer.js';

type RecordLine = { wins: number; losses: number; winPct: number | null };
const record = (wins: number, losses: number): RecordLine => ({ wins, losses, winPct: wins + losses ? wins / (wins + losses) : null });
export interface GmLedgerRow {
  season: number; teamId: string; teamName: string; attributed: boolean;
  regularSeason: RecordLine | null; playoffs: RecordLine | null;
  careerRegularSeason: RecordLine | null; careerPlayoffs: RecordLine | null;
  seed: number | null; playoffResult: string | null;
  payroll: number | null; apronTier: string | null; luxuryTaxPaid: number | null; netRating: number | null;
  championship: boolean | null; finalsAppearance: boolean | null;
}
export interface GmProfileDto {
  name: string; asOf: string; tenureStart: string | null; attribution: 'VERIFIED' | 'UNAVAILABLE';
  career: { regularSeason: RecordLine | null; playoffs: RecordLine | null; seasonsManaged: number; teamsLed: number; championships: number | null; finalsAppearances: number | null; executiveOfYear: null } | null;
  ledger: GmLedgerRow[]; notes: string[];
}

/** Read-only projection: no achievements or rows are written by opening this screen. */
export function gmProfileView(save: SaveHandle): GmProfileDto {
  const meta = save.db.select().from(saveMeta).get()!;
  const tenure = readGmTenure(meta.settings.gmCareer, meta.userTeamId);
  const verified = tenure !== null && tenure.startDate <= meta.currentDate;
  const franchise = meta.userTeamId ? save.db.select().from(team).where(eq(team.id, meta.userTeamId)).get() : undefined;
  const gm = meta.managerId ? save.db.select().from(manager).where(eq(manager.id, meta.managerId)).get() : undefined;
  const ledger: GmLedgerRow[] = [];
  if (franchise) {
    const stats = save.db.select().from(teamSeasonStats).where(eq(teamSeasonStats.teamId, franchise.id)).all();
    const games = save.db.select().from(game).where(or(eq(game.homeTeamId, franchise.id), eq(game.awayTeamId, franchise.id))).all();
    const series = save.db.select().from(playoffSeries).where(or(eq(playoffSeries.highSeedTeamId, franchise.id), eq(playoffSeries.lowSeedTeamId, franchise.id))).all();
    const snapshots = save.db.select().from(teamSeasonSnapshot).where(eq(teamSeasonSnapshot.teamId, franchise.id)).all();
    const aprons = save.db.select().from(teamApronHistory).where(eq(teamApronHistory.teamId, franchise.id)).all();
    const startSeason = verified ? Number(tenure.startDate.slice(0, 4)) - (Number(tenure.startDate.slice(5, 7)) < 7 ? 1 : 0) : null;
    const seasons = save.db.select().from(season).orderBy(asc(season.season)).all();
    for (const s of seasons) {
      if (startSeason !== null && s.season < startSeason) continue;
      const seasonGames = games.filter(g => g.season === s.season);
      const regular = stats.find(r => r.season === s.season && r.seasonType === 'REGULAR_SEASON');
      const playoffs = stats.find(r => r.season === s.season && r.seasonType === 'PLAYOFFS');
      const careerRecord = (type: 'REGULAR_SEASON' | 'PLAYOFFS') => {
        if (!verified) return null;
        const finals = seasonGames.filter(g => g.seasonType === type && g.status === 'FINAL');
        const total = type === 'REGULAR_SEASON' ? regular : playoffs;
        // Retained rollups cannot establish which games took place during a partial tenure.
        if (total && total.gp !== finals.length) return null;
        if (!total && !finals.length && s.season !== seasons.at(-1)?.season) return null;
        const played = finals.filter(g => g.date >= tenure.startDate && g.date <= meta.currentDate);
        if (played.some(g => g.homeScore === null || g.awayScore === null || g.homeScore === g.awayScore)) return null;
        const wins = played.filter(g => (g.homeTeamId === franchise.id) === (g.homeScore! > g.awayScore!)).length;
        return record(wins, played.length - wins);
      };
      const bracket = series.filter(r => r.season === s.season && ['R1', 'R2', 'CONF_FINALS', 'FINALS'].includes(r.round));
      const last = [...bracket].sort((a, b) => ['R1', 'R2', 'CONF_FINALS', 'FINALS'].indexOf(b.round) - ['R1', 'R2', 'CONF_FINALS', 'FINALS'].indexOf(a.round))[0];
      const first = bracket.find(r => r.round === 'R1');
      const finals = bracket.find(r => r.round === 'FINALS');
      const finalGames = finals ? seasonGames.filter(g => g.seriesId === finals.id) : [];
      const finalsAttributed = verified && finalGames.some(g => g.status === 'FINAL' && g.date >= tenure.startDate && g.date <= meta.currentDate);
      const trophyEvidenceMissing = !verified || (finals ? !finalsAttributed : s.season !== seasons.at(-1)?.season && (!last?.winnerTeamId || last.winnerTeamId === franchise.id));
      const assessment = seasonTaxAssessment(save, s.season);
      const tax = assessment?.status === 'ASSESSED' ? assessment.teams[franchise.id] : undefined;
      const snapshot = snapshots.find(r => r.season === s.season);
      ledger.push({ season: s.season, teamId: franchise.id, teamName: `${franchise.city} ${franchise.name}`, attributed: verified,
        regularSeason: regular ? record(regular.w, regular.l) : null, playoffs: playoffs ? record(playoffs.w, playoffs.l) : null,
        careerRegularSeason: careerRecord('REGULAR_SEASON'), careerPlayoffs: careerRecord('PLAYOFFS'),
        seed: first ? (first.highSeedTeamId === franchise.id ? first.highSeed : first.lowSeed) : null,
        playoffResult: last ? last.round === 'FINALS' && last.winnerTeamId === franchise.id ? 'Champions' : `${last.round}: ${last.winnerTeamId === null ? 'In progress' : last.winnerTeamId === franchise.id ? 'Advanced' : 'Eliminated'}` : null,
        payroll: tax?.salary ?? snapshot?.endOfSeasonSalary ?? null, apronTier: aprons.find(r => r.season === s.season)?.status ?? null,
        luxuryTaxPaid: tax?.taxBill ?? null, netRating: regular?.netRtg ?? null,
        championship: trophyEvidenceMissing ? null : finalsAttributed && finals?.winnerTeamId === franchise.id,
        finalsAppearance: trophyEvidenceMissing ? null : finalsAttributed });
    }
  }
  const sum = (key: 'careerRegularSeason' | 'careerPlayoffs') => ledger.some(r => r[key] === null) ? null : record(
    ledger.reduce((n, r) => n + r[key]!.wins, 0), ledger.reduce((n, r) => n + r[key]!.losses, 0));
  return { name: gm?.name ?? 'Your GM', asOf: meta.currentDate, tenureStart: verified ? tenure.startDate : null,
    attribution: verified ? 'VERIFIED' : 'UNAVAILABLE',
    career: verified && franchise ? { regularSeason: sum('careerRegularSeason'), playoffs: sum('careerPlayoffs'), seasonsManaged: ledger.length, teamsLed: 1,
      championships: ledger.some(r => r.championship === null) ? null : ledger.filter(r => r.championship).length,
      finalsAppearances: ledger.some(r => r.finalsAppearance === null) ? null : ledger.filter(r => r.finalsAppearance).length, executiveOfYear: null } : null,
    ledger, notes: ['Career records count only recorded games within verified tenure; play-in games are excluded. Franchise records and net ratings cover the whole recorded season.',
      'Payroll and apron tier use saved season-end evidence. Luxury tax is shown only for a completed saved assessment.',
      'Executive of the Year is unavailable: no award producer exists. Signature-move WAR grades remain ungraded.',
      ...(!verified ? ['Tenure evidence is unavailable for this save. Franchise rows are unattributed; no career achievements have been inferred.'] : [])] };
}
