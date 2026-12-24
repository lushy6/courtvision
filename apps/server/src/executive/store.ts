import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { ACHIEVEMENTS } from './catalog.js';
import { ACADEMY_LESSONS, DEFAULT_IDENTITY, executiveLevel, executiveXp, parseIdentity, type AcademyLessonId, type ExecutiveIdentity, type ExecutiveLevel } from './meta.js';

export type Measurements = Record<string, number | null>;
export interface ExecutiveFact { slot: string; sourceId: string; metrics: Measurements }
interface Earned { earnedAt: string; claimedAt: string | null }
interface State { version: 1; profileId: string; lineages: Record<string, Measurements>; earned: Record<string, Earned>; facts?: Record<string, Record<string, ExecutiveFact>>;
  /** Cosmetic meta-progression; optional so older profiles and exports stay valid. */
  identity?: ExecutiveIdentity; academy?: Record<string, string>; flags?: { hasSeenOnboardingPrompt?: boolean } }
export interface ExecutiveProfileDto { profileId: string; metrics: Measurements; lineages: number;
  identity: ExecutiveIdentity; identitySet: boolean; level: ExecutiveLevel; academy: { completed: string[]; total: number }; hasSeenOnboardingPrompt: boolean;
  achievements: { id: string; name: string; category: string; tier: string; description: string; evidence: string; hidden: boolean; progress: number | null; target: number; earnedAt: string | null; claimedAt: string | null }[] }
/** An independent local SQLite file, never a franchise schema or a save folder member. */
export class ExecutiveStore {
  private readonly db: Database.Database;
  constructor(path: string) {
    this.db = new Database(path);
    try {
    this.db.pragma('busy_timeout = 5000');
    if ((this.db.pragma('quick_check', { simple: true })) !== 'ok') throw new Error('Executive profile needs recovery; original file preserved.');
    this.db.pragma('journal_mode = WAL');
    this.db.exec('CREATE TABLE IF NOT EXISTS executive_profile (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)');
    this.db.prepare('INSERT OR IGNORE INTO executive_profile(id,payload) VALUES(1,?)').run(JSON.stringify({ version: 1, profileId: randomUUID(), lineages: {}, earned: {} }));
    } catch(error) { this.db.close(); throw error; }
  }
  close() { this.db.close(); }
  private read(): State {
    const s = JSON.parse((this.db.prepare('SELECT payload FROM executive_profile WHERE id=1').get() as { payload: string }).payload) as State;
    if (s.version !== 1 || !s.profileId || !s.lineages || !s.earned) throw new Error('Unsupported executive profile; original data preserved.');
    return s;
  }
  private write(s: State) { this.db.prepare('UPDATE executive_profile SET payload=? WHERE id=1').run(JSON.stringify(s)); }
  private totals(s: State): Measurements {
    const keys = new Set(Object.values(s.lineages).flatMap(m => Object.keys(m)));
    const peaks = new Set(['consecutiveTitles','consecutiveFinalsLosses','deadlineTradesPeak','roadWinsPeak','seventyThreeRing','cinderella','perfectPlayoffs','apronRing','fiscalRing','fourGameSevensRing']);
    return Object.fromEntries([...keys].map(key => {
      const known = Object.values(s.lineages).map(m => m[key]).filter((n): n is number => typeof n === 'number');
      return [key, known.length ? peaks.has(key) ? Math.max(...known) : known.reduce((a,b) => a+b,0) : null];
    }).concat([['academyLessons', Object.keys(s.academy ?? {}).length]]));
  }
  private unlock(s: State) {
    const metrics = this.totals(s), unlocked: string[] = [];
    for (const a of ACHIEVEMENTS) if (!s.earned[a.id] && (metrics[a.metric] ?? -1) >= a.target) {
      s.earned[a.id] = { earnedAt:new Date().toISOString(),claimedAt:null }; unlocked.push(a.id);
    }
    return unlocked;
  }
  view(): ExecutiveProfileDto {
    const s = this.read(), metrics = this.totals(s);
    const tiers = ACHIEVEMENTS.filter(a => s.earned[a.id]).map(a => a.tier), completed = Object.keys(s.academy ?? {});
    return { profileId: s.profileId, metrics, lineages: Object.keys(s.lineages).length,
      identity: s.identity ?? DEFAULT_IDENTITY, identitySet: !!s.identity, level: executiveLevel(executiveXp(metrics, tiers, completed.length)),
      academy: { completed, total: ACADEMY_LESSONS.length }, hasSeenOnboardingPrompt: !!s.flags?.hasSeenOnboardingPrompt, achievements: ACHIEVEMENTS.map(a => {
      const earned = s.earned[a.id], hidden = a.hidden && !earned;
      return { id:a.id, name:hidden?'Hidden achievement':a.name, category:a.category, tier:a.tier, description:hidden?'Earn this secret feat to reveal it.':a.trigger,
        evidence:hidden?'Hidden until earned.':a.evidence, hidden, progress:hidden?null:metrics[a.metric] === undefined || metrics[a.metric] === null ? null : Math.min(a.target,metrics[a.metric]!),
        target:a.target, earnedAt:earned?.earnedAt??null, claimedAt:earned?.claimedAt??null };
    }) };
  }
  sync(lineage: string, measurements: Measurements, facts: ExecutiveFact[] = []) {
    return this.db.transaction(() => {
      const s = this.read(), prior = s.lineages[lineage] ?? {};
      s.facts ??= {};
      const receipts = s.facts[lineage] ??= {};
      for(const fact of facts) if(!receipts[fact.slot]) receipts[fact.slot]=fact;
      const canonical: Measurements = {};
      for(const fact of Object.values(receipts))for(const[key,n]of Object.entries(fact.metrics))if(n!==null)canonical[key]=(canonical[key]??0)+n;
      // A restored/forked save replaces its own high-water measurements, never adds another franchise.
      s.lineages[lineage] = { ...prior };
      for (const [key,n] of Object.entries({...measurements,...canonical})) if (n !== null && Number.isFinite(n) && n >= 0) s.lineages[lineage]![key] = Math.max(prior[key] ?? 0,n);
      const unlocked = this.unlock(s);
      this.write(s); return { profile:this.view(),unlocked };
    }).immediate();
  }
  claim(id: string) {
    return this.db.transaction(() => {
      const s = this.read(), earned = s.earned[id];
      if (!earned) return { profile:this.view(),claimed:false };
      if (earned.claimedAt) return { profile:this.view(),claimed:false };
      earned.claimedAt = new Date().toISOString(); this.write(s);
      return { profile:this.view(),claimed:true };
    }).immediate();
  }
  setIdentity(raw: unknown) {
    const identity = parseIdentity(raw);
    return this.db.transaction(() => { const s = this.read(); s.identity = identity; this.write(s); return this.view(); }).immediate();
  }
  markOnboardingSeen() {
    return this.db.transaction(() => { const s = this.read(); (s.flags ??= {}).hasSeenOnboardingPrompt = true; this.write(s); return this.view(); }).immediate();
  }
  /** Idempotent: a lesson counts once, however many times it is replayed. */
  completeLesson(id: string) {
    if (!ACADEMY_LESSONS.includes(id as AcademyLessonId)) throw new Error('Unknown GM Academy lesson.');
    return this.db.transaction(() => {
      const s = this.read(), academy = s.academy ??= {};
      const first = !academy[id]; if (first) academy[id] = new Date().toISOString();
      const unlocked = this.unlock(s); this.write(s);
      return { profile:this.view(),completed:first,unlocked };
    }).immediate();
  }
  export() { return this.read(); }
  /** Explicit recovery from an executive export, never from an individual franchise file. */
  restore(raw: unknown, confirmation: string) {
    if(confirmation!=='RESTORE EXECUTIVE PROFILE')throw new Error('Exact restore confirmation required.');
    const s=raw as State;
    if(!s||s.version!==1||typeof s.profileId!=='string'||!s.profileId||!s.lineages||typeof s.lineages!=='object'||!s.earned||typeof s.earned!=='object')throw new Error('Invalid executive export.');
    const validMetrics=(m:Measurements)=>m&&typeof m==='object'&&Object.entries(m).every(([key,n])=>/^[a-zA-Z0-9_]{1,100}$/.test(key)&&(n===null||typeof n==='number'&&Number.isFinite(n)&&n>=0));
    if(!Object.entries(s.lineages).every(([id,m])=>/^[a-zA-Z0-9:_-]{1,200}$/.test(id)&&validMetrics(m)))throw new Error('Invalid lineage evidence.');
    if(!Object.entries(s.earned).every(([id,e])=>ACHIEVEMENTS.some(a=>a.id===id)&&e&&Number.isFinite(Date.parse(e.earnedAt))&&(e.claimedAt===null||Number.isFinite(Date.parse(e.claimedAt)))))throw new Error('Invalid achievement receipts.');
    if(s.identity!==undefined)parseIdentity(s.identity);
    if(s.academy!==undefined&&(!s.academy||typeof s.academy!=='object'||!Object.entries(s.academy).every(([id,at])=>ACADEMY_LESSONS.includes(id as AcademyLessonId)&&Number.isFinite(Date.parse(at)))))throw new Error('Invalid academy receipts.');
    if(s.flags!==undefined&&(!s.flags||typeof s.flags!=='object'))throw new Error('Invalid profile flags.');
    if(s.facts&&!Object.entries(s.facts).every(([id,rows])=>Object.hasOwn(s.lineages,id)&&rows&&Object.values(rows).every(f=>f&&typeof f.slot==='string'&&typeof f.sourceId==='string'&&validMetrics(f.metrics))))throw new Error('Invalid source receipts.');
    this.db.transaction(()=>{
      const restored=JSON.parse(JSON.stringify(s)) as State,current=this.read();
      if(current.profileId===restored.profileId){
        for(const[lineage,values]of Object.entries(current.lineages)){
          restored.lineages[lineage]??={};
          for(const[key,n]of Object.entries(values))if(n!==null)restored.lineages[lineage]![key]=Math.max(n,restored.lineages[lineage]![key]??0);
        }
        restored.facts??={};for(const[lineage,rows]of Object.entries(current.facts??{}))restored.facts[lineage]={...restored.facts[lineage],...rows};
        for(const[id,earned]of Object.entries(current.earned))restored.earned[id]=earned.claimedAt?earned:restored.earned[id]??earned;
        restored.academy={...current.academy,...restored.academy};if(!restored.identity&&current.identity)restored.identity=current.identity;
        if(current.flags?.hasSeenOnboardingPrompt)(restored.flags??={}).hasSeenOnboardingPrompt=true;
      }
      this.write(restored);
    }).immediate();
    return this.view();
  }
  reset(confirmation: string) {
    if (confirmation !== 'RESET EXECUTIVE PROFILE') throw new Error('Exact reset confirmation required.');
    this.db.transaction(() => this.write({version:1,profileId:randomUUID(),lineages:{},earned:{}})).immediate();
    return this.view();
  }
}
