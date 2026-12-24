import { createHash } from 'node:crypto';
import { cbaEvidence, playerAccolade, CBA_EVIDENCE_KINDS, MAX_AWARD_TYPES, type CbaEvidenceKind, type CbaEvidencePayloads, type SaveHandle } from '@nba/schema';
import { eq, inArray } from 'drizzle-orm';
import { IMPORT_BASELINE_MODEL, NATIVE_MODEL, liveYearMatchesSourced, producerAuthority, sourcedTermSeasons } from './extensionProducerAuthority.js';

/** Server-only operator adapter. Source truth is an explicit trusted operator responsibility.
 * No HTTP route, remote source fetch, or assertion that digest verification proves source truth. */
export class ExtensionEvidenceImportError extends Error {
  constructor(message: string) { super(message); this.name = 'ExtensionEvidenceImportError'; }
}
const fail = (message: string): never => { throw new ExtensionEvidenceImportError(message); };
type Check = (value: unknown) => void;
const string: Check = v => { if (typeof v !== 'string' || !v.trim() || v.length > 512 || /[\u0000-\u001f]/.test(v)) fail('Invalid bounded nonempty string'); };
const integer: Check = v => { if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) fail('Expected nonnegative safe integer'); };
const season: Check = v => { integer(v); if ((v as number) < 1946 || (v as number) > 9998) fail('Invalid season'); };
const boolean: Check = v => { if (typeof v !== 'boolean') fail('Expected boolean'); };
const civil: Check = v => { if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0,10) !== v) fail('Expected valid civil date'); };
const instant: Check = v => { if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString() !== v) fail('Expected canonical UTC instant'); };
const nullable = (check: Check): Check => v => { if (v !== null) check(v); };
const oneOf = (values: readonly unknown[]): Check => v => { if (!values.includes(v)) fail('Invalid enum value'); };
const array = (check: Check, max = 1000): Check => v => { if (!Array.isArray(v) || v.length > max) fail('Invalid bounded array'); (v as unknown[]).forEach(check); };
function object(v: unknown): Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v) || ![Object.prototype,null].includes(Object.getPrototypeOf(v))) return fail('Expected plain object');
  return v as Record<string, any>;
}
const shape = (fields: Record<string, Check>): Check => v => {
  const o = object(v), keys = Object.keys(o);
  if (keys.length !== Object.keys(fields).length || keys.some(k => !Object.hasOwn(fields,k))) fail('Missing or unexpected fields');
  for (const [key,check] of Object.entries(fields)) check(o[key]);
};
function unique(values: unknown[]) { if (new Set(values).size !== values.length) fail('Duplicate values'); }
function consecutive(values: number[]) { if (!values.length || values.some((n,i) => i > 0 && n !== values[i-1]!+1)) fail('Term seasons must be nonempty and consecutive'); }
const year = shape({ season, baseSalary: integer, capHit: integer, taxHit: integer, guaranteeType: oneOf(['FULL','PARTIAL','NONE']), guaranteeAmount: integer, optionType: oneOf(['NONE','PLAYER','TEAM','ETO','ROOKIE_TEAM_OPTION']), optionExercised: nullable(boolean), likelyBonus: integer, unlikelyBonus: integer });
const option: Check = v => {
  const o=object(v);
  if (o.kind === 'NO_OPTION') shape({kind:oneOf(['NO_OPTION'])})(v);
  else if (o.kind === 'UNKNOWN') shape({kind:oneOf(['UNKNOWN']),reason:string})(v);
  else shape({kind:oneOf(['EXERCISED','DECLINED_WITH_EXTENSION']),season,decidedAt:instant,ref:string})(v);
};
const historyFields = (maxOriginal: number): Record<string, Check> => ({playerId:string,teamId:string,originalExecutedOn:civil,originalTermSeasons:array(season,maxOriginal),latestExtension:nullable(shape({executedOn:civil,termSeasons:array(season,10)})),latestRenegotiation:nullable(shape({executedOn:civil,maxSalaryIncreaseBasisPoints:integer})),etoExercised:boolean,optionResolution:option,firstContractTeamId:string,firstContractSeason:season,movements:array(shape({at:instant,season,fromTeamId:string,toTeamId:string,kind:oneOf(['TRADE','WAIVER_CLAIM','FREE_AGENT','OTHER'])})),completionBird:oneOf(['FULL_BIRD','NOT_FULL_BIRD']),isCurrentUnterminatedContract:boolean,priorSeasonOpeners:array(shape({season,date:civil,ref:string}),100),coverage:shape({firstSeason:season,through:instant,originalTerm:boolean,latestExtendedTerm:boolean,movements:boolean,renegotiations:boolean,options:boolean}),termYears:array(year,10)});
const serviceFields: Record<string, Check> = {playerId:string,yosAtSigning:integer,yosAtExtensionStart:nullable(integer),completionBird:oneOf(['FULL_BIRD','NOT_FULL_BIRD','UNKNOWN']),firstSeason:season,through:instant,creditPolicyRef:string};
// 1C5b1 labelled producer variants: explicit exact-key runtime shapes, never an open optional field. Authority comes
// from the row's verified producer receipt (checked below), not from these fields.
const provenance = shape({model:oneOf([IMPORT_BASELINE_MODEL,NATIVE_MODEL]),classification:oneOf(['SECONDARY_USER_APPROVED','GAME_SIMULATION']),convention:oneOf(['GAME_CONVENTION']),label:string});
const baselineMarker = shape({model:oneOf([IMPORT_BASELINE_MODEL]),firstSourcedSeason:season,elapsedTermYears:oneOf(['UNSOURCED']),executionDateBasis:oneOf(['IMPORTED_MOST_RECENT_DATE','GAME_FALLBACK_JULY_1']),originalTermBasis:oneOf(['GAME_IMPORTED_CURRENT_TERM_V1']),dvTeamHistory:oneOf(['SOURCED_CONVENTION','UNSOURCED']),conventionExercisedOptionSeasons:array(season,2)});
const labelled = (v: unknown) => { const o=object(v); return Object.hasOwn(o,'provenance') || Object.hasOwn(o,'baseline'); };
const payloadChecks: Record<CbaEvidenceKind, Check> = {
  MINIMUM_SALARY: shape({contractFirstSeason:season,payableSeason:season,contractYear:integer,yos:integer,amount:integer,scaleRef:string}),
  // The baseline variant permits historical surrogate terms up to 10 seasons (same bound as latestExtension); the pure
  // ordinary extendible-term rule (3..6) is unchanged and still blocks outliers.
  // 1C5b2 native variant: complete native term (ordinary 3..6 bound), provenance, no baseline marker.
  CONTRACT_HISTORY: v => !labelled(v) ? shape(historyFields(6))(v) : Object.hasOwn(object(v),'baseline') ? shape({...historyFields(10),provenance,baseline:baselineMarker})(v) : shape({...historyFields(6),provenance})(v),
  SERVICE_HISTORY: v => labelled(v) ? shape({...serviceFields,provenance})(v) : shape(serviceFields)(v),
  ESTIMATED_AVERAGE: shape({season,amount:integer}),
  EXTENSION_WINDOWS: shape({offseasonStartAt:instant,regularSeasonStartAt:instant,rookieExtensionOpenAt:instant,rookieExtensionCloseAt:instant,lastCompletedRegularSeason:season,calendarVersion:string}),
  AWARD_HISTORY_COVERAGE: shape({playerId:string,completeSeasons:array(season,100)}),
  AWARD_PARTICIPATION: shape({playerId:string,season,completeThrough:instant,regularSeasonComplete:boolean,games:array(shape({gameId:string,season,completedAt:instant,seasonType:oneOf(['REGULAR_SEASON']),playerMinutesDs:integer}),200)}),
  AWARD_EXCEPTION: shape({playerId:string,season,kind:oneOf(['SEASON_ENDING_INJURY','GRIEVANCE','EXTRAORDINARY']),status:oneOf(['PENDING','UPHELD','DENIED']),decidedAt:nullable(instant),decisionRef:string,occurredAt:nullable(instant),jointlySelectedPhysicianConfirmedUnableThroughMay31:nullable(boolean),qualifyingGamesBeforeInjury:nullable(integer),teamGamesBeforeInjury:nullable(integer)}),
};
const eligibility: Check = v => {
  const o=object(v);
  if (o.kind !== 'EVALUATED') return shape({kind:oneOf(['LEGACY_PRE_2023','OFFICIAL_FINAL_AWARD'])})(v);
  shape({kind:oneOf(['EVALUATED']),result:shape({eligible:boolean,status:oneOf(['ELIGIBLE','INELIGIBLE','INSUFFICIENT_EVIDENCE','NOT_FINAL']),route:nullable(oneOf(['STANDARD_65','SEASON_ENDING_62','GRIEVANCE_UPHELD','EXTRAORDINARY_UPHELD'])),qualifyingGames:nullable(integer),fullMinutesGames:nullable(integer),nearMissGamesUsed:nullable(integer),violations:array(shape({code:string,kind:oneOf(['INVALID','INELIGIBLE','UNAVAILABLE']),detail:string}),100)})})(v);
  if (o.result.eligible !== (o.result.status === 'ELIGIBLE')) fail('Contradictory award eligibility');
};
const evidenceCheck = shape({id:string,kind:oneOf(CBA_EVIDENCE_KINDS),subjectId:string,contractId:nullable(string),season:nullable(season),effectiveAt:instant,supersedesId:nullable(string),status:oneOf(['KNOWN','UNKNOWN']),payload:()=>{},reason:nullable(string)});
const accoladeCheck = shape({id:string,playerId:string,season,type:oneOf(MAX_AWARD_TYPES),awardedAt:instant,recognition:oneOf(['OFFICIAL_FINAL','PENDING','REVOKED']),evidenceId:string,eligibility,supersedesId:nullable(string)});
/** Stable serialization for immutable revision comparisons (never interpolated as SQL). */
function canonical(v: any): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k)+':'+canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
export interface ExtensionEvidenceIdentity { kind: CbaEvidenceKind; subjectId: string; contractId: string | null; season: number | null }
export function readEffectiveExtensionEvidence<K extends CbaEvidenceKind>(save: SaveHandle, identity: ExtensionEvidenceIdentity & {kind: K}, asOf: string): {status:'KNOWN';value:CbaEvidencePayloads[K];ref:string} | {status:'UNKNOWN';reason:string;ref?:string} {
  instant(asOf);
  const row = save.sqlite.prepare(`SELECT * FROM cba_evidence WHERE kind=? AND subject_id=? AND contract_id IS ? AND season IS ? AND effective_at <= ? ORDER BY effective_at DESC, rowid DESC LIMIT 1`).get(identity.kind,identity.subjectId,identity.contractId,identity.season,asOf) as {id:string;status:string;payload:string|null;reason:string|null}|undefined;
  if (!row) return {status:'UNKNOWN',reason:'No sourced evidence revision covers this identity/as-of instant'};
  if (row.status === 'UNKNOWN') return {status:'UNKNOWN',reason:row.reason!,ref:row.id};
  return {status:'KNOWN',value:JSON.parse(row.payload!) as CbaEvidencePayloads[K],ref:row.id};
}
/** Internal shared validation for trusted import and simulation continuation; does not write authority. */
export function checkExtensionEvidenceIdentityAndCoverage(save: SaveHandle, r: Record<string, any>) {
  const p=r.payload, kind=r.kind as CbaEvidenceKind;
  let contractType: string | null = null;
  if (r.contractId !== null) {
    const c=save.sqlite.prepare('SELECT player_id,team_id,terminated_date,type FROM contract WHERE id=?').get(r.contractId) as {player_id:string;team_id:string;terminated_date:string|null;type:string}|undefined;
    contractType = c?.type ?? null;
    if (!c || c.player_id !== r.subjectId) fail('Contract/player identity mismatch');
    if (kind === 'CONTRACT_HISTORY' && r.status === 'KNOWN' && (p.teamId !== c!.team_id || p.isCurrentUnterminatedContract !== (c!.terminated_date === null))) fail('Contract team/termination mismatch');
  }
  if (['CONTRACT_HISTORY','SERVICE_HISTORY','MINIMUM_SALARY','AWARD_HISTORY_COVERAGE','AWARD_PARTICIPATION','AWARD_EXCEPTION'].includes(kind)) {
    if (!save.sqlite.prepare('SELECT 1 FROM player WHERE person_id=?').get(r.subjectId)) fail('Unknown player');
    if (r.status === 'KNOWN' && kind !== 'MINIMUM_SALARY' && p.playerId !== r.subjectId) fail('Payload/player identity mismatch');
  }
  if (kind === 'CONTRACT_HISTORY' && r.contractId === null) fail('Contract history requires contract identity');
  if (r.status === 'UNKNOWN') return;
  payloadChecks[kind](p);
  // 1C5b1: labelled producer metadata is honoured only on an authentic producer revision (or a daily continuity
  // revision of one). TRUSTED_IMPORT rows (no SIMULATION source) and generic simulation rows are refused outright.
  const baseline = kind === 'CONTRACT_HISTORY' && Object.hasOwn(p,'baseline') ? p.baseline as {firstSourcedSeason:number;conventionExercisedOptionSeasons:number[]} : null;
  if ((kind === 'CONTRACT_HISTORY' || kind === 'SERVICE_HISTORY') && Object.hasOwn(p,'provenance') && !producerAuthority(save,r)) fail('Labelled producer metadata requires an authentic producer receipt');
  if (['ESTIMATED_AVERAGE','AWARD_PARTICIPATION','AWARD_EXCEPTION'].includes(kind) && p.season !== r.season) fail('Payload season mismatch');
  if (kind === 'ESTIMATED_AVERAGE' && (r.contractId !== null || r.subjectId !== 'LEAGUE' || p.amount === 0)) fail('Estimated average must be a positive league estimate');
  if (kind === 'EXTENSION_WINDOWS' && (r.subjectId !== 'LEAGUE' || r.season === null || r.contractId !== null || !(p.offseasonStartAt < p.regularSeasonStartAt && p.rookieExtensionOpenAt < p.rookieExtensionCloseAt && p.rookieExtensionCloseAt < p.regularSeasonStartAt))) fail('Invalid league calendar coverage/order');
  if (kind === 'MINIMUM_SALARY') {
    if (r.contractId === null) fail('Applicable minimum requires contract history identity');
    const history=readEffectiveExtensionEvidence(save,{kind:'CONTRACT_HISTORY',subjectId:r.subjectId,contractId:r.contractId,season:null},r.effectiveAt);
    if (history.status !== 'KNOWN') return fail('Applicable minimum requires complete sourced original contract history');
    if (history.value.coverage.through < r.effectiveAt || !history.value.coverage.originalTerm || !history.value.originalTermSeasons.length) fail('Applicable minimum requires complete sourced original contract history');
    if (p.contractFirstSeason !== history.value.originalTermSeasons[0] || p.payableSeason !== r.season || p.contractYear < 1 || p.contractYear !== p.payableSeason-p.contractFirstSeason+1 || p.amount < 1 || p.yos > 50) fail('Invalid sourced original contract minimum identity/year');
    const service=readEffectiveExtensionEvidence(save,{kind:'SERVICE_HISTORY',subjectId:r.subjectId,contractId:r.contractId,season:null},r.effectiveAt);
    if (service.status !== 'KNOWN' || service.value.through < r.effectiveAt || service.value.yosAtExtensionStart !== p.yos) fail('Applicable minimum requires matching sourced start-year service');
  }
  if (kind === 'SERVICE_HISTORY') {
    if (p.through < r.effectiveAt || p.through.slice(0,4) < String(p.firstSeason) || p.yosAtSigning > 50 || (p.yosAtExtensionStart !== null && (p.yosAtExtensionStart < p.yosAtSigning || p.yosAtExtensionStart > 50))) fail('Invalid service coverage');
  }
  if (kind === 'AWARD_HISTORY_COVERAGE') { unique(p.completeSeasons); if (!p.completeSeasons.length || r.season !== null || r.contractId !== null) fail('Invalid award history coverage'); }
  if (kind === 'AWARD_PARTICIPATION') {
    unique(p.games.map((g:any)=>g.gameId));
    if (p.completeThrough < r.effectiveAt || p.games.some((g:any)=>g.season !== r.season || g.completedAt > p.completeThrough || g.playerMinutesDs > 72000)) fail('Invalid participation coverage');
  }
  if (kind === 'AWARD_EXCEPTION') {
    if ((p.status === 'PENDING') !== (p.decidedAt === null) || p.decidedAt > r.effectiveAt) fail('Invalid exception decision time');
    if (p.kind === 'SEASON_ENDING_INJURY') {
      if (!p.occurredAt || p.occurredAt > r.effectiveAt || p.jointlySelectedPhysicianConfirmedUnableThroughMay31 === null || p.qualifyingGamesBeforeInjury === null || p.teamGamesBeforeInjury === null || p.qualifyingGamesBeforeInjury > p.teamGamesBeforeInjury) fail('Missing/contradictory physician injury determination');
    } else if ([p.occurredAt,p.jointlySelectedPhysicianConfirmedUnableThroughMay31,p.qualifyingGamesBeforeInjury,p.teamGamesBeforeInjury].some(v=>v !== null)) fail('Irrelevant injury facts on adjudication');
  }
  if (kind === 'CONTRACT_HISTORY') {
    consecutive(p.originalTermSeasons); const terms=p.latestExtension?.termSeasons ?? p.originalTermSeasons; consecutive(terms);
    const coverage=p.coverage;
    if (!['originalTerm','latestExtendedTerm','movements','renegotiations','options'].every(k=>coverage[k] === true) || coverage.through < r.effectiveAt || coverage.firstSeason > p.firstContractSeason || coverage.firstSeason > p.originalTermSeasons[0]) fail('Incomplete contract history coverage must remain UNKNOWN');
    if (p.originalExecutedOn > r.effectiveAt.slice(0,10) || (p.latestExtension && (p.latestExtension.executedOn < p.originalExecutedOn || p.latestExtension.executedOn > r.effectiveAt.slice(0,10))) || (p.latestRenegotiation && (p.latestRenegotiation.executedOn < p.originalExecutedOn || p.latestRenegotiation.executedOn > r.effectiveAt.slice(0,10)))) fail('Invalid execution chronology');
    // Ordinary history: termYears == the full term. Verified baseline: exactly the nonempty sourced suffix from
    // firstSourcedSeason, which must lie inside the term (the final season is therefore always present).
    if (baseline && !terms.includes(baseline.firstSourcedSeason)) fail('Baseline first sourced season outside its term');
    if (canonical(p.termYears.map((y:any)=>y.season)) !== canonical(sourcedTermSeasons(p))) fail('Incomplete original/latest-extended term years');
    for (const y of p.termYears) if (y.baseSalary === 0 || y.guaranteeAmount > y.baseSalary || (y.guaranteeType === 'FULL' && y.guaranteeAmount !== y.baseSalary) || (y.guaranteeType === 'NONE' && y.guaranteeAmount !== 0) || (y.optionType === 'NONE' && y.optionExercised !== null)) fail('Contradictory contract-year terms');
    // A pending rookie option is representable only on a verified baseline or a native rookie-scale signing; it stays ineligible downstream.
    const nativeRookie = !baseline && p.provenance?.model === NATIVE_MODEL && contractType === 'ROOKIE_SCALE';
    const pending = (baseline !== null || nativeRookie) && p.optionResolution.kind === 'UNKNOWN' && p.optionResolution.reason === 'PENDING_OPTION_DECISION';
    if ((p.optionResolution.kind === 'UNKNOWN' && !pending) || (p.optionResolution.kind === 'NO_OPTION' && p.termYears.some((y:any)=>y.optionType !== 'NONE')) || (p.optionResolution.decidedAt && p.optionResolution.decidedAt > r.effectiveAt)) fail('Unresolved/contradictory option coverage');
    if (baseline) {
      unique(baseline.conventionExercisedOptionSeasons);
      for (const s of baseline.conventionExercisedOptionSeasons) {
        const y=p.termYears.find((t:any)=>t.season === s), ordinal=s-p.originalTermSeasons[0];
        if (contractType !== 'ROOKIE_SCALE' || p.originalTermSeasons.length !== 4 || p.latestExtension !== null || (ordinal !== 2 && ordinal !== 3) || !y || y.optionType !== 'ROOKIE_TEAM_OPTION' || y.optionExercised !== true) fail('Baseline option convention must name exercised rookie third/fourth-year seasons');
      }
    }
    if (p.optionResolution.kind !== 'NO_OPTION' && !pending) {
      const optionYear=p.termYears.find((y:any)=>y.season === p.optionResolution.season);
      if (!optionYear || optionYear.optionType === 'NONE' || optionYear.optionExercised !== (p.optionResolution.kind === 'EXERCISED')) fail('Option resolution does not match term');
    }
    for (const id of [p.teamId,p.firstContractTeamId,...p.movements.flatMap((m:any)=>[m.fromTeamId,m.toTeamId])]) if (!save.sqlite.prepare('SELECT 1 FROM team WHERE id=?').get(id)) fail('Unknown historical team identity');
    let movementTeam=p.firstContractTeamId;
    for (const movement of p.movements) { if (movement.fromTeamId !== movementTeam || movement.fromTeamId === movement.toTeamId) fail('Discontinuous movement history'); movementTeam=movement.toTeamId; }
    if (movementTeam !== p.teamId) fail('Movement history does not reach current team');
    if (p.movements.some((m:any,i:number)=>m.at > coverage.through || m.season < coverage.firstSeason || (i>0 && m.at < p.movements[i-1].at))) fail('Movement coverage/chronology mismatch');
    unique(p.priorSeasonOpeners.map((o:any)=>o.season));
    const live=save.sqlite.prepare('SELECT * FROM contract_year WHERE contract_id=? ORDER BY season').all(r.contractId) as Record<string,any>[];
    for (const y of live) {
      const supplied=p.termYears.find((t:any)=>t.season === y.season);
      if (!supplied) fail('Imported term omits saved contract season');
      const fields={baseSalary:'base_salary',capHit:'cap_hit',taxHit:'tax_hit',guaranteeType:'guarantee_type',guaranteeAmount:'guarantee_amount',optionType:'option_type',likelyBonus:'likely_bonus',unlikelyBonus:'unlikely_bonus'};
      if (baseline ? !liveYearMatchesSourced(y,supplied,baseline.conventionExercisedOptionSeasons) : Object.entries(fields).some(([k,col])=>supplied[k] !== y[col]) || supplied.optionExercised !== (y.option_exercised === null ? null : Boolean(y.option_exercised))) fail('Imported term contradicts saved contract years');
    }
  }
}

/** Accept already-parsed operator input only. All changes roll back on any invalid/conflicting row. */
export function importTrustedExtensionEvidence(save: SaveHandle, input: unknown): {insertedEvidence:number;insertedAccolades:number} {
  return importEvidence(save,input,false);
}

/** Internal server writer: caller owns rollback and the existing write transaction. No route exposes this entry. */
export function importTrustedExtensionEvidenceInTransaction(save: SaveHandle, input: unknown): {insertedEvidence:number;insertedAccolades:number} {
  if (!save.sqlite.inTransaction) fail('Trusted evidence requires an outer write transaction');
  return importEvidence(save,input,true);
}

function importEvidence(save: SaveHandle, input: unknown, inTransaction: boolean): {insertedEvidence:number;insertedAccolades:number} {
  shape({version:oneOf([1]),source:shape({ref:string,digest:v=>{if(typeof v !== 'string'|| !/^[a-f0-9]{64}$/.test(v)) fail('Invalid SHA-256 digest');},content:v=>{if(typeof v !== 'string'||!v.length||Buffer.byteLength(v,'utf8')>2_000_000) fail('Invalid bounded UTF-8 source content');}}),recordedAt:instant,evidence:array(evidenceCheck,inTransaction ? Infinity : 1000),accolades:array(accoladeCheck,inTransaction ? Infinity : 1000)})(input);
  const b=object(input);
  if (createHash('sha256').update(b.source.content,'utf8').digest('hex') !== b.source.digest) fail('Source digest mismatch');
  unique(b.evidence.map((r:any)=>r.id)); unique(b.accolades.map((r:any)=>r.id));
  // Bound nested payloads before traversing or serializing them. Reject cycles, prototypes and getters.
  let nodes=0;
  function bounded(v:unknown,depth=0):void {
    if (++nodes>100000 || depth>16) fail('Evidence payload exceeds structural limit');
    if (v===null || typeof v==='boolean') return;
    if (typeof v==='number') { integer(v); return; }
    if (typeof v==='string') { if (v.length>2000) fail('Payload string too long'); return; }
    if (Array.isArray(v)) { if(v.length>1000) fail('Payload array too long'); v.forEach(x=>bounded(x,depth+1)); return; }
    const o=object(v); for(const [k,d] of Object.entries(Object.getOwnPropertyDescriptors(o))) { if(['__proto__','prototype','constructor'].includes(k)||!('value' in d)) fail('Unsafe payload object'); bounded(d.value,depth+1); }
  }
  for (const r of b.evidence) bounded(r.payload);
  const write = () => {
    let insertedEvidence=0,insertedAccolades=0;
    for (const r of b.evidence) {
      if ((r.status==='KNOWN' && (r.payload===null || r.reason!==null)) || (r.status==='UNKNOWN' && (r.payload!==null || !r.reason))) fail('Invalid KNOWN/UNKNOWN payload/reason');
      const row={...r,payloadVersion:1,sourceKind:'TRUSTED_IMPORT' as const,sourceRef:b.source.ref,sourceDigest:b.source.digest,recordedAt:b.recordedAt};
      const prior=save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id,r.id)).get();
      if (prior) { if(canonical(prior)!==canonical(row)) fail('Conflicting evidence ID revision'); continue; }
      if (r.effectiveAt > b.recordedAt) fail('Evidence cannot be recorded before it is effective');
      checkExtensionEvidenceIdentityAndCoverage(save,r);
      if (r.status === 'KNOWN' && (r.payload.coverage?.through ?? r.payload.through ?? r.payload.completeThrough ?? r.effectiveAt) > b.recordedAt) fail('Historical coverage cannot assert future facts');
      if(r.supersedesId) {
        const previous=save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id,r.supersedesId)).get();
        if (!previous || previous.recordedAt > row.recordedAt) fail('Invalid recorded revision chronology');
      }
      save.db.insert(cbaEvidence).values(row).run(); insertedEvidence++;
    }
    for(const r of b.accolades) {
      const evidence=save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id,r.evidenceId)).get();
      const p=evidence?.payload as CbaEvidencePayloads['AWARD_HISTORY_COVERAGE']|null;
      if(!evidence || evidence.kind!=='AWARD_HISTORY_COVERAGE' || evidence.subjectId!==r.playerId || evidence.status!=='KNOWN' || !p?.completeSeasons.includes(r.season) || evidence.effectiveAt<r.awardedAt) fail('Accolade requires matching sourced award coverage');
      if (evidence!.sourceKind !== 'TRUSTED_IMPORT' || evidence!.sourceRef !== b.source.ref || evidence!.sourceDigest !== b.source.digest || evidence!.recordedAt !== b.recordedAt) fail('Accolade source provenance must match its immutable evidence revision');
      if (r.supersedesId) {
        const predecessor=save.db.select().from(playerAccolade).where(eq(playerAccolade.id,r.supersedesId)).get();
        const predecessorEvidence=predecessor && save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id,predecessor.evidenceId)).get();
        if (!predecessorEvidence || predecessorEvidence.effectiveAt > evidence!.effectiveAt || predecessorEvidence.recordedAt > evidence!.recordedAt) fail('Invalid accolade evidence effective/recorded chronology');
      }
      if(r.recognition==='OFFICIAL_FINAL' && !['OFFICIAL_FINAL_AWARD','LEGACY_PRE_2023'].includes(r.eligibility.kind)) fail('Trusted official award requires recognized final source');
      if(r.eligibility.kind==='LEGACY_PRE_2023' && r.season>=2023) fail('Legacy recognition cannot bypass current award rules');
      const prior=save.db.select().from(playerAccolade).where(eq(playerAccolade.id,r.id)).get();
      if(prior) { if(canonical(prior)!==canonical(r)) fail('Conflicting accolade ID revision'); continue; }
      save.db.insert(playerAccolade).values(r).run(); insertedAccolades++;
    }
    return {insertedEvidence,insertedAccolades};
  };
  return inTransaction ? write() : save.sqlite.transaction(write).immediate();
}

/** Resolve immutable accolade chains at an instant without deleting superseded/revoked history. */
export function readEffectivePlayerAccolades(save: SaveHandle, playerId: string, asOf: string) {
  string(playerId); instant(asOf);
  const rows = save.db.select().from(playerAccolade).where(eq(playerAccolade.playerId,playerId)).all();
  const ids = [...new Set(rows.map(row => row.evidenceId))];
  const evidence = new Map((ids.length ? save.db.select().from(cbaEvidence).where(inArray(cbaEvidence.id,ids)).all() : []).map(row => [row.id,row]));
  const byId = new Map(rows.map(row => [row.id,row]));
  const isEffective = (row: typeof rows[number], seen = new Set<string>()): boolean => {
    if (seen.has(row.id) || row.awardedAt > asOf || (evidence.get(row.evidenceId)?.effectiveAt ?? '\uffff') > asOf) return false;
    if (row.supersedesId === null) return true;
    seen.add(row.id);
    const predecessor=byId.get(row.supersedesId);
    return predecessor !== undefined && isEffective(predecessor,seen);
  };
  const effective = rows.filter(row => isEffective(row));
  const superseded = new Set(effective.map(row => row.supersedesId).filter(Boolean));
  return effective.filter(row => !superseded.has(row.id)).sort((a,b) => a.season-b.season || a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
}
