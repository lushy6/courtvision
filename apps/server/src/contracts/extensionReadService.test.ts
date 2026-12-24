import { afterEach, expect, it } from 'vitest';
import { openSaveDb, leagueFinancials, season, extensionOffer, contractExtension, inboxMessage, type SaveHandle } from '@nba/schema';
import { createHash } from 'node:crypto';
import { financialsRowFor } from '../draft/testFixture.js';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { readExtensions, previewExtension, extensionRuleInstant, extensionFingerprintCount } from './extensionReadService.js';
import { frontOfficeTasks } from '../frontOffice/rotationReview.js';
import { refreshMediaFeed } from '../media/feed.js';
import Fastify from 'fastify';
import { registerExtensionRoutes } from './extensionRoutes.js';
const saves: SaveHandle[] = [];
afterEach(() => saves.splice(0).forEach(s => s.close()));
function fixture() {
    const s = openSaveDb(':memory:');
    saves.push(s);
    s.sqlite.exec(`INSERT INTO team(id,abbrev,city,name,conference,division,bae_used_seasons,designated_player_slots_used) VALUES('T','TT','Test','Team','EAST','ATLANTIC','[]',0);
 INSERT INTO save_meta(id,name,save_seed,engine_version,schema_version,user_team_id,current_date,day_index,settings,created_at) VALUES('save','Test',1,'test',5,'T','2026-11-12',0,'{}','2026-11-12');
 INSERT INTO person(id,first_name,last_name,nationality,kind) VALUES('P','Test','Player','[]','PLAYER');
 INSERT INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES('P','[]',4,0,'HEALTHY');
 INSERT INTO roster_slot(id,team_id,player_id,slot_type,since,two_way_active_games,is_inactive) VALUES('R','T','P','STANDARD','2026-07-01',0,0);
 INSERT INTO contract(id,player_id,team_id,type,mechanism,signed_date,start_season,trade_kicker_waived,is_designated,conditional_max_clause,poison_pill_active,over38_adjust,signed_via_sign_and_trade,offer_sheet_arenas_averaging) VALUES('C','P','T','STANDARD','CAP_ROOM','2026-07-01',2026,0,0,0,0,0,0,0);
 INSERT INTO contract_year(id,contract_id,team_id,season,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type,likely_bonus,unlikely_bonus,is_reimbursed_min) VALUES('Y','C','T',2026,10000000,10000000,10000000,'FULL',10000000,'NONE',0,0,0);`);
    return s;
}
it('reads unknown imported history honestly and preview/read are deterministic without writes', () => {
    const s = fixture(), before = s.sqlite.prepare('SELECT total_changes() n').get();
    const view = readExtensions(s);
    expect(readExtensions(s)).toEqual(view);
    const input = { playerId: 'P', contractId: 'C', expectedVersion: view.stateVersion, firstSeason: 2027, salaries: [12000000, 12960000] };
    const p = previewExtension(s, input);
    expect(previewExtension(s, input)).toEqual(p);
    expect(p.legal).toBe(false);
    expect(p.blockers.some(b => b.code === 'EXTENSION_HISTORY_EVIDENCE_REQUIRED')).toBe(true);
    expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
});
function trust(s: SaveHandle) {
    const at = '2026-11-12T17:01:00.000Z';
    const row = (id: string, kind: string, payload: unknown, subjectId = 'P', contractId: string | null = 'C', season: number | null = null) => ({ id, kind, subjectId, contractId, season, effectiveAt: at, status: 'KNOWN', payload, reason: null, supersedesId: null });
    const history = { playerId: 'P', teamId: 'T', originalExecutedOn: '2024-07-01', originalTermSeasons: [2024, 2025, 2026], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'T', firstContractSeason: 2022, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: 2022, through: at, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: [2024, 2025, 2026].map(season => ({ season, baseSalary: 10000000, capHit: 10000000, taxHit: 10000000, guaranteeType: 'FULL', guaranteeAmount: 10000000, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 })) };
    const evidence = [row('history', 'CONTRACT_HISTORY', history), row('service', 'SERVICE_HISTORY', { playerId: 'P', yosAtSigning: 4, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: 2022, through: at, creditPolicyRef: 'fixture:service' }), row('average', 'ESTIMATED_AVERAGE', { season: 2026, amount: 10000000 }, 'LEAGUE', null, 2026), row('windows', 'EXTENSION_WINDOWS', { offseasonStartAt: '2026-07-01T04:00:00.000Z', regularSeasonStartAt: '2026-10-20T23:00:00.000Z', rookieExtensionOpenAt: '2026-07-01T16:01:00.000Z', rookieExtensionCloseAt: '2026-10-19T22:00:00.000Z', lastCompletedRegularSeason: 2025, calendarVersion: 'fixture:calendar' }, 'LEAGUE', null, 2026), row('minimum', 'MINIMUM_SALARY', { contractFirstSeason: 2024, payableSeason: 2027, contractYear: 4, yos: 5, amount: 2000000, scaleRef: 'fixture:original-2024-matrix' }, 'P', 'C', 2027)];
    const content = 'Synthetic trusted fixture, not real League source';
    importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:complete', content, digest: createHash('sha256').update(content).digest('hex') }, recordedAt: at, evidence, accolades: [] });
    for (const year of [2026, 2027, 2028]) {
        s.db.insert(season).values({ season: year, phase: 'TRAINING_CAMP_PRESEASON' }).run();
        s.db.insert(leagueFinancials).values({ ...financialsRowFor(year, []), isProjection: year !== 2026 }).run();
    }
}
it('reads current extension eligibility and sourced draft rumors without fingerprinting or writing the save', () => {
    const s = fixture();
    expect(frontOfficeTasks(s).extensions).toEqual([]);
    trust(s);
    for (const [id, date, category, subject, teamId] of [
        ['draft', '2026-11-12', 'MEDIA', 'Test Team may move its draft pick', 'T'],
        ['league', '2026-11-11', 'MEDIA', 'Draft rumors: teams are discussing the order', null],
        ['trade', '2026-11-12', 'MEDIA', 'Teams are discussing a veteran', null],
        ['future', '2026-11-13', 'MEDIA', 'Future draft rumor', null],
        ['offer', '2026-11-12', 'TRADE', 'Draft-night offer', null],
    ] as const) s.db.insert(inboxMessage).values({ id, date, category, subject, from: 'League Insider', body: 'Insider report.',
        actions: teamId ? [{ id: 'team', label: 'Team picks', kind: 'DRAFT_RUMOR', payload: { teamId } }] : [], read: false, resolved: false }).run();
    const before = s.sqlite.serialize(), fingerprints = extensionFingerprintCount();
    const office = frontOfficeTasks(s);
    expect(office.extensions).toEqual([{ contractId: 'C', name: 'Test Player' }]);
    expect(office.draftRumors).toMatchObject([
        { date: '2026-11-12', author: 'League Insider', text: 'Test Team may move its draft pick — Insider report.', href: '/teams/T/picks' },
        { date: '2026-11-11', href: '/draft/room?view=order' },
    ]);
    expect(extensionFingerprintCount()).toBe(fingerprints);
    expect(s.sqlite.serialize()).toEqual(before);
    refreshMediaFeed(s);
    expect(frontOfficeTasks(s).draftRumors).toEqual(office.draftRumors);
    s.sqlite.exec("UPDATE save_meta SET current_date='2026-11-13'");
    expect(frontOfficeTasks(s).extensions).toEqual([]);
});
it('uses complete trusted original history over truncated raw import and computes exact fixed terms without writes', () => {
    const s = fixture();
    trust(s);
    const v = readExtensions(s), before = s.sqlite.serialize();
    const p = previewExtension(s, { playerId: 'P', contractId: 'C', expectedVersion: v.stateVersion, firstSeason: 2027, salaries: [12000000, 12960000] });
    expect(p.legal).toBe(true);
    expect(p.validation.derived?.countedExistingSeasons).toEqual([2026]);
    expect((p.proposal as unknown as { years: { baseSalary: number }[] }).years.map(y => y.baseSalary)).toEqual([12000000, 12960000]);
    expect(p.books[0]).toMatchObject({ season: 2026, before: 10000000, after: 10000000, delta: 0 });
    expect(p.books[1]).toMatchObject({ season: 2027, projected: true, available: true });
    expect(s.sqlite.serialize()).toEqual(before);
    // Editor finance panel: committed + holds reconcile to the server totals; league lines come from the season.
    const b1 = p.books[1] as unknown as { before: number; after: number; finance: { committedBefore: number; holdsBefore: number; committedAfter: number; holdsAfter: number; lines: { cap: number } } };
    const f = b1.finance;
    expect(f.committedBefore + f.holdsBefore).toBe(b1.before);
    expect(f.committedAfter + f.holdsAfter).toBe(b1.after);
    expect(f.lines.cap).toBe(financialsRowFor(2027, []).cap);
    // Interest: band + public reasons only; never the seeded draw, threshold, decision or odds.
    const json = JSON.stringify(p.interest);
    expect(json).not.toMatch(/seed|threshold|demand|draw|ACCEPT|REJECT|probab|\d{5,}/i);
    if (p.interest.available) expect(['NOT_INTERESTED', 'UNLIKELY', 'POSSIBLE', 'LIKELY', 'VERY_LIKELY']).toContain(p.interest.band);
    else expect(p.interest.reason).toMatch(/cannot be estimated/);
    const tooHigh = previewExtension(s, { playerId: 'P', contractId: 'C', expectedVersion: v.stateVersion, firstSeason: 2027, salaries: [12000000, 12960001] });
    expect(tooHigh.blockers.some(b => b.code === 'EXTENSION_ANNUAL_CHANGE')).toBe(true);
});
it('blocks absent distant authority, stale coverage, and unsupported milliseconds explicitly', () => {
    const s = fixture();
    trust(s);
    s.sqlite.exec('DELETE FROM league_financials WHERE season=2028');
    let p = previewExtension(s, { playerId: 'P', contractId: 'C', expectedVersion: readExtensions(s).stateVersion, firstSeason: 2027, salaries: [12000000, 12960000] });
    expect(p.blockers.some(b => b.code === 'EXTENSION_BOOK_AUTHORITY_REQUIRED')).toBe(true);
    // Plain summary names the missing year; a veteran fixed deal gets no percentage suggestion.
    const summary = p.blockers.find(b => b.code === 'EXTENSION_FIXED_TERMS_AUTHORITY')!;
    expect(summary.detail).toMatch(/2028-29 is not saved yet\.$/);
    s.sqlite.exec("UPDATE save_meta SET current_date='2026-11-13'");
    expect(readExtensions(s).contracts[0]?.history).toBe('UNKNOWN');
    expect(extensionRuleInstant('2026-11-12T17:01:00.000Z')).toBe('2026-11-12T17:01:00Z');
    expect(() => extensionRuleInstant('2026-11-12T17:01:00.001Z')).toThrow();
});
it('uses original-scale minimum for official resolution and blocks unimplemented salary reconciliation', () => {
    const s = fixture();
    trust(s);
    s.sqlite.exec('UPDATE league_financials SET is_projection=0,cap=40000000 WHERE season=2027');
    const p = previewExtension(s, { playerId: 'P', contractId: 'C', expectedVersion: readExtensions(s).stateVersion, firstSeason: 2027, salaries: [12000000] });
    expect(p.validation.derived?.startYearResolution).toMatchObject({ state: 'RESOLVED', applicableMinimumSalary: 2000000, firstYearSalary: 10500000 });
    expect(p.legal).toBe(false);
    expect(p.blockers.some(b => b.code === 'EXTENSION_SCHEDULE_RECONCILIATION_REQUIRED')).toBe(true);
    expect(p.books[1]).toMatchObject({ scheduleBasis: 'AGREED_TERMS_PROVISIONAL' });
});
it('exposes accepted unresolved commitments and blocks approval instead of losing exposure', () => {
    const s = fixture();
    trust(s);
    const snapshot = { version: 1 as const, data: {} };
    s.db.insert(extensionOffer).values({ id: 'O', teamId: 'T', playerId: 'P', contractId: 'C', kind: 'VETERAN', status: 'ACCEPTED', createdAt: '2026-11-12T17:01:00Z', respondOn: '2026-11-13', expiresAt: '2026-11-14', idempotencyKey: 'test', requestHash: 'hash', stateVersion: 'version', proposal: snapshot, evidenceIds: [], inputHash: 'hash', ruleVersion: 'NBA_CBA_2023', modelVersion: 'test', originalTermSnapshot: snapshot }).run();
    s.db.insert(contractExtension).values({ id: 'E', offerId: 'O', contractId: 'C', kind: 'VETERAN', executedAt: '2026-11-12T17:01:00Z', executedOnET: '2026-11-12', firstSeason: 2027, agreedTerms: snapshot, originalTermSnapshot: snapshot, validationSnapshot: snapshot, evidenceIds: [], resolutionState: 'PENDING_START_YEAR' }).run();
    const p = previewExtension(s, { playerId: 'P', contractId: 'C', expectedVersion: readExtensions(s).stateVersion, firstSeason: 2027, salaries: [12000000] });
    expect(p.existingCommitments).toEqual([{ id: 'E', contract_id: 'C', first_season: 2027, resolution_state: 'PENDING_START_YEAR' }]);
    expect(p.legal).toBe(false);
    expect(p.blockers.some(b => b.code === 'EXTENSION_EXISTING_COMMITMENT')).toBe(true);
    expect(frontOfficeTasks(s).extensions).toEqual([]);
    expect(p.books.filter(b => b.available).every(b => !b.commitmentsComplete)).toBe(true);
});
it('rejects malformed, foreign, stale and fact injection requests', () => {
    const s = fixture(), v = readExtensions(s).stateVersion;
    const input = { playerId: 'P', contractId: 'C', expectedVersion: v, firstSeason: 2027, salaries: [12000000] };
    for (const body of [{ ...input, executedAt: '2026-01-01' }, { ...input, salaries: [1.5] }, { ...input, playerId: 'foreign' }, { ...input, expectedVersion: 'a'.repeat(64) }])
        expect(() => previewExtension(s, body)).toThrow();
});
it('serves actual HTTP own-team GET/preview and rejects foreign, malformed, stale and evidence injection without writes', async () => {
    const s = fixture();
    trust(s);
    const app = Fastify();
    registerExtensionRoutes(app, s);
    try {
        const before = s.sqlite.serialize(), changes = s.sqlite.prepare('SELECT total_changes() n').get();
        const get = await app.inject({ method: 'GET', url: '/api/contracts/extensions' });
        expect(get.statusCode).toBe(200);
        expect(get.json().teamId).toBe('T');
        const input = { playerId: 'P', contractId: 'C', expectedVersion: get.json().stateVersion, firstSeason: 2027, salaries: [12000000, 12960000] };
        const post = await app.inject({ method: 'POST', url: '/api/contracts/extensions/preview', payload: input });
        expect(post.statusCode).toBe(200);
        expect(post.json().legal).toBe(true);
        for (const [payload, status] of [[{ ...input, contractId: 'foreign' }, 404], [{ ...input, expectedVersion: 'a'.repeat(64) }, 409], [{ ...input, salaries: [-1] }, 400], [{ ...input, evidence: { official: true } }, 400]] as const)
            expect((await app.inject({ method: 'POST', url: '/api/contracts/extensions/preview', payload })).statusCode).toBe(status);
        expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(changes);
        expect(s.sqlite.serialize()).toEqual(before);
    }
    finally {
        await app.close();
    }
});
function addContract(s: SaveHandle, id: string, teamId: string, year: number) {
    s.sqlite.prepare(`INSERT INTO contract(id,player_id,team_id,type,mechanism,signed_date,start_season,trade_kicker_pct,trade_kicker_max_amount,trade_kicker_waived,is_designated,conditional_max_clause,poison_pill_active,over38_adjust,signed_via_sign_and_trade,offer_sheet_arenas_averaging,terminated_date,data_quality,term_end) SELECT ?,player_id,?,type,mechanism,signed_date,start_season,trade_kicker_pct,trade_kicker_max_amount,trade_kicker_waived,is_designated,conditional_max_clause,poison_pill_active,over38_adjust,signed_via_sign_and_trade,offer_sheet_arenas_averaging,terminated_date,data_quality,term_end FROM contract WHERE id='C'`).run(id, teamId);
    s.sqlite.prepare(`INSERT INTO contract_year(id,contract_id,team_id,season,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type,likely_bonus,unlikely_bonus,is_reimbursed_min) SELECT ?,?,?,?,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type,likely_bonus,unlikely_bonus,is_reimbursed_min FROM contract_year WHERE id='Y'`).run(`${id}-year`, id, teamId, year);
}
it('does not list or count naturally expired historical deals as current contracts', () => {
    const s = fixture(); trust(s); addContract(s, 'OLD', 'T', 2022);
    const before = s.sqlite.serialize();
    const view = readExtensions(s);
    expect(view.contracts.map(c => c.contractId)).toEqual(['C']);
    const p = previewExtension(s, { playerId:'P',contractId:'C',expectedVersion:view.stateVersion,firstSeason:2027,salaries:[12000000] });
    expect(p.legal).toBe(true);
    expect(() => previewExtension(s, { playerId:'P',contractId:'OLD',expectedVersion:view.stateVersion,firstSeason:2027,salaries:[12000000] })).toThrow(/current own-team/i);
    expect(s.sqlite.serialize()).toEqual(before);
});
it('blocks all-team simultaneous binding contracts', () => {
    const s = fixture(); trust(s);
    s.sqlite.exec(`INSERT INTO team SELECT 'F','FF',city,name,conference,division,primary_color,secondary_color,bae_used_seasons,designated_player_slots_used,data_quality FROM team WHERE id='T'`);
    addContract(s, 'FOREIGN', 'F', 2026);
    const p = previewExtension(s, { playerId:'P',contractId:'C',expectedVersion:readExtensions(s).stateVersion,firstSeason:2027,salaries:[12000000] });
    expect(p.legal).toBe(false);
    expect(p.blockers.some(b => b.code === 'EXTENSION_CONTRACT_IDENTITY')).toBe(true);
});
it('blocks inconsistent saved-year ownership after history import', () => {
    const s = fixture(); trust(s);
    s.sqlite.exec(`INSERT INTO team SELECT 'F','FF',city,name,conference,division,primary_color,secondary_color,bae_used_seasons,designated_player_slots_used,data_quality FROM team WHERE id='T'; UPDATE contract_year SET team_id='F' WHERE id='Y'`);
    const p = previewExtension(s, { playerId:'P',contractId:'C',expectedVersion:readExtensions(s).stateVersion,firstSeason:2027,salaries:[12000000] });
    expect(p.legal).toBe(false);
    expect(p.blockers.some(b => b.code === 'EXTENSION_CONTRACT_YEAR_OWNERSHIP')).toBe(true);
});
it('ignores contracts ended by a declined option when counting active identity', () => {
    const s = fixture(); trust(s); addContract(s, 'DECLINED', 'T', 2026);
    s.sqlite.exec("UPDATE contract_year SET option_type='PLAYER',option_exercised=0 WHERE contract_id='DECLINED'");
    const view=readExtensions(s);
    expect(view.contracts.map(c=>c.contractId)).toEqual(['C']);
    expect(previewExtension(s,{playerId:'P',contractId:'C',expectedVersion:view.stateVersion,firstSeason:2027,salaries:[12000000]}).legal).toBe(true);
});
it('applies active identity filtering and ownership blockers through production HTTP routes', async () => {
    const s=fixture(); trust(s); addContract(s,'OLD','T',2022);
    const app=Fastify(); registerExtensionRoutes(app,s);
    try {
        let response=await app.inject({method:'GET',url:'/api/contracts/extensions'});
        expect(response.json().contracts.map((c:{contractId:string})=>c.contractId)).toEqual(['C']);
        let input={playerId:'P',contractId:'C',expectedVersion:response.json().stateVersion,firstSeason:2027,salaries:[12000000]};
        expect((await app.inject({method:'POST',url:'/api/contracts/extensions/preview',payload:input})).json().legal).toBe(true);
        s.sqlite.exec(`INSERT INTO team SELECT 'F','FF',city,name,conference,division,primary_color,secondary_color,bae_used_seasons,designated_player_slots_used,data_quality FROM team WHERE id='T'`);
        addContract(s,'FOREIGN','F',2026);
        response=await app.inject({method:'GET',url:'/api/contracts/extensions'});
        input={...input,expectedVersion:response.json().stateVersion};
        const before=s.sqlite.serialize(),changes=s.sqlite.prepare('SELECT total_changes() n').get();
        const preview=(await app.inject({method:'POST',url:'/api/contracts/extensions/preview',payload:input})).json();
        expect(preview.legal).toBe(false);
        expect(preview.blockers.some((b:{code:string})=>b.code==='EXTENSION_CONTRACT_IDENTITY')).toBe(true);
        expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(changes);
        expect(s.sqlite.serialize()).toEqual(before);
    } finally {await app.close();}
});
