import type { DraftBoardDto, LeagueDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { DraftBoard } from '../../components/draft/board';
import { navigationVisible } from '../../lib/navigation-visibility';
import { api } from '../../lib/api';
import { PageLinks } from '../../components/page-links';

export const metadata: Metadata = { title: 'Draft board' };

export default async function DraftPage() {
  const [board, league] = await Promise.all([api<DraftBoardDto>('/draft'), api<LeagueDto>('/league')]);
  return <>
    <div className="page-heading"><div><p className="eyebrow">Scouting office · {board.year} League Draft</p>
      <img src="/league/draft.svg" alt="League Draft" className="draft-mark" /><h1>Draft board</h1><p className="subheading">Media rankings for the {board.year} class</p>
    </div><PageLinks links={[{ href: '/draft/room', label: 'Draft room' }, { href: '/draft/scouting', label: 'Scouting' }, { href: '/draft-lottery', label: 'Draft lottery' }].filter(link => navigationVisible(link.href, league.phase))} /></div>
    {board.status === 'READY' ? <>
      <DraftBoard prospects={board.prospects} year={board.year} />
      {navigationVisible('/draft/room', league.phase) && <p className="preview-note">Make selections in the draft room.</p>}
    </> : <section className="panel" aria-labelledby="draft-status">
      <div className="panel-heading"><h2 id="draft-status">{board.status === 'WAITING_FOR_CLASS' ? 'Waiting for the draft class' : 'Draft class needs attention'}</h2></div>
      <div className="lottery-copy"><p>{board.status === 'WAITING_FOR_CLASS'
        ? `Continue the franchise calendar to publish the ${board.year} generated class. Opening this board does not generate or reroll prospects.`
        : 'The persisted class is incomplete. The board is unavailable to prevent showing partial or misleading estimates. Class regeneration is blocked; restore a verified save or report the issue.'}</p></div>
    </section>}
  </>;
}
