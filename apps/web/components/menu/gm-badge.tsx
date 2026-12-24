'use client';

import type { AvatarPreset, ExecutiveIdentity, ExecutiveProfileDto, GmStyle } from '@nba/server/api';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { saveIdentityAction } from '../../app/menu/executive/actions';
import { GM_STYLE_LABEL, initials, levelProgress } from '../../lib/executive';
import { TEAM_COLORS, teamColor } from '../../lib/teams';
import { useDialogFocus } from '../game/use-dialog-focus';

const PRESET_PATH: Record<AvatarPreset, string> = {
  clipboard: 'M9 4h6v3H9zM7 6H5v15h14V6h-2M8 12h8M8 16h5',
  whistle: 'M3 10h11a5 5 0 1 1-4.9 6H3zM14 10V6h4',
  briefcase: 'M4 8h16v11H4zM9 8V5h6v3M4 13h16',
  trophy: 'M8 4h8v6a4 4 0 0 1-8 0zM8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4M12 14v4M8 20h8',
  film: 'M4 5h16v14H4zM8 5v14M16 5v14M4 9h4M4 15h4M16 9h4M16 15h4',
  chart: 'M4 20V4M4 20h16M8 16l4-5 3 3 5-7',
  handshake: 'M3 12l4-4 5 3 5-3 4 4M7 8l5 9 5-9M9 15l-2 2M15 15l2 2',
  crown: 'M4 18h16M5 18L3 7l5 4 4-6 4 6 5-4-2 11',
};
const PRESETS = Object.keys(PRESET_PATH) as AvatarPreset[];

export function GmAvatar({ identity, size = 40 }: { identity: ExecutiveIdentity; size?: number }) {
  const bg = identity.colorTeamId ? teamColor(identity.colorTeamId) : '#2a2a31';
  return <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-full border border-white/15 font-display font-semibold text-white"
    style={{ width: size, height: size, background: bg, fontSize: size * 0.4 }}>
    {identity.avatar.kind === 'PRESET'
      ? <svg viewBox="0 0 24 24" width={size * 0.55} height={size * 0.55} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d={PRESET_PATH[identity.avatar.preset]} /></svg>
      : initials(identity.name)}
  </span>;
}

/**
 * Top-right GM badge on the title screen. Opens a slide-over with the cross-save identity, level and
 * Academy progress. Everything here is cosmetic: none of it is read by any franchise.
 */
export function GmBadge({ initial, saveLoaded }: { initial: ExecutiveProfileDto; saveLoaded: boolean }) {
  const [profile, setProfile] = useState(initial);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ExecutiveIdentity>(initial.identity);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(open, panel);
  useEffect(() => { if (open) { setDraft(profile.identity); setError(''); } }, [open, profile.identity]);
  const unavailable = profile.profileId === 'unavailable';
  const { level } = profile;

  const save = async () => {
    setPending(true); setError('');
    const r = await saveIdentityAction(draft);
    setPending(false);
    if ('error' in r) setError(r.error); else { setProfile(r.profile); setOpen(false); }
  };

  const field = 'mt-1 w-full rounded-lg border border-white/10 bg-white/[.04] px-3 py-2 text-sm text-fg outline-none focus-visible:border-white/30';
  const teams = Object.keys(TEAM_COLORS).sort();

  return <>
    <button type="button" onClick={() => setOpen(true)} disabled={unavailable} aria-label={`GM profile: ${profile.identity.name}, level ${level.level}`}
      className="press glass flex min-w-0 items-center gap-3 rounded-full py-1.5 pl-1.5 pr-4 text-left hover:bg-white/[.06] disabled:opacity-40">
      <GmAvatar identity={profile.identity} size={36} />
      <span className="min-w-0">
        <span className="block max-w-[180px] truncate text-sm font-semibold text-fg">{profile.identity.name}</span>
        <span className="flex items-center gap-2 text-[11px] text-muted">Lv {level.level}
          <span className="block h-1 w-16 overflow-hidden rounded-full bg-white/10"><span className="block h-full rounded-full bg-ochre" style={{ width: `${levelProgress(level) * 100}%` }} /></span></span>
      </span>
    </button>

    {open && <div className="fixed inset-0 z-50 bg-black/60" onClick={() => setOpen(false)}>
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby="gm-panel-title" tabIndex={-1} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}
        className="slide-over glass-strong absolute right-0 top-0 flex h-full w-full max-w-md flex-col overflow-y-auto border-l border-white/10 p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-4">
            <GmAvatar identity={draft} size={64} />
            <div className="min-w-0"><p className="eyebrow">GM Profile</p><h2 id="gm-panel-title" className="truncate font-display text-3xl uppercase">{draft.name || 'General Manager'}</h2>
              <p className="text-sm text-muted">{level.title} · {GM_STYLE_LABEL[draft.style]}</p></div>
          </div>
          <button type="button" onClick={() => setOpen(false)} className="press rounded-full btn-glass px-3 py-1 text-sm">Close</button>
        </div>

        <section aria-label="Level" className="mt-6 rounded-xl border border-white/10 bg-white/[.03] p-4">
          <div className="flex items-baseline justify-between"><span className="font-display text-2xl">Level {level.level}</span><span className="text-xs tabular-nums text-muted">{level.xp.toLocaleString()} / {level.nextLevelXp.toLocaleString()} XP</span></div>
          <progress className="achievement-progress mt-2 h-1.5 w-full" value={level.xp - level.levelXp} max={Math.max(1, level.nextLevelXp - level.levelXp)} aria-label="Progress to next level" />
          <p className="mt-3 text-xs text-muted">GM Academy {profile.academy.completed.length} / {profile.academy.total} lessons · {profile.lineages} credited franchise{profile.lineages === 1 ? '' : 's'}</p>
          <p className="mt-1 text-xs text-muted">Level and XP are cosmetic and shared across saves. Reputation lives in each save.</p>
        </section>

        <section aria-label="Identity" className="mt-6 space-y-4">
          <label className="block text-xs uppercase tracking-wider text-muted">Name
            <input className={field} value={draft.name} maxLength={32} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          <fieldset><legend className="text-xs uppercase tracking-wider text-muted">Avatar</legend>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" aria-pressed={draft.avatar.kind === 'INITIALS'} onClick={() => setDraft({ ...draft, avatar: { kind: 'INITIALS' } })}
                className={`press rounded-full p-0.5 ${draft.avatar.kind === 'INITIALS' ? 'ring-2 ring-ochre' : ''}`}><GmAvatar identity={{ ...draft, avatar: { kind: 'INITIALS' } }} size={40} /><span className="sr-only">Initials</span></button>
              {PRESETS.map((p) => <button key={p} type="button" aria-pressed={draft.avatar.kind === 'PRESET' && draft.avatar.preset === p} onClick={() => setDraft({ ...draft, avatar: { kind: 'PRESET', preset: p } })}
                className={`press rounded-full p-0.5 ${draft.avatar.kind === 'PRESET' && draft.avatar.preset === p ? 'ring-2 ring-ochre' : ''}`}><GmAvatar identity={{ ...draft, avatar: { kind: 'PRESET', preset: p } }} size={40} /><span className="sr-only">{p}</span></button>)}
            </div></fieldset>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs uppercase tracking-wider text-muted">Colors
              <select className={field} value={draft.colorTeamId ?? ''} onChange={(e) => setDraft({ ...draft, colorTeamId: e.target.value || null })}>
                <option value="">Neutral</option>{teams.map((t) => <option key={t} value={t}>{t}</option>)}</select></label>
            <label className="block text-xs uppercase tracking-wider text-muted">Favorite team
              <select className={field} value={draft.favoriteTeamId ?? ''} onChange={(e) => setDraft({ ...draft, favoriteTeamId: e.target.value || null })}>
                <option value="">None</option>{teams.map((t) => <option key={t} value={t}>{t}</option>)}</select></label>
          </div>
          <label className="block text-xs uppercase tracking-wider text-muted">GM style
            <select className={field} value={draft.style} onChange={(e) => setDraft({ ...draft, style: e.target.value as GmStyle })}>
              {(Object.keys(GM_STYLE_LABEL) as GmStyle[]).map((s) => <option key={s} value={s}>{GM_STYLE_LABEL[s]}</option>)}</select></label>
          {error && <p role="alert" className="text-sm text-brick">{error}</p>}
          <button type="button" disabled={pending || !draft.name.trim()} onClick={() => void save()} className="press w-full rounded-full bg-fg px-4 py-2 font-medium text-bg disabled:opacity-40">{pending ? 'Saving…' : 'Save identity'}</button>
        </section>

        <nav aria-label="Profile links" className="mt-6 flex flex-col gap-2 border-t border-white/10 pt-5 text-sm">
          <Link href="/menu/executive" className="press rounded-lg btn-glass px-4 py-2">Trophy room & achievements</Link>
          <Link href="/menu/academy" className="press rounded-lg btn-glass px-4 py-2">GM Academy</Link>
          {saveLoaded
            ? <Link href="/gm-profile" className="press rounded-lg btn-glass px-4 py-2">Open in game</Link>
            : <span aria-disabled="true" className="rounded-lg border border-white/5 px-4 py-2 text-muted">Open in game · Load a save to view in-game</span>}
        </nav>
      </div>
    </div>}
  </>;
}
