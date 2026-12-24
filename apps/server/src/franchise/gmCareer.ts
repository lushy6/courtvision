/** Versioned creation-time evidence. Legacy saves are deliberately never backfilled. */
export function initialGmCareer(teamId: string | undefined, startDate: string) {
  return { version: 1 as const, stints: teamId ? [{ teamId, startDate }] : [] };
}

/** V1 supports the current single-team save lifecycle; unknown future formats fail closed. */
export function readGmTenure(value: unknown, currentTeamId: string | null): { teamId: string; startDate: string } | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { version?: unknown; stints?: unknown };
  if (v.version !== 1 || !Array.isArray(v.stints) || v.stints.length !== 1) return null;
  const s = v.stints[0] as Record<string, unknown> | null;
  if (!s || s.teamId !== currentTeamId || typeof s.teamId !== 'string' || typeof s.startDate !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(s.startDate) || !Number.isFinite(Date.parse(s.startDate))
    || new Date(s.startDate).toISOString().slice(0, 10) !== s.startDate) return null;
  return { teamId: s.teamId, startDate: s.startDate };
}
