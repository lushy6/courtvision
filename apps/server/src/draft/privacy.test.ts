import { bigBoard, game, openSaveDb, person, player, playerAttributes, playerPhysical, prospectHidden, rosterSlot, scoutingObservation } from '@nba/schema';
import { eq, isNull } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { SaveReader } from '../save/readModel.js';
import { selectProspect, simulateDraft } from './select.js';
import { changes, cleanup, fixture, insertFinancialsRow, tempPath, track } from './testFixture.js';
import { draftBoardView } from './views.js';
import Fastify from 'fastify';
import { registerDraftRoutes } from './routes.js';
import { draftRoomView } from './room.js';

afterEach(cleanup);

it('reports only the managed team scouting activity from the all-team pass', async () => {
  const save = fixture();
  const app = Fastify();
  registerDraftRoutes(app, save);
  try {
    const response = await app.inject({ method: 'POST', url: '/api/scouting/pass' });
    expect(response.statusCode).toBe(200);
    expect(response.json().result).toEqual({ date: '2027-06-20', departmentsCreated: 1,
      assignmentsCreated: 0, observations: 0, userObservations: 0 });
    // Other teams still do their private work; only the public response is filtered.
    expect((save.sqlite.prepare('SELECT count(*) AS n FROM scouting_observation').get() as { n: number }).n).toBeGreaterThan(0);
    const replay = await app.inject({ method: 'POST', url: '/api/scouting/pass' });
    expect(replay.json().result).toEqual({ date: '2027-06-20', departmentsCreated: 0,
      assignmentsCreated: 0, observations: 0, userObservations: 0 });
    const assignment = await app.inject({ method: 'POST', url: '/api/scouting/assign', payload: {
      scoutId: response.json().scouting.scouts[0].id, targetType: 'EVENT', targetId: 'COMBINE-2027' } });
    expect(assignment.statusCode).toBe(200);
    const own = await app.inject({ method: 'POST', url: '/api/scouting/pass' });
    expect(own.json().result).toEqual({ date: '2027-06-20', departmentsCreated: 0,
      assignmentsCreated: 0, observations: 160, userObservations: 160 });
  } finally { await app.close(); }
});

it.each(['CPU', 'USER'])('keeps promoted %s prospect truth out of player and roster HTTP DTOs without changing simulation ratings', async owner => {
  const path = tempPath();
  const save = fixture({ path });
  insertFinancialsRow(save, 2026, []);
  const media = draftBoardView(save, 2027);
  const cpu = simulateDraft(save, 'to-user');
  const room = draftRoomView(save);
  const selection = owner === 'CPU' ? cpu.selections[0]! : selectProspect(save, {
    pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
  const id = selection.playerId;
  save.db.insert(rosterSlot).values({ id: `privacy-${id}`, teamId: selection.teamId, playerId: id, slotType: 'STANDARD', since: '2027-06-20', twoWayActiveGames: 0, isInactive: false }).run();
  // Existing player contracts remain rated: only retained prospect provenance triggers filtering.
  const veteranId = 'existing-player';
  save.db.insert(person).values({ ...save.db.select().from(person).where(eq(person.id, id)).get()!, id: veteranId }).run();
  save.db.insert(player).values({ ...save.db.select().from(player).where(eq(player.personId, id)).get()!, personId: veteranId, yos: 5 }).run();
  save.db.insert(playerPhysical).values({ ...save.db.select().from(playerPhysical).where(eq(playerPhysical.playerId, id)).get()!, playerId: veteranId }).run();
  for (const attr of save.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, id)).all()) {
    save.db.insert(playerAttributes).values({ ...attr, playerId: veteranId }).run();
  }
  save.db.insert(rosterSlot).values({ id: 'privacy-veteran', teamId: selection.teamId, playerId: veteranId,
    slotType: 'STANDARD', since: '2026-07-01', twoWayActiveGames: 0, isInactive: false }).run();
  // This draft-only fixture has a persisted schedule so startup need not generate a league season.
  save.db.insert(game).values({ id: 'privacy-game', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-06-21',
    homeTeamId: 'T00', awayTeamId: 'T01', neutralSite: false, status: 'SCHEDULED', isPlayoffs: false,
    isCupGame: false, userInvolved: false }).run();
  const app = buildApp(save);
  try {
    const read = async () => {
      const player = await app.inject(`/api/players/${id}`);
      const roster = await app.inject(`/api/teams/${selection.teamId}/roster`);
      expect(player.statusCode).toBe(200);
      expect(roster.statusCode).toBe(200);
      return { player: player.json(), roster: roster.json() };
    };
    const before = changes(save);
    const first = await read();
    const veteran = (await app.inject(`/api/players/${veteranId}`)).json();
    expect(veteran.attributes.length).toBeGreaterThan(0);
    expect(veteran.categories).not.toBeNull();
    expect(veteran.development).not.toBeNull();
    expect(veteran.potential).toBe(new SaveReader(save).ratings([veteranId]).get(veteranId)!.potential);
    expect(first.player).toMatchObject({ overall: media.prospects.find(p => p.id === id)!.estimatedOverall,
      potential: null, categories: null, development: null, attributes: [] });
    expect(first.roster.players.find((p: { id: string }) => p.id === id)).toMatchObject({ overall: first.player.overall, potential: null });
    expect(changes(save)).toBe(before);
    const internal = new SaveReader(save).ratings([id]).get(id);
    save.db.update(playerAttributes).set({ current: 99, potential: 100 }).where(eq(playerAttributes.playerId, id)).run();
    save.db.update(prospectHidden).set({ potentialPeak: 100 }).where(eq(prospectHidden.prospectId, id)).run();
    expect(new SaveReader(save).ratings([id]).get(id)).not.toEqual(internal);
    expect(await read()).toEqual(first);
    const backup = `${path}.backup`;
    await save.sqlite.backup(backup);
    const reopened = track(openSaveDb(backup));
    expect(new SaveReader(reopened).player(id)).toEqual(first.player);
    expect(new SaveReader(reopened).roster(selection.teamId)).toEqual(first.roster);
    save.db.delete(bigBoard).where(isNull(bigBoard.teamId)).run();
    const missing = await read();
    expect(missing.player).toMatchObject({ overall: null, potential: null, development: null, categories: null, attributes: [] });
    expect(missing.roster.players.find((p: { id: string }) => p.id === id)).toMatchObject({ overall: null, potential: null });
  } finally { await app.close(); }
});

it('ignores foreign-team selectors and private evidence in draft and scouting reads', async () => {
  const save = fixture();
  const app = Fastify();
  registerDraftRoutes(app, save);
  try {
    await app.inject({ method: 'POST', url: '/api/scouting/pass' });
    const routes = ['/api/draft', '/api/draft/room', '/api/draft/rights', '/api/scouting', '/api/scouting/board'];
    const before = await Promise.all(routes.map(url => app.inject(url)));
    save.db.update(scoutingObservation).set({ readings: { POTENTIAL: 100 }, evidenceWeight: 100 })
      .where(eq(scoutingObservation.teamId, 'T00')).run();
    save.db.update(prospectHidden).set({ potentialPeak: 99 }).run();
    const count = changes(save);
    for (const [i, url] of routes.entries()) {
      const response = await app.inject(`${url}?teamId=T00&userTeamId=T00`);
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(before[i]!.body);
      for (const key of ['trueRatings', 'potentialPeak', 'valueComponents', 'readings', 'evidenceWeight', 'biases']) {
        expect(response.body).not.toContain(`"${key}"`);
      }
    }
    expect(changes(save)).toBe(count);
  } finally { await app.close(); }
});



