import type { InboxMessageDto } from '@nba/server/api';
import { TeamLogo } from './media';

type MailArt = { src: string; alt: string; link?: { href: string; label: string }; wide?: boolean };
export function inboxArt(message: InboxMessageDto): MailArt | null {
  const allStar = /^all-star-(?:selections|replacements)-(\d{4})$/.exec(message.id);
  if (allStar) {
    const link = { href: `/all-star?season=${allStar[1]}`, label: 'All-Star Weekend' };
    return allStar[1] === '2026'
      ? { src: '/league/all-star-2027-phoenix.svg', alt: 'League All-Star 2027 Phoenix', link, wide: true }
      : { src: '/awards/league-logo.svg', alt: 'League All-Star', link };
  }
  if (/^\d{4}-cup-(?:qf-(?:EAST|WEST)|champion)$/.test(message.id)) {
    return { src: '/awards/cup-logo.svg', alt: 'League Cup', link: { href: '/cup', label: 'League Cup' }, wide: true };
  }
  if (/^(?:champion-\d{4}|series-\d{4}-FINALS)$/.test(message.id)) {
    return { src: '/league/nba-finals.svg', alt: 'League Finals', link: { href: '/playoffs', label: 'playoff bracket' }, wide: true };
  }
  if (/^(?:postseason-\d{4}|series-\d{4}-)/.test(message.id)) {
    return { src: '/league/playoffs-transparent.svg', alt: 'League Playoffs', link: { href: '/playoffs', label: 'playoff bracket' }, wide: true };
  }
  return message.category === 'LEAGUE' && !message.deadlineReminder
    ? { src: '/awards/league-logo.svg', alt: 'League' }
    : null;
}

const ROSTER_LINE = /^(East|West) (starters|reserves): (.*)$/;
const FORMAT_LINE = /^CourtVision format \(COURTVISION_ALL_STAR_SELECTION_V\d+\)\.$/;

export function allStarRoster(message: InboxMessageDto) {
  if (!/^all-star-selections-\d{4}$/.test(message.id)) return null;
  const lines = message.body.split('\n').map((line) => line.trim()).filter((line) => line && !FORMAT_LINE.test(line));
  if (lines.length !== 4) return null;
  const groups = new Map<string, { name: string; teamId: string | null }[]>();
  for (const line of lines) {
    const group = ROSTER_LINE.exec(line);
    if (!group) return null;
    const players = [];
    for (const entry of group[3]!.replace(/\.$/, '').split(/(?<=\)),\s*/).filter(Boolean)) {
      const player = /^(.+) \(([A-Z]{2,3}|null)\)$/.exec(entry);
      if (!player) return null;
      players.push({ name: player[1]!, teamId: player[2] === 'null' ? null : player[2]! });
    }
    const key = `${group[1]} ${group[2]}`;
    if (groups.has(key)) return null;
    groups.set(key, players);
  }
  return groups;
}

export function InboxAllStarRoster({ groups }: { groups: NonNullable<ReturnType<typeof allStarRoster>> }) {
  return <div className="grid gap-3 min-[1200px]:grid-cols-2">
    {(['East', 'West'] as const).map((side) => <section key={side} className="min-w-0 overflow-hidden rounded-lg border border-line bg-white/[.025]">
      <h3 className="border-b border-line px-3 py-2 text-sm font-semibold">{side}</h3>
      <div className="grid gap-3 p-3">
        {(['starters', 'reserves'] as const).map((role) => {
          const players = groups.get(`${side} ${role}`)!;
          return <div key={role}>
            <h4 className="mb-1 text-xs font-medium capitalize text-muted">{role}</h4>
            {players.length === 0 ? <p className="text-sm text-muted">No selections announced.</p>
              : <ul className="grid gap-1">{players.map(({ name, teamId }, index) => <li key={`${name}-${index}`} className="flex items-center gap-2 py-0.5 text-sm">
                {teamId && <TeamLogo id={teamId} size={18} />}
                <span>{name}</span>
                {teamId && <span className="ml-auto text-xs text-muted">{teamId}</span>}
              </li>)}</ul>}
          </div>;
        })}
      </div>
    </section>)}
  </div>;
}

export function rookieContractReport(message: InboxMessageDto) {
  if (!/^rookie-cpu-\d{4}-\d+$/.test(message.id)) return null;
  const counts = /: (\d+) signed, (\d+) rights retained$/.exec(message.subject);
  if (!counts) return null;
  const signings = [];
  const notes = new Set<string>();
  let retentionReason: string | null = null;
  for (const line of message.body.split('\n').map(line => line.trim()).filter(Boolean)) {
    const retained = /^Retained unsigned: \d+\. (.+)$/.exec(line);
    if (retained) { retentionReason = retained[1]!; continue; }
    const row = /^([A-Z0-9]{2,4}): (.+) signed \((.+?) in year 1(, projected)?(?:; (.+))?\)$/.exec(line);
    if (!row) return null;
    signings.push({ teamId: row[1]!, name: row[2]!, salary: row[3]!, projected: Boolean(row[4]) });
    if (row[5]) notes.add(row[5]);
  }
  if (!signings.length && !retentionReason) return null;
  return { signings, notes: [...notes], retentionReason, totalSigned: Number(counts[1]) };
}

type RookieSigning = NonNullable<ReturnType<typeof rookieContractReport>>['signings'][number];

function RookieSigningTable({ signings, caption, mixed }: { signings: RookieSigning[]; caption: string; mixed: boolean }) {
  return <div className="overflow-x-auto rounded-lg border border-line">
    <table className="text-sm">
      <caption className="sr-only">{caption}</caption>
      <thead><tr><th scope="col">Team</th><th scope="col">Player</th><th scope="col" className="numeric">Year 1 salary</th></tr></thead>
      <tbody>{signings.map(({ teamId, name, salary, projected }) => <tr key={`${teamId}-${name}`}>
        <td><span className="inline-flex items-center gap-2"><TeamLogo id={teamId} size={18} />{teamId}</span></td>
        <th scope="row">{name}</th>
        <td className="numeric whitespace-nowrap">{salary}{mixed && projected && <span className="ml-2 text-xs text-muted">Projected</span>}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function InboxRookieContracts({ report }: { report: NonNullable<ReturnType<typeof rookieContractReport>> }) {
  const { signings, totalSigned, notes, retentionReason } = report;
  const projected = signings.filter(signing => signing.projected).length;
  const mixed = projected > 0 && projected < signings.length;
  const remaining = signings.slice(5);
  return <div className="grid gap-3">
    {signings.length > 0 && <RookieSigningTable signings={signings.slice(0, 5)} caption="Rookie signings" mixed={mixed} />}
    {remaining.length > 0 && <details>
      <summary className="cursor-pointer text-sm font-medium">Show {remaining.length} more {remaining.length === 1 ? 'signing' : 'signings'}</summary>
      <div className="mt-2"><RookieSigningTable signings={remaining} caption="Additional rookie signings" mixed={mixed} /></div>
    </details>}
    {totalSigned > signings.length && <p className="text-xs text-muted">{signings.length} of {totalSigned} signings are listed in this email.</p>}
    {projected > 0 && !mixed && <p className="text-xs text-muted">First-year salaries are projected.</p>}
    {(notes.length > 0 || retentionReason) && <details className="text-xs text-muted">
      <summary className="cursor-pointer">Contract details</summary>
      <div className="mt-2 space-y-2">
        {notes.map(note => <p key={note}>{note}</p>)}
        {retentionReason && <p>Rights retention · {retentionReason}</p>}
      </div>
    </details>}
  </div>;
}
