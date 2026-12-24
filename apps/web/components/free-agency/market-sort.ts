import type { FreeAgentMarketDto } from '@nba/server/api';

export type MarketSortRow = Extract<FreeAgentMarketDto, { open: true }>['players'][number];
export type MarketSort = 'name' | 'position' | 'age' | 'ovr' | 'potential' | 'ask' | 'minimumSalary' | 'yos' | 'availability' | 'team' | 'schemeFit';
export type SortDirection = 'asc' | 'desc';
const positions = ['PG', 'SG', 'SF', 'PF', 'C'];
export const MARKET_SORTS: { key: MarketSort; label: string }[] = [
  { key: 'name', label: 'Player name' }, { key: 'position', label: 'Position' }, { key: 'age', label: 'Age' },
  { key: 'ovr', label: 'Overall' }, { key: 'potential', label: 'Potential' }, { key: 'ask', label: 'Asking salary' },
  { key: 'minimumSalary', label: 'Minimum salary' }, { key: 'yos', label: 'Years of service' },
  { key: 'availability', label: 'Signability' }, { key: 'team', label: 'Last team' },
  { key: 'schemeFit', label: 'Playstyle fit' },
];
export function compareMarketPlayers(key: MarketSort, direction: SortDirection) {
  const value = (p: MarketSortRow): string | number | null => {
    if (key === 'position') { const index = positions.indexOf(p.positions[0] ?? ''); return index < 0 ? null : index; }
    if (key === 'availability') return p.route ? 1 : 0;
    if (key === 'team') return p.priorTeamId;
    return p[key];
  };
  return (a: MarketSortRow, b: MarketSortRow) => {
    const x = value(a), y = value(b);
    if (x == null && y != null) return 1;
    if (y == null && x != null) return -1;
    const diff = x == null || y == null ? 0 : typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
    return diff * (direction === 'asc' ? 1 : -1) || a.name.localeCompare(b.name) || a.playerId.localeCompare(b.playerId);
  };
}
