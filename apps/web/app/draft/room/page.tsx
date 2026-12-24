import type { DraftBlocker, DraftRightsDto, DraftRoomDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { DraftRights } from '../../../components/draft/rights';
import { DraftRoom } from '../../../components/draft/room';
import { api } from '../../../lib/api';

export const metadata: Metadata = { title: 'Draft room' };

export default async function DraftRoomPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const [room, rights, query] = await Promise.all([api<DraftRoomDto>('/draft/room'), api<DraftRightsDto & { blockers: DraftBlocker[] }>('/draft/rights'), searchParams]);
  const view = query.view === 'contracts' || query.view === 'order' ? query.view : 'prospects';
  return <DraftRoom key={view} room={room} initialView={view}
    rookieContracts={rights.rights.length ? <DraftRights rights={rights} /> : null} />;
}
