import type { MedicalViewDto, MockDraftDto, ScoutingDto, UserBoardDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { ScoutingOffice } from '../../../components/draft/scouting';
import { EditableUserBoard } from '../../../components/draft/user-board';
import { ScoutingMockDraft } from '../../../components/draft/mock-draft';
import { api } from '../../../lib/api';
import { PageLinks } from '../../../components/page-links';

export const metadata: Metadata = { title: 'Scouting' };

export default async function ScoutingPage() {
  const [scouting, board, mock, medical] = await Promise.all([api<ScoutingDto>('/scouting'), api<UserBoardDto>('/scouting/board'), api<MockDraftDto>('/scouting/mock'),
    api<MedicalViewDto | null>('/scouting/medical')]);
  return <>
    <div className="page-heading"><div><p className="eyebrow">Scouting office · {scouting.year} League Draft</p>
      <h1>Scouting</h1><p className="subheading">Your board blends media estimates with your own scouts&apos; reports. Ranges narrow with evidence; scouts can still be biased.</p>
    </div><PageLinks links={[{ href: '/draft', label: 'Media board' }, { href: '/draft/room', label: 'Draft room' }]} /></div>
    <EditableUserBoard board={board} />
    <ScoutingMockDraft mock={mock} />
    <ScoutingOffice scouting={scouting} medical={medical} />
  </>;
}
