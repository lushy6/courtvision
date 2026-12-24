import type { SaveHandle } from '@nba/schema';
import { teamSigningState } from './freeAgency.js';

type SigningTeamState = ReturnType<typeof teamSigningState>;

/**
 * Per-invocation memo of `teamSigningState(save, teamId, season)` for the CPU star-pursuit pass, which asks for the same
 * team's state once per star although nothing was written in between. An entry is reused only while this connection's
 * `total_changes()` (minus the offset below) equals the value it was computed at, so any write (offer, trade, renounce, ...)
 * invalidates every entry. `total_changes()` never decreases on `ROLLBACK TO`, so `rollbackTrial` rebases the version to the
 * pre-trial value and drops everything computed inside the trial: state computed before the trial is valid again after it.
 * The returned state is deep-frozen so that a caller mutating a shared entry fails loudly instead of corrupting later reads.
 */
export interface SigningStateMemo {
  state(teamId: string): SigningTeamState;
  /** Call before `SAVEPOINT`; returns the function to call right after a `ROLLBACK TO` (never after a kept trial). */
  beginTrial(): () => void;
  /**
   * O3: run a write that cannot change any team's signing state (e.g. recording pending offers in the `offseason`
   * namespace, which `teamSigningState` never reads) without invalidating the day's entries.
   */
  unaffected<T>(write: () => T): T;
}

function freezeDeep<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const k of Object.keys(v)) freezeDeep((v as Record<string, unknown>)[k]); }
  return v;
}

export function signingStateMemo(save: SaveHandle, season: number): SigningStateMemo {
  const entries = new Map<string, { version: number; st: SigningTeamState }>();
  let offset = 0;
  const changes = () => save.sqlite.prepare('select total_changes()').pluck().get() as number;
  const version = () => changes() - offset;
  return {
    state(teamId) {
      const v = version();
      const hit = entries.get(teamId);
      if (hit && hit.version === v) return hit.st;
      const st = freezeDeep(teamSigningState(save, teamId, season));
      // Computing the state must not itself write; if it ever does, do not cache across that write.
      if (version() === v) entries.set(teamId, { version: v, st });
      return st;
    },
    unaffected(write) {
      const before = changes();
      const out = write();
      offset += changes() - before;
      return out;
    },
    beginTrial() {
      const preChanges = changes();
      const preVersion = preChanges - offset;
      return () => {
        offset += changes() - preChanges;
        for (const [teamId, e] of entries) if (e.version !== preVersion) entries.delete(teamId);
      };
    },
  };
}
