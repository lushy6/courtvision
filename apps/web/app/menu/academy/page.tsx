import type { ExecutiveProfileDto } from '@nba/server/api';
import { AcademyIndex } from '../../../components/help/academy';
import { tryApi } from '../../../lib/api';
import { UNAVAILABLE_PROFILE } from '../../../lib/executive';
export const metadata = { title: 'GM Academy' };
export default async function AcademyPage() { return <AcademyIndex profile={(await tryApi<ExecutiveProfileDto>('/executive')) ?? UNAVAILABLE_PROFILE} />; }
