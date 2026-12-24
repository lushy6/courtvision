import type { ExecutiveProfileDto } from '@nba/server/api';
import { notFound } from 'next/navigation';
import { AcademyLesson } from '../../../../components/help/academy';
import { lesson } from '../../../../lib/academy';
import { tryApi } from '../../../../lib/api';
import { UNAVAILABLE_PROFILE } from '../../../../lib/executive';
import { getSession } from '../../../../lib/host';
export const metadata = { title: 'GM Academy' };
export default async function LessonPage({ params }: { params: Promise<{ id: string }> }) {
  const l = lesson((await params).id); if (!l) notFound();
  const [profile, session] = await Promise.all([tryApi<ExecutiveProfileDto>('/executive'), getSession()]);
  return <AcademyLesson key={l.id} lesson={l} profile={profile ?? UNAVAILABLE_PROFILE} saveLoaded={!!session?.loaded} />;
}
