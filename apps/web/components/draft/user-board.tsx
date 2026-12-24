'use client';

import type { UserBoardDto } from '@nba/server/api';
import { useState, useTransition } from 'react';
import { scoutingBoardAction } from '../../lib/actions';

/** Each move saves immediately against the board version rendered here. */
export function EditableUserBoard({ board }: { board: UserBoardDto }) {
  const [pending, start] = useTransition();
  const [message, setMessage] = useState('');
  const move = (from: number, to: number) => start(async () => {
    if (!board.teamId) return;
    const prospectIds = board.entries.map((e) => e.prospectId);
    const [id] = prospectIds.splice(from, 1); prospectIds.splice(to, 0, id!);
    const result = await scoutingBoardAction({ teamId: board.teamId, year: board.year, expectedState: board.expectedState, prospectIds });
    setMessage('error' in result ? result.error : 'Your board ranking was saved.');
  });
  return <section className="panel" aria-label="Editable draft board">
    <details><summary className="panel-heading">Editable draft board · {board.source === 'USER' ? 'Your saved ranking' : 'Start from team estimates'}</summary>
      <div className="lottery-copy"><p>Move prospects to set your preference order. Each move saves immediately. Estimates stay tied to your scouting evidence; rankings do not make draft selections.</p>
        {board.reason && <p className="warning">{board.reason}</p>}<p role="status">{message}</p></div>
      <div className="table-scroll"><table><caption className="sr-only">Your editable prospect preferences</caption>
        <thead><tr><th scope="col">Rank</th><th scope="col">Prospect</th><th scope="col">Preference</th></tr></thead>
        <tbody>{board.entries.map((e, i) => <tr key={e.prospectId}><td>{i + 1}</td><th scope="row">{e.name} <span className="muted">{e.position}</span></th>
          <td><button type="button" disabled={pending || !board.canEdit || i === 0} aria-label={`Move ${e.name} up`} onClick={() => move(i, i - 1)}>Move up</button>{' '}
            <button type="button" disabled={pending || !board.canEdit || i === board.entries.length - 1} aria-label={`Move ${e.name} down`} onClick={() => move(i, i + 1)}>Move down</button></td></tr>)}</tbody>
      </table></div>
    </details>
  </section>;
}
