import Link from 'next/link';
import type { ExtensionDeskDto } from '@nba/server/api';
import { ExtensionExplanation } from './extension-explanation';

/** Strip internal evidence codes (e.g. EXTENSION_IMPORT_…) so only the plain-language reason shows. */
export const plainReason=(text:string)=>text.replace(/\(?\b[A-Z0-9]+(?:_[A-Z0-9]+){2,}\b\)?[,;]?/g,'').replace(/\s{2,}/g,' ').replace(/\s+([.,;])/g,'$1').trim();

/** Player-facing wording for extension preview/eligibility blockers; repeated per-season items are merged. */
export function friendlyExtensionReasons(details: readonly string[]): string[] {
  const out: string[] = [], missing: number[] = [];
  // The server's fixed-terms summary already names every missing year (and any open percentage path).
  const summary = details.map(plainReason).find(d => /^Fixed-dollar terms need saved salary-cap figures/.test(d));
  for (const raw of details) {
    const d = plainReason(raw);
    if (d === summary) { out.unshift(d); continue; }
    const miss = /financial authority for (\d{4}) is MISSING/i.exec(d);
    if (miss) { missing.push(Number(miss[1])); continue; }
    if (/fourth option year/i.test(d)) out.push('Rookie-scale extensions open once his fourth-year team option is exercised and that season begins.');
    else if (/opening and .*closing instants|official .*ET/i.test(d)) out.push('It is outside the extension signing window. Check the dates above.');
    else if (/Owner policy forbids team payroll from exceeding (\$[\d.]+[MK]?)/i.test(d)) out.push(`Your owner won't approve a payroll above ${/(\$[\d.]+[MK]?)/.exec(d)![1]}.`);
    else if (d) out.push(d.endsWith('.') ? d : `${d}.`);
  }
  if (missing.length && !summary) {
    const years = [...new Set(missing)].sort().map(y => `${y}–${String(y + 1).slice(2)}`);
    out.push(`The league hasn't set salary-cap figures for ${years.join(', ')} yet, so a deal covering those seasons can't be checked.`);
  }
  return [...new Set(out)];
}

export function extensionBlockerSummary(reason: string): string {
  const missing = /^Fixed-dollar terms need saved salary-cap figures.*; (.+?) (?:is|are) not saved yet\./.exec(reason);
  return missing ? `Salary cap figures are unavailable for ${missing[1]}.` : reason;
}

/** Compact cap-sheet action: a "Negotiate" pill, or a muted "Not eligible" pill with the reason on hover. */
export function ExtensionEntry({desk,playerId,owned}:{desk:ExtensionDeskDto|null;playerId:string;owned:boolean}) {
  const row=owned?desk?.contracts.find(c=>c.playerId===playerId):undefined;
  const reason=!owned?'Only players on your managed team can negotiate extensions.':!desk?'Extension eligibility is unavailable.':!row?'No supported current contract was found.':row.blockers.map(b=>plainReason(b.detail)||'Required extension eligibility evidence is unavailable. Review details.').join(' ');
  const pill='inline-flex items-center whitespace-nowrap rounded-full px-3 py-1 text-xs font-medium';
  if(row&&!reason)return <Link aria-label={`Negotiate Extension for ${row.name}`} className={`press ${pill} bg-fg text-bg hover:bg-soft`} href={`/extensions/${encodeURIComponent(row.contractId)}`}>Negotiate</Link>;
  return <span className="extension-entry">
    <button type="button" disabled className={`${pill} min-h-0 cursor-help border border-white/10 bg-transparent text-muted`}>Not eligible<span className="sr-only">: {extensionReasons(row, reason).join(' ')}</span></button>
    <ExtensionExplanation name={row?.name ?? 'Player contract'} reasons={extensionReasons(row, reason)} />
    {row&&<Link className="text-xs text-muted hover:text-fg" href={`/extensions/${encodeURIComponent(row.contractId)}`} title="Review eligibility and saved offers">Details<span className="sr-only"> · Review eligibility and saved offers</span></Link>}
  </span>;
}

export function extensionReasons(row: ExtensionDeskDto['contracts'][number] | undefined, fallback: string): string[] {
  if (row?.type === 'TWO_WAY') return ['Two-way contracts cannot be extended here. Sign the player to a standard contract first.'];
  const reasons = row?.blockers.map(b => {
    if (b.code === 'EXTENSION_COMPENSATION_UNSUPPORTED') return 'This contract has terms that the extension system cannot handle yet.';
    if (b.code === 'EXTENSION_ROSTER') return 'The player must be on your team with a standard roster contract.';
    if (b.kind === 'UNAVAILABLE' || /EVIDENCE|UNSOURCED|RECONCILIATION/.test(b.code)) return 'The contract information needed to confirm eligibility is incomplete.';
    return plainReason(b.detail) || 'This contract does not currently qualify for an extension.';
  }) ?? [];
  return [...new Set(reasons.length ? reasons : [fallback])];
}
