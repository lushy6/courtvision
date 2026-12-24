import type { SaveHandle } from '@nba/schema';
import type { Statement } from 'better-sqlite3';

type DeclinedMemo = { probe: Statement; read: Statement; key?: string; seasons: Map<number, Set<string>> };
const declinedMemos = new WeakMap<SaveHandle['sqlite'], DeclinedMemo>();

/** A declined option ends that deal from its option season onward; later stored terms remain history. */
export function declinedContractsBy(save: SaveHandle, season: number): Set<string> {
  let memo = declinedMemos.get(save.sqlite);
  if (!memo) {
    memo = {
      probe: save.sqlite.prepare("SELECT total_changes() || ':' || data_version FROM pragma_data_version()").pluck(),
      read: save.sqlite.prepare('SELECT contract_id FROM contract_year WHERE option_exercised = 0 AND season <= ?').pluck(),
      seasons: new Map(),
    };
    declinedMemos.set(save.sqlite, memo);
  }
  const key = memo.probe.get() as string;
  // total_changes is not rolled back: do not publish or reuse transaction-local snapshots.
  if (save.sqlite.inTransaction || key !== memo.key) { memo.seasons.clear(); memo.key = key; }
  let ids = memo.seasons.get(season);
  if (!ids) {
    ids = new Set(memo.read.all(season) as string[]);
    if (!save.sqlite.inTransaction) memo.seasons.set(season, ids);
  }
  return new Set(ids);
}
