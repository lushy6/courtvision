/** Compact attribute group: name, current/potential bar, value, potential gap. Descriptions live in a focusable tooltip. */
export type AttributeRow = { key: string; name: string; now: number; pot: number; info?: string | undefined; generated: boolean };

const tier = (v: number) => (v >= 17 ? 'elite' : v >= 13 ? 'good' : v >= 8 ? 'mid' : 'low');

export function AttributeGroup({ title, rows, playerName }: { title: string; rows: AttributeRow[]; playerName: string }) {
  const avg = rows.length ? Math.round(rows.reduce((t, r) => t + r.now, 0) / rows.length) : null;
  return <section className="attr-group panel" aria-label={`${title} attributes for ${playerName}`}>
    <header className="attr-group-head"><h3>{title}</h3>{avg !== null && <span className={`attr-avg t-${tier(avg)}`}>avg <b>{avg}</b></span>}</header>
    {rows.length ? <ul className="attr-rows">{rows.map((r) => <li key={r.key} className={`attr-row t-${tier(r.now)}`}>
      <span className="attr-name" tabIndex={r.info ? 0 : undefined} aria-describedby={r.info ? `attr-tip-${r.key}` : undefined}>
        {r.name}{r.generated && <span className="gen-mark" title="Generated estimate"> ◆</span>}
        {r.info && <span role="tooltip" id={`attr-tip-${r.key}`} className="attr-tip">{r.info}</span>}
      </span>
      <span className="attr-bar" aria-hidden="true"><span className="attr-bar-pot" style={{ width: `${(Math.max(r.pot, r.now) / 20) * 100}%` }} /><span className="attr-bar-now" style={{ width: `${(r.now / 20) * 100}%` }} /></span>
      <span className="attr-val">{r.now}<span className="sr-only"> of 20</span></span>
      <span className="attr-gap">{r.pot > r.now ? <>+{r.pot - r.now}<span className="sr-only"> potential, up to {r.pot}</span></> : ''}</span>
    </li>)}</ul> : <p className="panel-note">No ratings available.</p>}
  </section>;
}
