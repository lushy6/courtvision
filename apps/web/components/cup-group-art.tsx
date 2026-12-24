import type { CupDto } from '@nba/server/api';

const APPROVED_GROUPS = [
  { key: 'east-a', label: 'East A', conference: 'EAST', teams: ['ATL', 'CLE', 'IND', 'TOR', 'WAS'] },
  { key: 'east-b', label: 'East B', conference: 'EAST', teams: ['BOS', 'BKN', 'DET', 'ORL', 'PHI'] },
  { key: 'east-c', label: 'East C', conference: 'EAST', teams: ['CHA', 'CHI', 'MIA', 'MIL', 'NYK'] },
  { key: 'west-a', label: 'West A', conference: 'WEST', teams: ['MIN', 'OKC', 'PHX', 'SAC', 'UTA'] },
  { key: 'west-b', label: 'West B', conference: 'WEST', teams: ['DAL', 'LAC', 'LAL', 'MEM', 'NOP'] },
  { key: 'west-c', label: 'West C', conference: 'WEST', teams: ['DEN', 'GSW', 'HOU', 'POR', 'SAS'] },
] as const;

// Each source places its heading differently. Crop in source coordinates so
// scaling never clips letters or exposes team crests below the heading.
const HEADING_BOUNDS: Record<string, string> = {
  'east-a': '170 80 1220 145', 'east-b': '170 82 1220 145',
  'east-c': '170 35 1220 145', 'west-a': '170 80 1220 145',
  'west-b': '170 115 1220 140', 'west-c': '170 98 1220 130',
};

/** Imported schedules infer their group IDs; match the approved graphic by membership. */
export function approvedCupGroup(group: Pick<CupDto['groups'][number], 'conference' | 'rows'>) {
  const members = group.rows.map(r => r.teamId).sort().join(',');
  return APPROVED_GROUPS.find(art => art.conference === group.conference && [...art.teams].sort().join(',') === members);
}

export function CupGroupArt({ group }: { group: CupDto['groups'][number] }) {
  const art = approvedCupGroup(group);
  const letter = group.id.replace(/^(EAST|WEST|E|W)[-_ ]?/, '').toLowerCase();
  const key = art?.key ?? (/^[abc]$/.test(letter) ? `${group.conference === 'WEST' ? 'west' : 'east'}-${letter}` : null);
  const label = art?.label ?? `${group.conference === 'WEST' ? 'West' : 'East'} ${letter.toUpperCase()}`;
  if (!key) return <span className="cup-group-label">{label}</span>;
  return <svg className="cup-group-wordmark" viewBox={HEADING_BOUNDS[key]} role="img" aria-label={`${label} group`}><image href={`/cup-groups/${key}.svg`} width={1536} height={1024} /></svg>;
}
