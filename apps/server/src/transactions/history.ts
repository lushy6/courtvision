import { person, trade, tradeAsset, transactionLedger, type SaveHandle } from '@nba/schema';
import { desc, asc, inArray } from 'drizzle-orm';

/** Persisted facts only. Never expose the private replay receipt in matchingPlan. */
export function transactionHistory(save: SaveHandle) {
  return save.sqlite.transaction(() => {
    const ledger = save.db.select().from(transactionLedger)
      .orderBy(desc(transactionLedger.date), desc(transactionLedger.timestamp), asc(transactionLedger.transactionId), asc(transactionLedger.seq)).all();
    const trades = save.db.select({ id: trade.id, date: trade.date, season: trade.season, status: trade.status,
      teamIds: trade.teamIds, createdTpeIds: trade.createdTpeIds, hardCapsTriggered: trade.hardCapsTriggered,
      consents: trade.consents }).from(trade).orderBy(desc(trade.date), asc(trade.id)).all();
    const assets = save.db.select().from(tradeAsset).all().filter(a => a.tradeId !== null)
      .sort((a, b) => a.id.localeCompare(b.id));
    // Display names for every player the ledger or trade assets mention (ids stay the source of truth).
    const ids = [...new Set([...ledger.flatMap(r => r.playerIds), ...assets.filter(a => a.assetType === 'PLAYER' && a.refId).map(a => a.refId!)])];
    const playerNames: Record<string, string> = {};
    for (let i = 0; i < ids.length; i += 500) {
      for (const p of save.db.select({ id: person.id, first: person.firstName, last: person.lastName }).from(person).where(inArray(person.id, ids.slice(i, i + 500))).all()) {
        playerNames[p.id] = `${p.first} ${p.last}`.trim();
      }
    }
    return { ledger, trades, assets, playerNames };
  })();
}
