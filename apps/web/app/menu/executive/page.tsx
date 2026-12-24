import type { ExecutiveProfileDto } from '@nba/server/api';
import { tryApi } from '../../../lib/api';
import { UNAVAILABLE_PROFILE } from '../../../lib/executive';
import { ExecutiveProfile } from '../../../components/history/executive-profile';
export const metadata={title:'Executive Profile'};
export default async function ExecutivePage(){const profile=await tryApi<ExecutiveProfileDto>('/executive');return <ExecutiveProfile initial={profile??UNAVAILABLE_PROFILE}/>;}
