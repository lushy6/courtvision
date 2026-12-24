import type { FastifyInstance } from 'fastify';
import { person, player, type SaveHandle } from '@nba/schema';
import type { FranchiseMuseumDto } from '../api/types.js';
import { recordedCups } from './cupHonors.js';
import { historyArchiveView } from './archive.js';
import { playerAccoladesView } from './playerAccolades.js';
import { franchiseHistory, franchiseMuseumHistory } from './franchiseHistory.js';
import { rafters } from './jerseyRetirement.js';
import { readLeagueHistoryDisplayBaseline } from './leagueHistoryBaseline.js';
import { changeJersey, jerseyOptions, JerseyError } from './jerseyNumbers.js';

export function registerHistoryRoutes(app: FastifyInstance, save: SaveHandle) {
  app.get<{ Params: { id: string } }>('/api/players/:id/jersey', async (req, reply) => {
    try { return jerseyOptions(save, req.params.id); }
    catch (error) { if (error instanceof JerseyError) return reply.code(error.status).send({ error: error.message }); throw error; }
  });
  app.post<{ Params: { id: string }; Body: { number?: unknown } }>('/api/players/:id/jersey', async (req, reply) => {
    try { return changeJersey(save, req.params.id, req.body?.number); }
    catch (error) { if (error instanceof JerseyError) return reply.code(error.status).send({ error: error.message }); throw error; }
  });
  app.get<{ Params: { id: string } }>('/api/history/franchises/:id', async req => {
    const teamId = req.params.id;
    const { history, inProgressSeason } = franchiseMuseumHistory(save, teamId);
    const snapshot = readLeagueHistoryDisplayBaseline(save);
    const players = new Set(save.db.select({ id: player.personId }).from(player).all().map(p => p.id));
    return { baseline: snapshot?.franchises.find(f => f.teamId === teamId) ?? null,
      baselineContext: snapshot ? { baselineVersion: snapshot.baselineVersion, throughSeason: snapshot.throughSeason, cutoffDate: snapshot.cutoffDate,
        sources: snapshot.sources, leagueRestrictions: snapshot.leagueRestrictions, conferenceTitlePolicy: snapshot.conferenceTitlePolicy } : null,
      people: Object.fromEntries(save.db.select({ id: person.id, first: person.firstName, last: person.lastName }).from(person).all().map(p => [p.id, { name: `${p.first} ${p.last}`.trim(), isPlayer: players.has(p.id) }])),
      cupTitles: Object.entries(recordedCups(save)).filter(([, cup]) => cup.winnerTeamId === teamId).map(([season]) => Number(season)).sort((a, b) => a - b),
      history,
      rafters: Object.values(rafters(save)).filter(r => r.teamId === teamId),
      inProgressSeason } satisfies FranchiseMuseumDto;
  });
  app.get<{ Params: { id: string } }>('/api/history/players/:id', async (req, reply) => {
    const view = playerAccoladesView(save, req.params.id);
    return view ?? reply.code(404).send({ error: 'Player not found' });
  });
  app.get<{ Querystring: { season?: string } }>('/api/history', async (req, reply) => {
    const value = req.query.season;
    if (value !== undefined && !/^\d{4}$/.test(value)) return reply.code(400).send({ error: 'Season must be a four-digit start year' });
    try { return historyArchiveView(save, value === undefined ? undefined : Number(value)); }
    catch (error) { if (error instanceof RangeError) return reply.code(404).send({ error: error.message }); throw error; }
  });
}
