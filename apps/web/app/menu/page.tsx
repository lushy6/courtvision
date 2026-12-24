import type { Metadata } from 'next';
import { MenuBackdrop } from '../../components/menu/menu-backdrop';
import { TitleMenu } from '../../components/menu/title-menu';
import type { ExecutiveProfileDto } from '@nba/server/api';
import { GmBadge } from '../../components/menu/gm-badge';
import { OnboardingPrompt } from '../../components/menu/onboarding-prompt';
import { WindowControls } from '../../components/game/window-controls';
import { tryApi } from '../../lib/api';
import { UNAVAILABLE_PROFILE } from '../../lib/executive';
import { getSaves, getSession } from '../../lib/host';

export const metadata: Metadata = { title: 'Main menu' };

export default async function TitleScreen() {
  const [session, saves, executive] = await Promise.all([getSession(), getSaves(), tryApi<ExecutiveProfileDto>('/executive')]);
  // "Continue" resumes the loaded franchise, else the last played, else the most recent save.
  const target = saves?.find((s) => !s.error && s.name === (session?.loaded ?? session?.last)) ?? saves?.find((s) => !s.error) ?? null;
  return <MenuBackdrop teamId={target?.userTeamId ?? null}>
    <div className="fixed inset-x-3 top-6 z-40 flex items-center justify-end gap-2 sm:inset-x-6 sm:gap-3">
      <GmBadge initial={executive ?? UNAVAILABLE_PROFILE} saveLoaded={!!session?.loaded} />
      <WindowControls />
    </div>
    <OnboardingPrompt show={!!executive && !executive.hasSeenOnboardingPrompt} quickStart={!!session?.quickStart} />
    <TitleMenu quickStart={!!session?.quickStart} sandbox={!!session?.sandbox} continueSave={target} loaded={session?.loaded ?? null} saveCount={saves?.length ?? 0} offline={session === null}
      otherSaves={(saves ?? []).filter((s) => !s.error && s.name !== target?.name).sort((a, b) => (b.lastPlayedAt ?? '').localeCompare(a.lastPlayedAt ?? '')).slice(0, 2)} />
  </MenuBackdrop>;
}
