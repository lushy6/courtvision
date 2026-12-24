import type { MediaFeedDto } from '@nba/server/api';
import { api } from '../../lib/api';
import { MediaFeed } from '../../components/history/media-feed';
export const metadata={title:'Insider Feed'};
export default async function MediaPage(){
  const feed=await api<MediaFeedDto>('/media');
  return <><div className="page-heading"><div><p className="eyebrow">League conversation</p><h1>Insider Feed</h1><p className="subheading">Recorded events through four front-office lenses.</p></div></div><MediaFeed initial={feed}/></>;
}
