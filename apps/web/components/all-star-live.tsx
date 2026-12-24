'use client';

import { useState } from 'react';
import { LiveGame } from './live-game';

/** Watch or coach the All-Star Game live; a game in progress (saved) resumes where it was left. */
export function AllStarLive({ season, coach, inProgress }: { season: number; coach: 'EAST' | 'WEST'; inProgress: boolean }) {
  const [open, setOpen] = useState(inProgress);
  if (!open) return <div className="flex flex-wrap items-center gap-3">
    <button type="button" className="primary-button" onClick={() => setOpen(true)}>Watch or coach live</button>
    <span className="text-sm text-muted">You coach the {coach === 'EAST' ? 'East' : 'West'}. With no changes it plays out exactly like the simulation.</span>
  </div>;
  return <div className="scheduled-live-container" aria-label="All-Star live game">
    {inProgress && <p role="status" className="text-sm text-muted">Resuming the saved All-Star Game.</p>}
    <LiveGame gameId={`all-star:${season}`} userTeamId={coach} apiBase="/api/all-star/live" />
  </div>;
}
