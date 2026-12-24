import { createHash } from 'node:crypto';
import { extensionInterest } from './extensionDecisions.js';
import { parsePromiseTerms, promiseDisclosure, type PromiseTerms } from './contractPromises.js';
import { starDemandExtensionBlocker } from '../demands/consequences.js';
import { hardCapLine, teamSalary, validateDesignatedVeteranExtension, validateRookieScaleExtension, validateVeteranExtension, type Contract, type ContractYear, type ExtensionContext, type ExtensionPlayerEvidence, type ExtensionProposal } from '@nba/cba';
import { contract, contractExtension, person, player, rosterSlot, saveMeta, type SaveHandle, type CbaEvidenceKind, type EvidenceContractYear } from '@nba/schema';
import { eq, inArray, isNull } from 'drizzle-orm';
import { readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { producerProvenanceOf, projectProducerHistoryAt } from './extensionHistoryProducer.js';
import { liveYearMatchesSourced } from './extensionProducerAuthority.js';
import { extensionClock } from './extensionClock.js';
import { seasonFinancials } from '../save/financials.js';
import { teamSigningState } from '../offseason/freeAgency.js';
import { OffseasonError } from '../offseason/types.js';
import { checkOwnerSpendingConstraint, ownerSpendingConstraintCheckerWithFinancials } from '../franchise/ownerService.js';
import { gatherAwardHistory } from '../awards/awardHistory.js';
import { extensionForecastFinancials, GAME_FINANCIAL_HORIZON_PROJECTION_V1, provisionalPercentSchedule, ACCEPTANCE_FORECAST_POLICY, ACCEPTANCE_FORECAST_LABEL, type ExtensionForecastFinancials } from './extensionForecast.js';
import { ExtensionCommitmentError } from '../save/extensionCommitments.js';
export class ExtensionReadError extends Error {
    constructor(message: string, public readonly statusCode = 400) { super(message); }
}
export interface ExtensionBlocker {
    code: string;
    detail: string;
    kind: 'INVALID' | 'INELIGIBLE' | 'UNAVAILABLE';
}
const unknown = (reason: string) => ({ status: 'UNKNOWN' as const, reason });
/** Persistence uses millisecond UTC; pure rules use whole seconds. Never truncate precision. */
export function extensionRuleInstant(instant: string): string {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?Z$/.test(instant) || !Number.isFinite(Date.parse(instant)) || new Date(instant).toISOString() !== instant.replace(/(?<!\.000)Z$/, '.000Z'))
        throw new ExtensionReadError('Evidence contains unsupported subsecond or malformed timestamp', 422);
    return instant.replace('.000Z', 'Z');
}
function meta(save: SaveHandle) {
    const m = save.db.select().from(saveMeta).get();
    if (!m?.userTeamId)
        throw new ExtensionReadError('No managed team in this save', 422);
    return { teamId: m.userTeamId, clock: extensionClock(m.currentDate) };
}
let fingerprints = 0;
/** Test/diagnostic counter: how many whole-save extension fingerprints this process computed. */
export function extensionFingerprintCount(): number { return fingerprints; }
/** Conservative complete save fingerprint: changes to any persisted input invalidate an old preview. */
function version(save: SaveHandle) {
    fingerprints++;
    const tables = save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
        name: string;
    }[];
    const hash = createHash('sha256');
    for (const { name } of tables) {
        const quoted = '"' + name.replaceAll('"', '""') + '"';
        const rows = save.sqlite.prepare(`SELECT * FROM ${quoted}`).all().map(row => JSON.stringify(row)).sort();
        hash.update(JSON.stringify([name, rows]));
    }
    return hash.digest('hex');
}
/** Remaining saved years establish active identity only, never the original execution/term. */
function bindingContracts(save: SaveHandle, capYear: number) {
    const bindingIds = new Set((save.sqlite.prepare(`
        SELECT DISTINCT y.contract_id FROM contract_year y
        WHERE y.season >= ? AND NOT EXISTS (
            SELECT 1 FROM contract_year declined
            WHERE declined.contract_id = y.contract_id
              AND declined.option_exercised = 0 AND declined.season <= y.season
        )`).all(capYear) as { contract_id: string }[]).map(row => row.contract_id));
    return save.db.select().from(contract).where(isNull(contract.terminatedDate)).all()
        .filter(c => bindingIds.has(c.id)).sort((a, b) => a.id.localeCompare(b.id));
}
function ownContracts(save: SaveHandle, teamId: string, capYear: number) {
    return bindingContracts(save, capYear).filter(c => c.teamId === teamId);
}
/** Explicit server-owned actor: the negotiating team and the simulation noon the inputs are read at. */
export interface ExtensionInspectionActor { teamId: string; clock: ReturnType<typeof extensionClock> }
/** Default actor = managed team at the saved date (public read/preview behaviour). Simulation callers pass
 * the noon actually reached, which may differ from saveMeta during a multi-day advance. */
export function gatherExtensionInputs(save: SaveHandle, contractId: string, actor?: ExtensionInspectionActor) {
    const { teamId, clock } = actor ?? meta(save);
    const binding = bindingContracts(save, clock.signingCapYear);
    const c = binding.find(c => c.teamId === teamId && c.id === contractId);
    if (!c)
        throw new ExtensionReadError('Current own-team contract not found', 404);
    return gatherContractInputs(save, c, { teamId, clock }, binding);
}
function gatherContractInputs(save: SaveHandle, c: typeof contract.$inferSelect, { teamId, clock }: ExtensionInspectionActor, binding: ReturnType<typeof bindingContracts>) {
    const p = save.db.select().from(player).where(eq(player.personId, c.playerId)).get();
    const slot = save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, c.playerId)).get();
    const blockers: ExtensionBlocker[] = [];
    const block = (code: string, detail: string) => blockers.push({ code, detail, kind: 'UNAVAILABLE' });
    if (binding.filter(k => k.playerId === c.playerId).length !== 1)
        block('EXTENSION_CONTRACT_IDENTITY', 'Player has multiple binding contracts across teams; reconcile contract ownership first');
    const liveYears = save.sqlite.prepare('SELECT * FROM contract_year WHERE contract_id=? ORDER BY season').all(c.id) as Record<string, unknown>[];
    if (liveYears.some(y => Number(y.season) >= clock.signingCapYear && y.team_id !== c.teamId))
        block('EXTENSION_CONTRACT_YEAR_OWNERSHIP', 'A current or future saved contract year belongs to a different team than the contract and roster slot; reconcile ownership first');
    const read = <K extends CbaEvidenceKind>(kind: K, subjectId = c.playerId, contractId_: string | null = c.id, season: number | null = null) => readEffectiveExtensionEvidence(save, { kind, subjectId, contractId: contractId_, season }, clock.evidenceAsOf);
    let history = read('CONTRACT_HISTORY');
    let service = read('SERVICE_HISTORY');
    // 1C5b1 P0: a verified producer pair is projected read-only through this noon while its asserted saved facts are
    // unchanged; any unrecorded change fails stale. Ordinary (trusted/continuity) heads keep the strict through rule.
    const projection = projectProducerHistoryAt(save, c.id, clock.evidenceAsOf);
    if (projection.status === 'KNOWN') { history = { status: 'KNOWN', ref: projection.history.ref, value: projection.history.value }; service = { status: 'KNOWN', ref: projection.service.ref, value: projection.service.value }; }
    else if (projection.status === 'STALE') { history = unknown(projection.reason); service = unknown(projection.reason); }
    const producer = history.status === 'KNOWN' ? producerProvenanceOf(save, history.ref) : null;
    if (history.status === 'KNOWN' && (history.value.baseline !== undefined || history.value.provenance !== undefined) && !producer)
        history = unknown('Labelled baseline metadata is not backed by a verified producer revision');
    const baseline = history.status === 'KNOWN' && producer ? history.value.baseline ?? null : null;
    if (baseline && history.status === 'KNOWN' && history.value.termYears.some(y => y.guaranteeType !== 'FULL' || y.guaranteeAmount !== y.baseSalary || y.capHit !== y.baseSalary || y.taxHit !== y.baseSalary || y.likelyBonus !== 0 || y.unlikelyBonus !== 0))
        block('EXTENSION_ORIGINAL_COMPENSATION_UNSUPPORTED', 'Canonical extension agreements currently require fully guaranteed original years with unadjusted cap/tax dollars and no bonuses; this labelled imported schedule remains unsupported');
    // U12: an imported VETERAN_EXTENSION is supported only through its verified labelled baseline.
    if (!(['STANDARD','ROOKIE_SCALE'].includes(c.type) || (c.type === 'VETERAN_EXTENSION' && baseline !== null)) || c.isDesignated || c.conditionalMaxClause || c.over38Adjust || c.offerSheetArenasAveraging)
        block('EXTENSION_COMPENSATION_UNSUPPORTED', 'Only ordinary standard and rookie-scale contracts (or a labelled imported veteran-extension baseline) without special compensation clauses are supported');
    if (!p || p.retiredSeason !== null || slot?.teamId !== teamId || slot.slotType !== 'STANDARD')
        block('EXTENSION_ROSTER', 'An active own-team standard roster slot is required');
    if (history.status === 'KNOWN' && history.value.coverage.through < clock.evidenceAsOf)
        history = unknown('Contract history does not cover the current simulation instant');
    if (service.status === 'KNOWN' && service.value.through < clock.evidenceAsOf)
        service = unknown('Service history does not cover the current simulation instant');
    if (service.status === 'UNKNOWN')
        block('EXTENSION_SERVICE_EVIDENCE_REQUIRED', service.reason);
    const years: ContractYear[] = history.status === 'KNOWN' ? history.value.termYears.map(y => ({ season: y.season, baseSalary: y.baseSalary, guarantee: { type: y.guaranteeType, amount: y.guaranteeAmount }, option: y.optionType, likelyBonus: y.likelyBonus, unlikelyBonus: y.unlikelyBonus })) : [];
    const current: Contract = { id: c.id, playerId: c.playerId, teamId, type: c.type, mechanism: c.mechanism, years, ...(c.tradeKickerPct === null ? {} : { tradeKickerPct: c.tradeKickerPct }) };
    if (history.status === 'KNOWN') {
        if (history.value.teamId !== teamId || !history.value.isCurrentUnterminatedContract)
            block('EXTENSION_HISTORY_EVIDENCE_REQUIRED', 'Sourced current contract identity no longer matches');
        const convention = baseline?.conventionExercisedOptionSeasons ?? [];
        if (c.type === 'ROOKIE_SCALE') {
            const option = history.value.optionResolution, term = history.value.originalTermSeasons;
            // Option years by term ordinal (season - first term season), never array index: a verified baseline may retain
            // only a suffix of the four-season term (e.g. just Y4).
            if (liveYears.some(y=>Number(y.season) === term[3] && y.option_exercised !== 1 && !convention.includes(Number(y.season))) || option.kind !== 'EXERCISED' || option.season !== term[3] || history.value.termYears.some(y => y.season - term[0]! >= 2 ? y.optionType !== 'ROOKIE_TEAM_OPTION' || y.optionExercised !== true : y.optionType !== 'NONE'))
                blockers.push({code:'EXTENSION_ROOKIE_OPTION', kind:'INELIGIBLE', detail:'The initial four-year rookie term must have exercised third- and fourth-year team options'});
        } else if (history.value.optionResolution.kind !== 'NO_OPTION' || years.some(y => y.option !== 'NONE'))
            block('EXTENSION_OPTION_UNSUPPORTED', 'Ordinary veteran preview supports contracts with no options only');
        for (const y of liveYears) {
            if (!liveYearMatchesSourced(y, history.value.termYears.find(t => t.season === y.season), convention))
                block('EXTENSION_HISTORY_EVIDENCE_REQUIRED', 'Saved contract years changed after sourced history was established');
        }
    }
    const playerEvidence: ExtensionPlayerEvidence = { playerId: c.playerId, teamId, yosAtSigning: service.status === 'KNOWN' ? service.value.yosAtSigning : 0,
        yosAtExtensionStart: service.status === 'KNOWN' && service.value.yosAtExtensionStart !== null ? { status: 'KNOWN', value: service.value.yosAtExtensionStart, ref: service.ref } : unknown('Sourced start-year service unavailable'),
        contractHistory: history.status === 'KNOWN' ? { status: 'KNOWN', ref: history.ref, value: { ...history.value, movements: history.value.movements.map(m => ({ ...m, at: extensionRuleInstant(m.at) })), optionResolution: history.value.optionResolution.kind === 'EXERCISED' || history.value.optionResolution.kind === 'DECLINED_WITH_EXTENSION' ? {...history.value.optionResolution,decidedAt:extensionRuleInstant(history.value.optionResolution.decidedAt)} : history.value.optionResolution } } : history,
        awardHistory: unknown('Ordinary preview does not establish award history; no award is granted') };
    const financial = (year: number): ExtensionContext['signingFinancials'] => {
        const f = seasonFinancials(save, year);
        return f.ok ? { status: 'KNOWN', value: { ...f.lf, isProjection: f.projected }, ref: `saved:${f.source}:${year}` } : unknown(`Missing or malformed saved financial authority for ${year}`);
    };
    const windows = read('EXTENSION_WINDOWS', 'LEAGUE', null, clock.signingCapYear);
    const context: ExtensionContext = { executedAt: clock.executedAt, executedOnET: clock.executedOnET, signingCapYear: clock.signingCapYear, sourceRuleVersion: 'NBA_CBA_2023', signingFinancials: financial(clock.signingCapYear), estimatedAveragePlayerSalary: read('ESTIMATED_AVERAGE', 'LEAGUE', null, clock.signingCapYear),
        windows: windows.status === 'KNOWN' ? { ...windows, value: { ...windows.value, offseasonStartAt: extensionRuleInstant(windows.value.offseasonStartAt), regularSeasonStartAt: extensionRuleInstant(windows.value.regularSeasonStartAt), rookieExtensionOpenAt: extensionRuleInstant(windows.value.rookieExtensionOpenAt), rookieExtensionCloseAt: extensionRuleInstant(windows.value.rookieExtensionCloseAt) } } : windows };
    return { teamId, clock, c, current, playerEvidence, context, blockers, read, financial, producer: producer ? { ...producer, baseline } : null };
}

/** At least one ordinary veteran or rookie term passes the CBA checks today. The desk reviews actual offers. */
export function extensionEligibilityRows(save: SaveHandle, teamId: string, date: string) {
    const clock = extensionClock(date);
    if (readEffectiveExtensionEvidence(save, { kind: 'EXTENSION_WINDOWS', subjectId: 'LEAGUE', contractId: null, season: clock.signingCapYear }, clock.evidenceAsOf).status !== 'KNOWN') return [];
    const binding = bindingContracts(save, clock.signingCapYear);
    const own = binding.filter(c => c.teamId === teamId && ['STANDARD', 'ROOKIE_SCALE', 'VETERAN_EXTENSION'].includes(c.type));
    if (!own.length) return [];
    const committed = new Set(save.db.select({ id: contractExtension.contractId }).from(contractExtension)
        .where(inArray(contractExtension.contractId, own.map(c => c.id))).all().map(r => r.id));
    const eligible = own.filter(c => {
        if (committed.has(c.id)) return false;
        try {
            const g = gatherContractInputs(save, c, { teamId, clock }, binding);
            const last = g.current.years.at(-1);
            if (!last || g.blockers.length || starDemandExtensionBlocker(save, c.playerId, teamId, date)) return false;
            const firstSeason = last.season + 1;
            const minimum = g.read('MINIMUM_SALARY', c.playerId, c.id, firstSeason);
            const context = { ...g.context, startYearFinancials: g.financial(firstSeason), applicableMinimumSalary: minimum };
            const amount = minimum.status === 'KNOWN' ? minimum.value.amount : last.baseSalary;
            const identity = { playerId: c.playerId, teamId, currentContractId: c.id, firstSeason };
            if (c.type === 'ROOKIE_SCALE') {
                return validateRookieScaleExtension(g.current, { ...identity,
                    firstYearTerms: { kind: 'ROOKIE_PERCENT', baseBasisPoints: 2500, higherBasisPoints: 2500, qualification: 'ANY_HIGHER_MAX_CRITERION' },
                    percentageYears: [{ season: firstSeason, relativeToFirstYearBasisPoints: 10000, option: 'NONE', guarantee: 'FULL' }],
                }, g.playerEvidence, context).legal;
            }
            return validateVeteranExtension(g.current, { ...identity, firstYearTerms: { kind: 'FIXED', amount },
                years: [{ season: firstSeason, baseSalary: amount, guarantee: { type: 'FULL', amount }, option: 'NONE', likelyBonus: 0, unlikelyBonus: 0 }],
            }, g.playerEvidence, context).legal;
        } catch (error) {
            if (error instanceof ExtensionReadError) return false;
            throw error;
        }
    });
    if (!eligible.length) return [];
    const names = new Map(save.db.select({ id: person.id, first: person.firstName, last: person.lastName }).from(person)
        .where(inArray(person.id, eligible.map(c => c.playerId))).all().map(p => [p.id, `${p.first} ${p.last}`.trim()]));
    return eligible.map(c => ({ contractId: c.id, name: names.get(c.playerId) ?? c.playerId }));
}
function readExtensionsSnapshot(save: SaveHandle) {
    const { teamId, clock } = meta(save);
    return { teamId, clock, stateVersion: version(save), contracts: ownContracts(save, teamId, clock.signingCapYear).map(c => {
            const g = gatherExtensionInputs(save, c.id);
            return { playerId: c.playerId, contractId: c.id, history: g.playerEvidence.contractHistory.status, blockers: [...g.blockers, ...(g.playerEvidence.contractHistory.status === 'UNKNOWN' ? [{ code: 'EXTENSION_HISTORY_EVIDENCE_REQUIRED', detail: g.playerEvidence.contractHistory.reason, kind: 'UNAVAILABLE' as const }] : [])], originalSeasons: g.playerEvidence.contractHistory.status === 'KNOWN' ? g.playerEvidence.contractHistory.value.originalTermSeasons : [],
                // Labelled GAME convention provenance (never presented as official source history).
                ...(g.producer ? { provenance: { model: g.producer.model, label: g.producer.label } } : {}) };
        }) };
}
const sameKeys = (r: Record<string, unknown>, keys: readonly string[]) => Object.keys(r).length === keys.length && Object.keys(r).every(k => keys.includes(k));
/** Public terms: EITHER the fixed `salaries` shape OR the 1C3 percentage shape, never both. No kind, designation,
 * award, evidence or financial field is accepted; the server derives DESIGNATED from STANDARD + CAP_PERCENT (R7). */
export function parseExtensionTerms(raw: unknown): ExtensionInspectionTerms & { expectedVersion: string } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new ExtensionReadError('Expected extension terms object');
    const r = raw as Record<string, unknown>;
    const percent = 'clause' in r || 'relativeBasisPoints' in r;
    const keys = percent ? PERCENT_KEYS : FIXED_KEYS;
    if (!sameKeys(r, [...keys, 'expectedVersion']))
        throw new ExtensionReadError(percent ? 'Only playerId, contractId, expectedVersion, firstSeason, clause and relativeBasisPoints are accepted for percentage terms' : 'Only playerId, contractId, expectedVersion, firstSeason and salaries are accepted');
    if (typeof r.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(r.expectedVersion) || !(percent ? validPercentValues(r) : validTermValues(r)))
        throw new ExtensionReadError(percent ? 'Malformed extension identity, version, season, CAP_PERCENT clause or relative basis-point schedule' : 'Malformed extension identity, version, season or integer salary schedule');
    return { ...copyTerms(r, percent), expectedVersion: r.expectedVersion };
}
const FIXED_KEYS = ['playerId', 'contractId', 'firstSeason', 'salaries'] as const;
const PERCENT_KEYS = ['playerId', 'contractId', 'firstSeason', 'clause', 'relativeBasisPoints'] as const;
function validIdentity(r: Record<string, unknown>) {
    return ['playerId', 'contractId'].every(k => typeof r[k] === 'string' && (r[k] as string).length > 0 && (r[k] as string).length <= 128) && Number.isSafeInteger(r.firstSeason) && Number(r.firstSeason) >= 2023 && Number(r.firstSeason) <= 9998;
}
function validTermValues(r: Record<string, unknown>) {
    return validIdentity(r) && Array.isArray(r.salaries) && r.salaries.length >= 1 && r.salaries.length <= 5 && !r.salaries.some(n => !Number.isSafeInteger(n) || n <= 0 || n > 1000000000);
}
/** Exact nested keys and bounded integers only; legal percent/raise/term rules belong to the pure validator. */
function validPercentValues(r: Record<string, unknown>) {
    const c = r.clause as Record<string, unknown> | null, ratios = r.relativeBasisPoints;
    if (!validIdentity(r) || !c || typeof c !== 'object' || Array.isArray(c)) return false;
    // DV: {kind:'CAP_PERCENT',basisPoints}; 1C4 rookie: {kind:'CAP_PERCENT_ROOKIE',higherBasisPoints} (25% base implied).
    const field = c.kind === 'CAP_PERCENT' ? 'basisPoints' : c.kind === 'CAP_PERCENT_ROOKIE' ? 'higherBasisPoints' : null;
    return field !== null && sameKeys(c, ['kind', field]) && Number.isSafeInteger(c[field]) && Number(c[field]) >= 1 && Number(c[field]) <= 10000
        && Array.isArray(ratios) && ratios.length >= 1 && ratios.length <= 5 && ratios[0] === 10000 && ratios.every(n => Number.isSafeInteger(n) && n >= 1 && n <= 20000);
}
function copyTerms(r: Record<string, unknown>, percent: boolean): ExtensionInspectionTerms {
    const id = { playerId: r.playerId as string, contractId: r.contractId as string, firstSeason: r.firstSeason as number };
    if (!percent) return { ...id, salaries: [...(r.salaries as number[])] };
    const c = r.clause as { kind: string; basisPoints?: number; higherBasisPoints?: number };
    const clause: PercentClause = c.kind === 'CAP_PERCENT_ROOKIE' ? { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: c.higherBasisPoints! } : { kind: 'CAP_PERCENT', basisPoints: c.basisPoints! };
    return { ...id, clause, relativeBasisPoints: [...(r.relativeBasisPoints as number[])] };
}
/** Internal runtime boundary for server-built terms (TypeScript is not a validator). Same value bounds as the
 * public parser, but no expectedVersion: internal simulation callers never manufacture a client version. */
export function normalizeExtensionInspectionTerms(raw: unknown): ExtensionInspectionTerms {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new ExtensionReadError('Expected extension terms object');
    const r = raw as Record<string, unknown>, percent = 'clause' in r || 'relativeBasisPoints' in r;
    if (!sameKeys(r, percent ? PERCENT_KEYS : FIXED_KEYS) || !(percent ? validPercentValues(r) : validTermValues(r)))
        throw new ExtensionReadError('Malformed internal extension identity, season or integer salary schedule');
    return copyTerms(r, percent);
}
export interface FixedExtensionInspectionTerms { playerId: string; contractId: string; firstSeason: number; salaries: number[] }
export type PercentClause = { kind: 'CAP_PERCENT'; basisPoints: number } | { kind: 'CAP_PERCENT_ROOKIE'; higherBasisPoints: number };
export interface PercentExtensionInspectionTerms { playerId: string; contractId: string; firstSeason: number; clause: PercentClause; relativeBasisPoints: number[] }
export type ExtensionInspectionTerms = FixedExtensionInspectionTerms | PercentExtensionInspectionTerms;
export const isPercentTerms = (t: ExtensionInspectionTerms): t is PercentExtensionInspectionTerms => 'clause' in t;
export const isRookiePercentTerms = (t: ExtensionInspectionTerms): t is PercentExtensionInspectionTerms & { clause: { kind: 'CAP_PERCENT_ROOKIE'; higherBasisPoints: number } } => isPercentTerms(t) && t.clause.kind === 'CAP_PERCENT_ROOKIE';
/** R9 forecast basis points: the DV agreed percentage, or the rookie higher branch (labelled provisional). */
export const forecastBasisPoints = (clause: PercentClause) => clause.kind === 'CAP_PERCENT' ? clause.basisPoints : clause.higherBasisPoints;
/** The rookie higher-max contingency window: the three seasons ending the season before the first new season. */
export const ROOKIE_HIGHER_COVERAGE_CODE = 'EXTENSION_ROOKIE_HIGHER_COVERAGE_REQUIRED';
export { provisionalPercentSchedule } from './extensionForecast.js';
export { ACCEPTANCE_FORECAST_POLICY, ACCEPTANCE_FORECAST_LABEL } from './extensionForecast.js';
/** Internal (never routed): legality, blockers, validation and books for these terms at an explicit actor
 * clock. Deliberately no expectedVersion/full-save fingerprint: the caller owns transactional authority. */
export function inspectVeteranExtensionAt(save: SaveHandle, terms: ExtensionInspectionTerms, actor: ExtensionInspectionActor) {
    // CPU's veteran-only wrapper stays standard-FIXED-only (J policy); percentage terms are never CPU-generated.
    if (isPercentTerms(terms)) throw new ExtensionReadError('Veteran-only simulation inspection supports fixed terms only', 400);
    const g = gatherExtensionInputs(save, terms.contractId, actor);
    if (terms.playerId !== g.c.playerId)
        throw new ExtensionReadError('Own-team player and contract do not match', 404);
    const result = inspectGathered(save, g, terms);
    if (g.c.type !== 'STANDARD') {
        result.blockers.push({code:'EXTENSION_TYPE',kind:'INELIGIBLE',detail:'Veteran-only simulation inspection requires a STANDARD contract'});
        result.legal = false; result.submission.available = false;
    }
    return { ...result, gathered: g };
}
/** Shared kind-aware own-team/response inspection; CPU deliberately keeps its veteran-only wrapper. */
export function inspectFixedExtensionAt(save: SaveHandle, terms: ExtensionInspectionTerms, actor: ExtensionInspectionActor) {
    const g = gatherExtensionInputs(save, terms.contractId, actor);
    if (terms.playerId !== g.c.playerId) throw new ExtensionReadError('Own-team player and contract do not match', 404);
    return { ...inspectGathered(save, g, terms), gathered:g };
}
function inspectGathered(save: SaveHandle, g: ReturnType<typeof gatherExtensionInputs>, input: ExtensionInspectionTerms, promise: PromiseTerms | null = null) {
    const percent = isPercentTerms(input);
    g.context.startYearFinancials = g.financial(input.firstSeason);
    g.context.applicableMinimumSalary = g.read('MINIMUM_SALARY', g.c.playerId, g.c.id, input.firstSeason);
    const kind = g.c.type === 'ROOKIE_SCALE' ? 'ROOKIE' as const : percent ? 'DESIGNATED' as const : 'VETERAN' as const;
    const extraBlockers: ExtensionBlocker[] = [];
    // R9 provisional dollars from the SAME forecast envelope the books use (never settlement authority).
    let forecast: null | { provisional: true; policy: typeof ACCEPTANCE_FORECAST_POLICY; label: string; startFinancials: ExtensionForecastFinancials; firstYearSalary: number; schedule: EvidenceContractYear[] } = null;
    let years: ContractYear[];
    let proposal: ExtensionProposal & { playerId: string; teamId: string; currentContractId: string; firstSeason: number };
    // R7: the clause must match the server-derived kind. DV CAP_PERCENT on a rookie contract stays refused, and the
    // rookie clause never applies to a veteran contract.
    const clauseMismatch = percent && (kind === 'ROOKIE') !== (input.clause.kind === 'CAP_PERCENT_ROOKIE');
    if (percent) {
        const percentageYears = input.relativeBasisPoints.map((r, i) => ({ season: input.firstSeason + i, relativeToFirstYearBasisPoints: r, option: 'NONE' as const, guarantee: 'FULL' as const }));
        proposal = { playerId: input.playerId, teamId: g.teamId, currentContractId: input.contractId, firstSeason: input.firstSeason, percentageYears,
            firstYearTerms: input.clause.kind === 'CAP_PERCENT_ROOKIE' ? { kind: 'ROOKIE_PERCENT', baseBasisPoints: 2500, higherBasisPoints: input.clause.higherBasisPoints, qualification: 'ANY_HIGHER_MAX_CRITERION' } : { kind: 'DV_PERCENT', basisPoints: input.clause.basisPoints } };
        const start = extensionForecastFinancials(save, input.firstSeason);
        if (start.ok) {
            const schedule = provisionalPercentSchedule(start.lf.cap, forecastBasisPoints(input.clause), input.firstSeason, input.relativeBasisPoints);
            forecast = { provisional: true, policy: ACCEPTANCE_FORECAST_POLICY, label: ACCEPTANCE_FORECAST_LABEL, startFinancials: start, firstYearSalary: schedule[0]!.baseSalary, schedule };
        } else extraBlockers.push({ code: 'EXTENSION_BOOK_AUTHORITY_REQUIRED', kind: 'UNAVAILABLE', detail: `Provisional percentage dollars need ${input.firstSeason} forecast financials: ${start.reason}` });
        years = (forecast?.schedule ?? []).map(y => ({ season: y.season, baseSalary: y.baseSalary, guarantee: { type: 'FULL' as const, amount: y.baseSalary }, option: 'NONE' as const, likelyBonus: 0, unlikelyBonus: 0 }));
        if (clauseMismatch) extraBlockers.push({ code: 'EXTENSION_TYPE', kind: 'INELIGIBLE', detail: kind === 'ROOKIE' ? 'Rookie-scale contracts use the CAP_PERCENT_ROOKIE clause (25% base, higher-max branch up to 30%); the designated-veteran CAP_PERCENT clause is not available' : 'The CAP_PERCENT_ROOKIE clause requires a ROOKIE_SCALE contract' });
    } else {
        years = input.salaries.map((baseSalary, i) => ({ season: input.firstSeason + i, baseSalary, guarantee: { type: 'FULL' as const, amount: baseSalary }, option: 'NONE' as const, likelyBonus: 0, unlikelyBonus: 0 }));
        proposal = { playerId: input.playerId, teamId: g.teamId, currentContractId: input.contractId, firstSeason: input.firstSeason, firstYearTerms: { kind: 'FIXED' as const, amount: input.salaries[0]! }, years };
    }
    // DV: award facts come only from persisted rows effective at THIS (reached) noon, via the 1C1 adapter.
    // Rookie higher clause: the same adapter feeds only the R13 coverage precheck (the contingency itself is
    // resolved at the start-year rollover, never at execution).
    const rookieHigher = !clauseMismatch && isRookiePercentTerms(input) && input.clause.higherBasisPoints > 2500;
    const awardHistory = kind === 'DESIGNATED' || rookieHigher ? gatherAwardHistory(save, g.c.playerId, g.clock.evidenceAsOf) : null;
    const playerEvidence = awardHistory && kind === 'DESIGNATED' ? { ...g.playerEvidence, awardHistory } : g.playerEvidence;
    // U14: an imported non-tenure veteran's first-contract-team history is unsourced; DV only (ordinary veteran unaffected).
    if (kind === 'DESIGNATED' && g.producer?.baseline?.dvTeamHistory === 'UNSOURCED')
        extraBlockers.push({ code: 'EXTENSION_DV_TEAM_HISTORY_UNSOURCED', kind: 'UNAVAILABLE', detail: 'U14 labelled import baseline: only rookie-scale / ROOKIE_EXCEPTION / FULL_BIRD tenure establishes the never-left-first-contract-team convention; this imported contract mechanism does not' });
    const validator = kind === 'ROOKIE' ? validateRookieScaleExtension : kind === 'DESIGNATED' ? validateDesignatedVeteranExtension : validateVeteranExtension;
    const validation = !g.current.years.length ? { legal: false, derived: null, violations: [{ code: 'EXTENSION_HISTORY_EVIDENCE_REQUIRED', kind: 'UNAVAILABLE' as const, detail: 'Import complete sourced original contract history before previewing eligibility' }] }
        : clauseMismatch ? { legal: false, derived: null, violations: [] as ExtensionBlocker[] }
        : validator(g.current, proposal, playerEvidence, g.context);
    // R13 (PROVISIONAL): refuse a higher clause when a season of the resolution window that has already been
    // completed at execution has neither imported nor simulated award coverage; no silent 25% fallback later.
    if (rookieHigher && g.context.windows.status === 'KNOWN') {
        const completed = g.context.windows.value.lastCompletedRegularSeason;
        const needed = [input.firstSeason - 3, input.firstSeason - 2, input.firstSeason - 1].filter(s => s <= completed);
        const covered = awardHistory?.status === 'KNOWN' ? awardHistory.value.completeSeasons : [];
        const missing = needed.filter(s => !covered.includes(s));
        if (missing.length) extraBlockers.push({ code: ROOKIE_HIGHER_COVERAGE_CODE, kind: 'UNAVAILABLE', detail: `A higher-than-25% rookie clause needs imported or simulated award coverage for completed season(s) ${missing.join(', ')} of the ${input.firstSeason - 3}-${input.firstSeason - 1} resolution window${awardHistory?.status === 'UNKNOWN' ? ` (${awardHistory.reason})` : ''}` });
    }
    extraBlockers.push(...[starDemandExtensionBlocker(save, g.c.playerId, g.teamId, g.clock.executedOnET)].filter(b => b !== null));
    const blockers: ExtensionBlocker[] = [...g.blockers, ...validation.violations, ...extraBlockers];
    const resolution = validation.derived?.startYearResolution;
    if (!percent && resolution?.state === 'RESOLVED' && resolution.firstYearSalary !== input.salaries[0])
        blockers.push({ code: 'EXTENSION_SCHEDULE_RECONCILIATION_REQUIRED', kind: 'UNAVAILABLE', detail: 'Official start-year floor/maximum changes the agreed first-year salary; a complete reconciled schedule is required before approval. Book figures show agreed terms provisionally.' });
    if (percent && resolution?.state === 'RESOLVED')
        blockers.push({ code: 'EXTENSION_RESOLVED_ACCEPTANCE_UNSUPPORTED', kind: 'UNAVAILABLE', detail: 'Percentage clauses whose start year is already official at execution are not supported yet; settlement resolves them at the start-year rollover' });
    const commitments = save.sqlite.prepare('SELECT id,contract_id,first_season,resolution_state FROM contract_extension WHERE contract_id IN (SELECT id FROM contract WHERE team_id=?) ORDER BY id').all(g.teamId) as {
        id: string;
        contract_id: string;
        first_season: number;
        resolution_state: string;
    }[];
    // Other players' accepted commitments are already in the books via the canonical overlay (teamSigningState ->
    // SaveReader.teamContracts); only re-extending a contract that already carries an accepted obligation is unsupported.
    const sameContract = commitments.some(k => k.contract_id === g.c.id);
    if (sameContract)
        blockers.push({ code: 'EXTENSION_EXISTING_COMMITMENT', kind: 'UNAVAILABLE', detail: 'This contract already carries an accepted extension; re-extending it is not supported yet' });
    const seasons = [...new Set([g.clock.signingCapYear, ...g.current.years.filter(y => y.season >= g.clock.signingCapYear).map(y => y.season), ...(percent ? input.relativeBasisPoints : input.salaries).map((_, i) => input.firstSeason + i)])].sort((a, b) => a - b);
    const missingFixed: number[] = [];
    const books = seasons.map(season => {
        // Fixed terms keep saved-only authority. Percentage terms use one U7 envelope per season, fed identically
        // to teamSalary before/after, the owner/tax checker and hardCapLine.
        const env = percent ? extensionForecastFinancials(save, season) : null;
        const saved = percent ? null : seasonFinancials(save, season);
        const fin = env ? (env.ok ? { ok: true as const, lf: env.lf, projected: env.isProjection, source: env.kind === 'SAVED' ? env.source : GAME_FINANCIAL_HORIZON_PROJECTION_V1 } : { ok: false as const, reason: env.reason }) : saved!;
        if (!fin.ok) {
            if (!env) missingFixed.push(season);
            blockers.push({ code: 'EXTENSION_BOOK_AUTHORITY_REQUIRED', kind: 'UNAVAILABLE', detail: env ? `Forecast financial authority for ${season}: ${fin.reason}` : `Saved financial authority for ${season} is ${fin.reason}; current-season thresholds cannot substitute` });
            return { season, available: false as const };
        }
        const financials = env?.ok ? { kind: env.kind, targetSeason: env.targetSeason, digest: env.digest, ...(env.kind === 'GAME_HORIZON' ? { model: env.model, label: env.label, anchorSeason: env.anchor.season, anchorDigest: env.anchor.digest } : { source: env.source }) } : undefined;
        let state: ReturnType<typeof teamSigningState>;
        try { state = teamSigningState(save, g.teamId, season - 1); }
        catch (cause) {
            if (cause instanceof OffseasonError && cause.code === 'DRAFT_HOLD_EVIDENCE_UNAVAILABLE') {
                const unavailable = { code: cause.code, detail: `${season}: ${cause.message}`, kind: 'UNAVAILABLE' as const };
                blockers.push(unavailable);
                return { season, available: false as const, blockers: [unavailable] };
            }
            if (!(cause instanceof ExtensionCommitmentError)) throw cause;
            blockers.push(...cause.blockers.map(b => ({code:b.code,detail:b.detail,kind:'UNAVAILABLE' as const})));
            return {season,available:false as const,commitmentsComplete:false,blockers:cause.blockers};
        }
        const offseason = season > g.clock.signingCapYear || g.clock.executedOnET.slice(5, 7) >= '07' && g.context.windows.status === 'KNOWN' && g.clock.executedAt < g.context.windows.value.regularSeasonStartAt;
        const before = teamSalary(state.books, season, fin.lf, { offseason });
        const committedBefore = teamSalary(state.books, season, fin.lf, { offseason: false });
        const original = state.books.contracts.find(c => c.id === g.c.id);
        const combined = { ...g.current, years: [...(original?.years ?? []).filter(y => !years.some(n => n.season === y.season)), ...years].sort((a, b) => a.season - b.season) };
        const afterBooks = { ...state.books, contracts: [...state.books.contracts.filter(c => c.id !== g.c.id), combined], capHolds: state.books.capHolds.filter(h => h.playerId !== g.c.playerId || !years.some(y => y.season === season)) };
        const after = teamSalary(afterBooks, season, fin.lf, { offseason });
        const committedAfter = teamSalary(afterBooks, season, fin.lf, { offseason: false });
        const owner = env ? ownerSpendingConstraintCheckerWithFinancials(save, g.teamId, season, fin.lf)(after) : checkOwnerSpendingConstraint(save, g.teamId, after, season);
        if (!owner.allowed)
            blockers.push({ code: 'EXTENSION_OWNER_POLICY', kind: 'INELIGIBLE', detail: owner.reason ?? `Owner policy blocks ${season} payroll` });
        // Year-specific saved hard-cap level only (teamSigningState reads that season's snapshot); a current one-year
        // hard cap is never carried into unsaved future years, and no flat horizon line is substituted.
        if (after > hardCapLine(state.hardCap, fin.lf))
            blockers.push({ code: 'EXTENSION_HARD_CAP', kind: 'INELIGIBLE', detail: `Existing ${season} hard cap exceeded` });
        // Editor finance panel: committed payroll vs cap holds (and incomplete-roster charges) as teamSalary counts
        // them, with this season's league lines and the owner's payroll limit (null when unlimited).
        const finance = { committedBefore, holdsBefore: before - committedBefore, committedAfter, holdsAfter: after - committedAfter,
            lines: { cap: fin.lf.cap, tax: fin.lf.tax, apron1: fin.lf.apron1, apron2: fin.lf.apron2, ownerLimit: Number.isFinite(owner.limit) ? owner.limit : null } };
        return { season, available: true as const, projected: fin.projected, source: fin.source, before, after, delta: after - before, owner, hardCap: state.hardCap, commitmentsComplete: !sameContract, finance,
            ...(percent ? { scheduleBasis: 'ACCEPTANCE_FORECAST_PROVISIONAL' as const, financials } : { scheduleBasis: 'AGREED_TERMS_PROVISIONAL' as const }) };
    });
    if (missingFixed.length) {
        // Plain summary for the editor. Fixed-dollar authority stays saved-only; suggest the percentage path only
        // when it is actually open: a rookie-scale contract (CAP_PERCENT_ROOKIE) whose every missing year has a
        // saved or labelled GAME horizon forecast.
        const label = (y: number) => `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
        const years = missingFixed.map(label).join(', ');
        const pctOpen = kind === 'ROOKIE' && missingFixed.every(y => extensionForecastFinancials(save, y).ok);
        blockers.push({ code: 'EXTENSION_FIXED_TERMS_AUTHORITY', kind: 'UNAVAILABLE', detail: `Fixed-dollar terms need saved salary-cap figures for every year of the deal; ${years} ${missingFixed.length > 1 ? 'are' : 'is'} not saved yet.${pctOpen ? ' A percentage-of-cap rookie extension is available instead; its later years use the labelled GAME cap projection.' : ''}` });
    }
    const submissionBlockers: ExtensionBlocker[] = !percent && resolution?.state === 'PENDING_OFFICIAL_START_YEAR' && input.salaries.some(n => n !== input.salaries[0]) ? [{ code: 'EXTENSION_PENDING_FLAT_SCHEDULE_REQUIRED', kind: 'UNAVAILABLE', detail: 'Pending start-year submission currently requires flat fixed salaries until full schedule reconciliation is supported' }] : [];
    // Interest band from the same willingness inputs the response uses (no draw, no odds); unavailable if any is missing.
    const interest = years.length ? extensionInterest(save, { playerId: g.c.playerId, salaries: years.map(y => y.baseSalary), clock: g.clock, promise }) : { available: false as const, reason: 'Interest needs a complete salary schedule.' };
    return { kind, submission: { available: blockers.length === 0 && submissionBlockers.length === 0, blockers: submissionBlockers }, teamId: g.teamId, clock: g.clock, proposal, legal: blockers.length === 0, blockers, validation, books, existingCommitments: commitments, forecast, awardHistory, interest };
}
function previewExtensionSnapshot(save: SaveHandle, raw: unknown, promise: PromiseTerms | null = null) {
    const input = parseExtensionTerms(raw), g = gatherExtensionInputs(save, input.contractId), stateVersion = version(save);
    if (input.playerId !== g.c.playerId)
        throw new ExtensionReadError('Own-team player and contract do not match', 404);
    if (input.expectedVersion !== stateVersion)
        throw new ExtensionReadError('Extension state changed; refresh and preview again', 409);
    const r = inspectGathered(save, g, input, promise);
    return { kind:r.kind, submission: r.submission, teamId: r.teamId, clock: r.clock, stateVersion, proposal: r.proposal, legal: r.legal, blockers: r.blockers, validation: r.validation, books: r.books, existingCommitments: r.existingCommitments, interest: r.interest, ...(r.forecast ? { forecast: r.forecast } : {}),
        ...(g.producer ? { provenance: { model: g.producer.model, label: g.producer.label } } : {}) };
}
/** DEFERRED read snapshots keep evidence, books and fingerprint coherent across connections. */
export function readExtensions(save: SaveHandle) { return save.sqlite.transaction(() => readExtensionsSnapshot(save)).deferred(); }
/** The optional minutes promise is peeled off before the strict term parse; it only changes the interest band and its reasons. */
export function previewExtension(save: SaveHandle, raw: unknown) {
    let rest = raw, promise: PromiseTerms | null = null;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'promise' in raw) {
        const { promise: p, ...r } = raw as Record<string, unknown>;
        try { promise = parsePromiseTerms(p); } catch (e) { throw new ExtensionReadError((e as Error).message); }
        rest = r;
    }
    const out = save.sqlite.transaction(() => previewExtensionSnapshot(save, rest, promise)).deferred();
    return promise ? { ...out, promise: { terms: promise, ...promiseDisclosure(promise, out.clock.executedOnET, (rest as { firstSeason: number }).firstSeason) } } : out;
}
