import type { PlayerDto } from '@nba/server/api';
import { ovrTier } from '../lib/labels';
import { CATEGORY_INFO, ratingWord } from '../lib/ratings';

type Category = NonNullable<PlayerDto['categories']>[number];

/** Eight 0–99 category tiles with a bar (current) and a tick (potential), plus a strengths summary. */
export function SkillProfile({ categories, name }: { categories: Category[]; name: string }) {
  const sorted = [...categories].sort((a, b) => b.current - a.current);
  const strengths = sorted.filter((c) => c.current >= 80).slice(0, 3);
  const weaknesses = sorted.filter((c) => c.current < 56).slice(-2).reverse();
  const nameOf = (c: Category) => CATEGORY_INFO[c.key]?.name ?? c.key;
  return <section className="panel skill-profile" aria-label={`${name} skill profile`}>
    <div className="panel-heading"><h2>Skill profile</h2><p>0–99 · league average ≈ 68 · tick marks potential</p></div>
    {(strengths.length > 0 || weaknesses.length > 0) && <p className="skill-summary">
      {strengths.length > 0 && <><span className="positive">Strengths:</span> {strengths.map(nameOf).join(', ')}</>}
      {strengths.length > 0 && weaknesses.length > 0 && <span className="separator">/</span>}
      {weaknesses.length > 0 && <><span className="warning">Weaknesses:</span> {weaknesses.map(nameOf).join(', ')}</>}
    </p>}
    <ul className="skill-grid">{categories.map((c) => {
      const info = CATEGORY_INFO[c.key];
      const grows = c.potential > c.current;
      return <li key={c.key} className={ovrTier(c.current)}>
        <div className="skill-top">
          <span className="skill-value">{c.current}</span>
          <span className="skill-name"><strong>{info?.name ?? c.key}</strong><small>{ratingWord(c.current)}{grows ? ` · pot. ${c.potential}` : ''}</small></span>
        </div>
        <div className="skill-bar" role="img" aria-label={`${c.current} of 99${grows ? `, potential ${c.potential}` : ''}`}>
          <span style={{ width: `${c.current}%` }} />
          {grows && <i style={{ left: `${c.potential}%` }} />}
        </div>
        <p>{info?.blurb}</p>
      </li>;
    })}</ul>
  </section>;
}
