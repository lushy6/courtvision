import type { MockDraftDto } from '@nba/server/api';

export function ScoutingMockDraft({ mock }: { mock: MockDraftDto }) {
  return <section className="panel" aria-label="Mock draft forecast"><details>
    <summary className="panel-heading">Mock draft forecast · {mock.year}</summary>
    <div className="lottery-copy"><p>{mock.notice}</p><p className="muted">As of {mock.date}. Forecasts change when picks, preferences or scouting evidence change.</p>
      {mock.reason && <p className="warning">{mock.reason}</p>}</div>
    <div className="table-scroll"><table><caption className="sr-only">Conditional mock draft from separate team information sets</caption>
      <thead><tr><th scope="col">Pick</th><th scope="col">Team</th><th scope="col">Prospect</th><th scope="col">Basis</th></tr></thead>
      <tbody>{mock.picks.map((p) => <tr key={p.pickId}>
        <th scope="row">Round {p.round} · {p.number ?? 'position unconfirmed'}</th>
        <td>{p.teamId ?? `Unresolved (provisional record: ${p.provisionalTeamId ?? 'unknown'})`}</td>
        <td>{p.prospectName ?? 'No allocation'}{p.status === 'MADE' && <span className="muted"> · already selected</span>}</td>
        <td>{p.information?.replaceAll('_', ' ').toLowerCase() ?? p.reason}{p.conditional && <p className="warning">Conditional: unresolved slots are not allocated</p>}</td>
      </tr>)}</tbody>
    </table></div>
  </details></section>;
}
