import type { FrontOfficeDraftDto, FrontOfficeTasksDto, InboxMessageDto, LeagueDto, MedicalLink, RotationReviewTask, TeamSummaryDto } from '@nba/server/api';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { STANDARD_MAX } from '../lib/cap';
import { money } from '../lib/format';
import { SearchButton } from './command-palette';
import { PlayerHoverCard } from './player-hover-card';
import { ContinueButton } from './continue-button';
import { AppFrame } from './game/app-frame';
import { TeamLogo } from './media';
import { FrontOfficeDrawer, TaskHub } from './war-room/task-hub';
import { TopNav } from './war-room/top-nav';
import { WindowControls } from './game/window-controls';
import type { FrontOfficeData } from '../lib/front-office-feed';

export type TeamRecord = { wins: number; losses: number; seed: number } | null;

const formatDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/**
 * App frame: full-width top bar (franchise quick-bar, screen links, date, Continue), the Front
 * Office Task Hub on the left, and a scrolling workspace. Per-team screens keep their own tabs.
 */
export function ManagementShell({ league, teams, record, inbox, tasks = [], medicalLinks = {}, draft = null, deadlines = [], extensions, draftRumors, children }: {
  league: LeagueDto | null; teams: TeamSummaryDto[]; record: TeamRecord; inbox: InboxMessageDto[]; tasks?: readonly RotationReviewTask[] | undefined; medicalLinks?: Readonly<Record<string, MedicalLink>> | undefined; draft?: FrontOfficeDraftDto | null | undefined; deadlines?: readonly FrontOfficeTasksDto['deadlines'][number][] | undefined; children: ReactNode;
} & Pick<FrontOfficeData, 'extensions' | 'draftRumors'>) {
  const team = teams.find((t) => t.id === league?.userTeamId);
  const frontOffice = { team, inbox, currentDate: league?.currentDate ?? null, tasks, medicalLinks, draft, deadlines, extensions, draftRumors };
  return <AppFrame phase={league?.phase} inGame={league !== null}
    top={<TopBar league={league} team={team} teams={teams} record={record} unread={inbox.filter((m) => !m.read).length} />}
    side={<TaskHub {...frontOffice} />}
    drawer={<FrontOfficeDrawer {...frontOffice} />}>
    {children}
  </AppFrame>;
}

function TopBar({ league, team, teams, record, unread }: { league: LeagueDto | null; team: TeamSummaryDto | undefined; teams: TeamSummaryDto[]; record: TeamRecord; unread: number }) {
  const f = league?.financials;
  // One status chip: the most pressing cap fact. The full picture is in the tooltip and on the cap sheet.
  const capLines = team && f ? [
    f.cap - team.payroll >= 0 ? `Cap room ${money(f.cap - team.payroll)}` : `Over cap ${money(team.payroll - f.cap)}`,
    f.tax - team.payroll >= 0 ? `Below tax ${money(f.tax - team.payroll)}` : `Over tax ${money(team.payroll - f.tax)}`,
    `Roster ${team.rosterCount}/${STANDARD_MAX}`,
  ] : [];
  const chip: { label: string; tone: 'good' | 'warn' | 'plain' } | null = !team || !f ? null
    : team.rosterCount > STANDARD_MAX ? { label: `Roster ${team.rosterCount}/${STANDARD_MAX}`, tone: 'warn' }
    : team.payroll > f.tax ? { label: `Tax +${money(team.payroll - f.tax)}`, tone: 'warn' }
    : f.cap - team.payroll >= 0 ? { label: `Room ${money(f.cap - team.payroll)}`, tone: 'good' }
    : { label: `Tax room ${money(f.tax - team.payroll)}`, tone: 'plain' };
  const seasonOver = !!league && ['POST_FINALS_PRE_DRAFT', 'DRAFT', 'PRE_FREE_AGENCY'].includes(league.phase);
  return <header className="relative z-30 col-span-full flex flex-wrap items-center gap-x-3 gap-y-2 glass-strong border-x-0 border-t-0 px-4 py-2 xl:flex-nowrap 2xl:gap-x-5">
    {team && <Link href={`/teams/${team.id}`} className="header-team-identity flex shrink-0 items-center gap-2.5 text-fg" title={capLines.join(' · ')}>
      <TeamLogo id={team.id} size={28} className="shrink-0" />
      <span className="whitespace-nowrap font-display text-xl font-extrabold uppercase leading-none tracking-[0.02em] text-fg">{team.name}</span>
      {record && <span className="flex shrink-0 items-center gap-1.5 font-mono text-sm font-semibold tabular-nums text-soft">
        <span>{record.wins}-{record.losses}</span>
        {record.wins + record.losses > 0 && record.seed > 0 && <span className="rounded bg-white/[.06] px-1.5 text-[11px] leading-5 text-ochre" title="Conference seed">
          <span aria-hidden="true">#{record.seed}</span><span className="sr-only">Conference seed {record.seed}</span>
        </span>}
      </span>}
      {chip && <span className={`hidden whitespace-nowrap rounded-full bg-white/[.06] px-2 font-mono text-[11px] leading-[1.25rem] tabular-nums min-[1900px]:inline ${chip.tone === 'warn' ? 'text-ochre' : chip.tone === 'good' ? 'text-sage' : 'text-soft'}`}>{chip.label}</span>}
    </Link>}
    <span aria-hidden="true" className="hidden h-6 w-px bg-white/10 2xl:block" />
    <TopNav phase={league?.phase} unread={unread} teamId={team?.id ?? null} offseasonActive={seasonOver || !!league && ['MORATORIUM', 'FREE_AGENCY_OPEN', 'OFFSEASON_LATE'].includes(league.phase)} />
    <div className="ml-auto flex shrink-0 items-center gap-3">
      {league && <><SearchButton /><PlayerHoverCard /></>}
      {league && <time dateTime={league.currentDate} className="text-sm tabular-nums text-soft">{formatDate(league.currentDate)}</time>}
      {league && <ContinueButton userTeamId={league.userTeamId} seasonOver={seasonOver} nextEvent={league.nextEvent} />}
      <WindowControls />
    </div>
  </header>;
}
