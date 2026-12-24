'use client';

import { useId, useState } from 'react';
import type { PlayByPlayDto } from '@nba/server/api';
import { Panel, TableScroll } from './ui';
import { TeamLogo } from './media';

export type PlayByPlayState =
  | { status: 'loading' }
  | { status: 'unavailable'; message?: string | undefined }
  | { status: 'mismatch'; message?: string | undefined }
  | { status: 'empty' }
  | { status: 'success'; data: PlayByPlayDto };

export const periodName = (period: number) => (period <= 4 ? `Q${period}` : `OT${period - 4}`);

export const formatClock = (clockDs: number): string => {
  const mins = Math.floor(clockDs / 600);
  const secs = Math.floor((clockDs % 600) / 10);
  return `${mins}:${String(secs).padStart(2, '0')}`;
};

export const readablePlay = (description: string) => description.replace(/\b[A-Z][A-Z_]*_[A-Z_]+\b/g, token => token.toLowerCase().replaceAll('_', ' '));

const PAGE_SIZE = 50;

export function PlayByPlayView({ state }: { state: PlayByPlayState }) {
  const [selectedPeriod, setSelectedPeriod] = useState<'all' | number>('all');
  const [page, setPage] = useState<number>(1);
  const filterId = useId();

  if (state.status === 'loading') {
    return (
      <Panel title="Play-by-play">
        <div className="panel-note" role="status" aria-live="polite">
          Loading play-by-play events...
        </div>
      </Panel>
    );
  }

  if (state.status === 'unavailable') {
    return (
      <Panel title="Play-by-play">
        <p className="panel-note" role="status">
          {state.message || 'Play-by-play is unavailable for this game.'}
        </p>
      </Panel>
    );
  }

  if (state.status === 'mismatch') {
    return (
      <Panel title="Play-by-play">
        <p className="panel-note danger" role="alert">
          {state.message || 'Replay verification mismatch: events could not be verified against the official box score.'}
        </p>
      </Panel>
    );
  }

  if (state.status === 'empty' || state.data.events.length === 0) {
    return (
      <Panel title="Play-by-play">
        <p className="panel-note" role="status">
          No play-by-play events recorded for this game.
        </p>
      </Panel>
    );
  }

  const { data } = state;
  const periods = Array.from(new Set(data.events.map((e) => e.period))).sort((a, b) => a - b);
  const filteredEvents = selectedPeriod === 'all'
    ? data.events
    : data.events.filter((e) => e.period === selectedPeriod);

  const totalPages = Math.max(1, Math.ceil(filteredEvents.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const startIndex = (currentPage - 1) * PAGE_SIZE;
  const pagedEvents = filteredEvents.slice(startIndex, startIndex + PAGE_SIZE);

  return (
    <Panel
      title="Play-by-play"
      note={`${filteredEvents.length} event${filteredEvents.length === 1 ? '' : 's'}${selectedPeriod !== 'all' ? ` in ${periodName(selectedPeriod)}` : ''}`}
    >
      <div className="pbp-filters" role="group" aria-label="Filter events by period" id={filterId}>
        <button
          type="button"
          aria-pressed={selectedPeriod === 'all'}
          className={selectedPeriod === 'all' ? 'active' : ''}
          onClick={() => {
            setSelectedPeriod('all');
            setPage(1);
          }}
        >
          All periods ({data.events.length})
        </button>
        {periods.map((p) => {
          const count = data.events.filter((e) => e.period === p).length;
          return (
            <button
              key={p}
              type="button"
              aria-pressed={selectedPeriod === p}
              className={selectedPeriod === p ? 'active' : ''}
              onClick={() => {
                setSelectedPeriod(p);
                setPage(1);
              }}
            >
              {periodName(p)} ({count})
            </button>
          );
        })}
      </div>

      <div className="pbp-score-key"><span><TeamLogo id={data.awayTeamId} size={22} />{data.awayTeamId} <small>Away</small></span><span><TeamLogo id={data.homeTeamId} size={22} />{data.homeTeamId} <small>Home</small></span><p>Score shown away–home</p></div>
      <TableScroll>
        <table className="box-table pbp-table">
          <caption className="sr-only">Play-by-play events in chronological game order</caption>
          <thead>
            <tr>
              <th scope="col">Period</th>
              <th scope="col" className="numeric">Clock</th>
              <th scope="col">Team</th>
              <th scope="col" className="numeric">Score</th>
              <th scope="col">Play description</th>
            </tr>
          </thead>
          <tbody>
            {pagedEvents.map((ev, offset) => (
              <tr key={ev.index} className={startIndex + offset > 0 && (ev.homeScore !== filteredEvents[startIndex + offset - 1]?.homeScore || ev.awayScore !== filteredEvents[startIndex + offset - 1]?.awayScore) ? 'pbp-scoring-play' : undefined}>
                <td className="nowrap">{periodName(ev.period)}</td>
                <td className="numeric font-mono">{formatClock(ev.clockDs)}</td>
                <td className="nowrap font-semibold"><span className="pbp-team">{ev.teamId && <TeamLogo id={ev.teamId} size={20} />}{ev.teamId}</span></td>
                <td className="numeric font-mono nowrap">{ev.awayScore}–{ev.homeScore}</td>
                <td className="pbp-desc">{readablePlay(ev.description)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>

      {totalPages > 1 && (
        <div className="pbp-pagination" role="navigation" aria-label="Play-by-play pagination">
          <span>
            Showing {startIndex + 1}–{Math.min(startIndex + PAGE_SIZE, filteredEvents.length)} of {filteredEvents.length} events
          </span>
          <div className="pbp-pagination-controls">
            <button
              type="button"
              disabled={currentPage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              aria-label="Previous page of events"
            >
              Previous
            </button>
            <span aria-current="page">Page {currentPage} of {totalPages}</span>
            <button
              type="button"
              disabled={currentPage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              aria-label="Next page of events"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </Panel>
  );
}
