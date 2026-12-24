import type { Metadata } from 'next';

import type { ReactNode } from 'react';
import type { FrontOfficeTasksDto, InboxMessageDto, LeagueDto, StandingsDto, TeamSummaryDto } from '@nba/server/api';
import { ManagementShell, type TeamRecord } from '../components/management-shell';
import { TableViewProvider } from '../lib/use-table-view';
import { api, tryApi } from '../lib/api';
import { getSession } from '../lib/host';
import { Backdrop } from '../components/backdrop';
import { OwnerOpener } from '../components/owner-opener';
import type { OwnerOfficeDto } from '@nba/server/api';
import './globals.css';

// Self-hosted at build time (no runtime font requests, works offline in the desktop app).
import { Big_Shoulders, Manrope } from 'next/font/google';
const manrope = Manrope({ subsets: ['latin', 'latin-ext'], weight: ['400', '500', '600', '700'], variable: '--font-body', display: 'swap' });
const bigShoulders = Big_Shoulders({ subsets: ['latin'], weight: 'variable', axes: ['opsz'], variable: '--font-headline', display: 'swap' });

export const metadata: Metadata = { title: { default: 'CourtVision', template: '%s | CourtVision' }, description: 'League franchise management: league, rosters, contracts and draft assets.' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Keep navigation and recovery screens available if the local save cannot be read.
  const [league, teams, inbox, standings, ownerOffice, session, frontOffice] = await Promise.all([
    api<LeagueDto>('/league').catch(() => null),
    api<TeamSummaryDto[]>('/teams').catch(() => []),
    api<InboxMessageDto[]>('/inbox').catch(() => []),
    tryApi<StandingsDto>('/standings'),
    tryApi<OwnerOfficeDto>('/owner-office'),
    getSession(),
    tryApi<FrontOfficeTasksDto>('/front-office/tasks'),
  ]);
  const row = standings?.conferences.flatMap((c) => c.rows).find((r) => r.teamId === league?.userTeamId);
  const record: TeamRecord = row ? { wins: row.wins, losses: row.losses, seed: row.seed } : null;
  return <html lang="en" className={`${manrope.variable} ${bigShoulders.variable}`} suppressHydrationWarning>
<head><script dangerouslySetInnerHTML={{ __html: "try{var p=JSON.parse(localStorage.getItem('nba:display')||'{}');document.documentElement.dataset.textSize=(p.textSize==='compact'||p.textSize==='large')?p.textSize:'default'}catch(e){document.documentElement.dataset.textSize='default'}" }} /></head>
<body>
    <Backdrop />
    <OwnerOpener office={ownerOffice} />
    <a className="skip-link" href="#main">Skip to content</a>
    {session?.sandbox && <p role="status" className="glass pointer-events-none fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full px-4 py-1.5 text-xs text-soft">Quick Start sandbox · nothing here is saved or counts toward your profile</p>}
    <TableViewProvider scope={session?.sandbox ? 'quick-start' : session?.loaded ?? league?.saveName ?? ''}>
      <ManagementShell league={league} teams={teams} record={record} inbox={inbox}
        tasks={frontOffice?.tasks} medicalLinks={frontOffice?.medicalLinks} draft={frontOffice?.draft} deadlines={frontOffice?.deadlines}
        extensions={frontOffice?.extensions} draftRumors={frontOffice?.draftRumors}>{children}</ManagementShell>
    </TableViewProvider>
  </body></html>;
}
