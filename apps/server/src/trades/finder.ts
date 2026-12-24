import { tradeRightsInventory } from '../draft/tradeRights.js';
import { desc, eq, inArray } from 'drizzle-orm';
import { capHit, type Trade } from '@nba/cba';
import { contract, contractYear, draftPick, person, rosterSlot, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { buildInspectBase, inspect, TradeError, type TradePreview } from '../transactions/tradeService.js';
import { tradeMarketView } from './market.js';

export interface FinderAsset { kind: 'PLAYER' | 'PICK' | 'DRAFT_RIGHTS'; assetId: string }
export interface TradeFinderInput { mode: 'SHOP' | 'TARGET'; assets: FinderAsset[] }
export interface TradeFinderDto {
  offers: { proposal: Trade; preview: TradePreview; partnerId: string }[];
  assetDetails?: Record<string, { label: string; player?: { position: string; salary: number } }>;
  inspected: number; truncated: boolean; note: string; teamsChecked?: number; rosterBlocked?: boolean; rosterCapacityBlocked?: boolean;
  rejections?: { code: string; detail: string; count: number }[];
}
const key = (a: FinderAsset) => `${a.kind}:${a.assetId}`;
export function findTrades(save: SaveHandle, raw: unknown): TradeFinderDto {
  if (!raw || typeof raw !== 'object') throw new TradeError(400, 'INVALID_FINDER', 'Choose a package to shop or a rival asset to target.');
  const input = raw as TradeFinderInput;
  if (!['SHOP', 'TARGET'].includes(input.mode) || !Array.isArray(input.assets) || !input.assets.length || input.assets.length > 8
    || (input.mode === 'TARGET' && input.assets.length !== 1) || input.assets.some(a => !a || !['PLAYER', 'PICK', 'DRAFT_RIGHTS'].includes(a.kind) || typeof a.assetId !== 'string' || !a.assetId || a.assetId.length > 200)
    || new Set(input.assets.map(key)).size !== input.assets.length) throw new TradeError(400, 'INVALID_FINDER', 'Shop 1–8 distinct assets, or target one rival asset.');
  return save.sqlite.transaction(() => search(save, input, undefined, true))();
}
/** P11-2: the same bounded search, optionally limited to some partners (caller owns the transaction). */
export function searchOffers(save: SaveHandle, input: TradeFinderInput, only?: readonly string[]): TradeFinderDto { return search(save, input, only); }
function search(save: SaveHandle, input: TradeFinderInput, only?: readonly string[], interactive = false): TradeFinderDto {
  const meta = save.db.select().from(saveMeta).get()!;
  const user = meta.userTeamId;
  if (!user) throw new TradeError(409, 'FINDER_NO_TEAM', 'A managed franchise is required.');
  const current = save.db.select().from(season).orderBy(desc(season.season)).get()!;
  const capSeason = meta.currentDate >= `${current.season + 1}-07-01` ? current.season + 1 : current.season;
  const contracts = save.db.select().from(contract).all();
  const years = save.db.select().from(contractYear).where(eq(contractYear.season, capSeason)).all();
  const market = tradeMarketView(save);
  type Asset = FinderAsset & { owner: string; salary: number; onBlock: boolean; draftYear?: number };
  const assets: Asset[] = save.db.select().from(rosterSlot).all().filter(s => s.slotType === 'STANDARD').map(s => {
    const c = contracts.find(c => c.playerId === s.playerId && c.teamId === s.teamId && c.terminatedDate === null && (!c.termEnd || c.termEnd >= meta.currentDate));
    return { kind: 'PLAYER', assetId: s.playerId, owner: s.teamId, salary: c ? years.find(y => y.contractId === c.id)?.capHit ?? 0 : 0,
      onBlock: market.tags.some(t => t.kind === 'PLAYER' && t.assetId === s.playerId && t.status === 'ON_THE_BLOCK') };
  });
  for (const p of save.db.select().from(draftPick).all().filter(p => !p.extinguished && !p.resolvedPlayerId && !p.frozenPermanent && !p.penaltyMoveToEnd)) assets.push({ kind: 'PICK', assetId: p.id, owner: p.currentOwnerId, salary: 0, draftYear: p.draftYear,
    onBlock: market.tags.some(t => t.kind === 'PICK' && t.assetId === p.id && t.status === 'ON_THE_BLOCK') });
  if (input.assets.some(a => a.kind === 'DRAFT_RIGHTS')) for (const r of tradeRightsInventory(save)) assets.push({ kind: 'DRAFT_RIGHTS', assetId: r.playerId, owner: r.owner, salary: 0, onBlock: false });
  const selected = input.assets.map(a => assets.find(x => key(x) === key(a)));
  if (selected.some(a => !a || (input.mode === 'SHOP' ? a.owner !== user : a.owner === user))) throw new TradeError(409, 'FINDER_ASSET_NOT_OWNED', 'The selected assets must still belong to the expected franchise.');
  const chosen = selected as Asset[];
  if (chosen.some(a => a.owner === user && market.tags.some(t => t.kind === a.kind && t.assetId === a.assetId && t.status === 'UNTOUCHABLE')))
    throw new TradeError(409, 'FINDER_UNTOUCHABLE', 'Clear the untouchable tag before shopping this asset.');
  const salary = chosen.reduce((n, a) => n + a.salary, 0);
  const partners = input.mode === 'TARGET' ? [chosen[0]!.owner] : save.db.select({ id: team.id }).from(team).all().map(t => t.id).filter(id => id !== user && (!only || only.includes(id))).sort();
  const base = interactive ? buildInspectBase(save) : undefined;
  const rosterMax = base?.flags.capHoldsApply ? 21 : 15;
  const rosterSizes = new Map(Object.entries(base?.teams ?? {}).map(([id, entry]) => [id, entry.books.contracts.filter(c => c.type !== 'TWO_WAY' && capHit(c, capSeason) > 0).length]));
  const playersIn = (pkg: Asset[]) => pkg.filter(a => a.kind === 'PLAYER').length;
  const chosenPlayers = playersIn(chosen);
  const out: TradeFinderDto = { offers: [], inspected: 0, truncated: false,
    note: 'Bounded search of single assets and two-asset packages. Every result passes the same saved-state legality and CPU acceptance checks as a manual proposal. No result means no supported offer was found; it does not prove no deal exists.' };
  const packagesFor = (partner: string): Asset[][] => {
    const owner = input.mode === 'SHOP' ? partner : user;
    const ranked = assets.filter(a => a.owner === owner && !market.tags.some(t => t.teamId === owner && t.kind === a.kind && t.assetId === a.assetId && t.status === 'UNTOUCHABLE'))
      .sort((a, b) => Number(b.onBlock) - Number(a.onBlock) || Math.abs(a.salary - salary) - Math.abs(b.salary - salary) || key(a).localeCompare(key(b)));
    const pool = base ? ranked.filter(a => a.draftYear === undefined || (a.draftYear >= base.nextDraftYear && a.draftYear < base.nextDraftYear + 7)) : ranked.slice(0, 10);
    const packages: Asset[][] = pool.map(a => [a]);
    const pairPool = base ? [...pool.filter(a => a.kind === 'PLAYER'), ...pool.filter(a => a.kind !== 'PLAYER').slice(0, 4)] : pool.slice(0, 5);
    for (let i = 0; i < pairPool.length; i++) for (let j = i + 1; j < pairPool.length; j++) packages.push([pairPool[i]!, pairPool[j]!]);
    const overflow = (pkg: Asset[]) => {
      if (!base) return 0;
      const diff = playersIn(pkg) - chosenPlayers;
      const other = owner === user ? partner : user;
      return Math.max(0, (rosterSizes.get(owner) ?? 0) - diff - rosterMax) + Math.max(0, (rosterSizes.get(other) ?? 0) + diff - rosterMax);
    };
    const rankedPackages = packages.map(pkg => ({ pkg, overflow: overflow(pkg), salaryGap: Math.abs(pkg.reduce((n, x) => n + x.salary, 0) - salary) }));
    rankedPackages.sort((a, b) => a.overflow - b.overflow || a.salaryGap - b.salaryGap || a.pkg.length - b.pkg.length);
    return rankedPackages.map(entry => entry.pkg);
  };
  function* candidates(): Generator<[string, Asset[]]> {
    if (!interactive || input.mode === 'TARGET') {
      for (const partner of partners) for (const pkg of packagesFor(partner)) yield [partner, pkg];
      return;
    }
    // Give every possible partner its best salary match before trying any partner's next package.
    const queues = partners.map(partner => ({ partner, packages: packagesFor(partner) }));
    const depth = Math.max(0, ...queues.map(queue => queue.packages.length));
    for (let i = 0; i < depth; i++) for (const { partner, packages } of queues) {
      const pkg = packages[i];
      if (pkg) yield [partner, pkg];
    }
  }
  const legs = (list: Asset[], to: string): Trade['assets'] => list.map(a => a.kind === 'DRAFT_RIGHTS' ? { kind: 'DRAFT_RIGHTS', playerId: a.assetId, from: a.owner, to } : a.kind === 'PLAYER' ? { kind: 'PLAYER', playerId: a.assetId, from: a.owner, to } : { kind: 'PICK', pickId: a.assetId, from: a.owner, to });
  const selectedLegs = input.mode === 'TARGET' ? legs(chosen, user) : null;
  const matched = new Set<string>();
  const checked = new Set<string>();
  let allOverRosterLimit = true;
  let allOverRosterCapacity = true;
  const rejections = new Map<string, { code: string; detail: string; count: number }>();
  for (const [partner, pkg] of candidates()) {
    if (matched.has(partner)) continue;
    if (out.inspected >= 120 || out.offers.length >= 8) { out.truncated = true; break; }
    const proposal: Trade = { teams: [user, partner], assets: [...(selectedLegs ?? legs(chosen, partner)), ...legs(pkg, input.mode === 'SHOP' ? user : partner)] };
    out.inspected++;
    const preview = inspect(save, proposal, { version: false, ...(base ? { base } : {}) }).preview;
    if (interactive) {
      checked.add(partner);
      allOverRosterLimit &&= preview.validation.violations.some(v => v.code === 'ROSTER_OVER_MAX' && v.teamId === user);
      allOverRosterCapacity &&= preview.validation.violations.some(v => v.code === 'ROSTER_OVER_MAX');
    }
    if (!preview.committable) {
      if (interactive) {
        // Count each cause once per proposal, even when it affects both teams.
        const causes = new Map([...preview.validation.violations, ...preview.blockers].map(reason => [reason.code, reason]));
        for (const reason of causes.values()) {
          const previous = rejections.get(reason.code);
          rejections.set(reason.code, { code: reason.code, detail: previous?.detail ?? reason.detail, count: (previous?.count ?? 0) + 1 });
        }
      }
      continue;
    }
    // Only successful offers need the expensive saved-state digest used by normal commits.
    out.offers.push({ proposal, preview: inspect(save, proposal, base ? { base } : {}).preview, partnerId: partner });
    matched.add(partner);
  }
  if (interactive) {
    out.teamsChecked = checked.size;
    out.rejections = [...rejections.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
    if (out.inspected > 0 && allOverRosterLimit) out.rosterBlocked = true;
    if (out.inspected > 0 && allOverRosterCapacity) out.rosterCapacityBlocked = true;
  }
  if (base && out.offers.length) {
    const returnedAssets = new Map<string, FinderAsset>();
    for (const { proposal } of out.offers) for (const leg of proposal.assets) {
      if (leg.kind === 'CASH') continue;
      const asset = { kind: leg.kind, assetId: leg.kind === 'PICK' ? leg.pickId : leg.playerId };
      returnedAssets.set(key(asset), asset);
    }
    const ids = [...returnedAssets.values()].filter(asset => asset.kind !== 'PICK').map(asset => asset.assetId);
    const names = new Map((ids.length ? save.db.select({ id: person.id, first: person.firstName, last: person.lastName }).from(person).where(inArray(person.id, ids)).all() : [])
      .map(row => [row.id, `${row.first} ${row.last}`.trim()]));
    const positions = new Map(base.people.map(row => [row.personId, row.positions.join('/')]));
    const picks = new Map(base.pickRows.map(row => [row.id, row]));
    const salaries = new Map(assets.filter(asset => asset.kind === 'PLAYER').map(asset => [asset.assetId, asset.salary]));
    const details: NonNullable<TradeFinderDto['assetDetails']> = {};
    for (const [id, { kind, assetId }] of returnedAssets) {
      if (kind === 'PICK') {
        const pick = picks.get(assetId);
        if (pick) details[id] = { label: `${pick.draftYear} ${pick.round === 1 ? 'first-round' : 'second-round'} pick · ${pick.originalOwnerId}` };
      } else {
        const name = names.get(assetId);
        if (!name) continue;
        details[id] = kind === 'PLAYER' ? { label: name, player: { position: positions.get(assetId) || 'Player', salary: salaries.get(assetId) ?? 0 } }
          : { label: `${name} · Draft rights` };
      }
    }
    out.assetDetails = details;
  }
  return out;
}
