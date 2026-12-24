'use client';

import type { ExecutiveProfileDto } from '@nba/server/api';
import Link from 'next/link';
import { useState } from 'react';
import { completeLessonAction } from '../../app/menu/executive/actions';
import { GLOSSARY, LESSONS, type Lesson } from '../../lib/academy';
import { playAchievementChime } from '../../lib/achievement-sound';
import { Term } from './help-sheet';

const back = 'press mb-6 inline-flex items-center gap-1.5 rounded-full btn-glass px-3 py-1.5 text-sm text-soft hover:text-fg';

export function AcademyIndex({ profile }: { profile: ExecutiveProfileDto }) {
  const done = new Set(profile.academy.completed);
  return <main id="main" className="mx-auto max-w-5xl px-5 py-10">
    <Link href="/menu" className={back}>Back</Link>
    <p className="eyebrow">CourtVision · Learn the front office</p>
    <h1 className="mt-2 font-display text-5xl uppercase">GM Academy</h1>
    <p className="mt-2 text-sm text-muted">{done.size} of {profile.academy.total} lessons complete · Each lesson gives a little XP; finish all ten for <em>Academy Graduate</em>. Press <kbd className="rounded border border-white/15 px-1 text-xs">?</kbd> anywhere for the glossary.</p>
    <ol className="mt-6 grid gap-3 sm:grid-cols-2">
      {LESSONS.map((l, i) => <li key={l.id}><Link href={`/menu/academy/${l.id}`} className="press glass flex h-full items-start gap-4 rounded-xl p-4 hover:bg-white/[.05]">
        <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full border font-display text-lg ${done.has(l.id) ? 'border-ochre/60 text-ochre' : 'border-white/15 text-muted'}`}>{done.has(l.id) ? '✓' : i + 1}</span>
        <span className="min-w-0"><span className="block font-semibold text-fg">{l.title}</span><span className="mt-0.5 block text-sm text-muted">{l.summary}</span></span>
      </Link></li>)}
    </ol>
  </main>;
}

export function AcademyLesson({ lesson, profile, saveLoaded }: { lesson: Lesson; profile: ExecutiveProfileDto; saveLoaded: boolean }) {
  const [completed, setCompleted] = useState(profile.academy.completed.includes(lesson.id));
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState('');
  const i = LESSONS.findIndex((l) => l.id === lesson.id), next = LESSONS[i + 1];

  const complete = async () => {
    setPending(true); setNote('');
    const r = await completeLessonAction(lesson.id);
    setPending(false);
    if ('error' in r) { setNote(r.error); return; }
    setCompleted(true);
    if (r.unlocked?.includes('academy_graduate')) { setNote('Achievement unlocked: Academy Graduate'); playAchievementChime('Bronze'); }
    else if (r.completed) setNote('Lesson complete · +50 XP');
  };

  return <main id="main" className="mx-auto max-w-3xl px-5 py-10">
    <Link href="/menu/academy" className={back}>All lessons</Link>
    <p className="eyebrow">GM Academy · Lesson {i + 1} of {LESSONS.length}</p>
    <h1 className="mt-2 font-display text-5xl uppercase">{lesson.title}</h1>
    <p className="mt-3 text-lg text-soft">{lesson.summary}</p>
    <ul className="mt-6 space-y-3">{lesson.points.map((p) => <li key={p} className="glass rounded-xl p-4 text-sm text-fg">{p}</li>)}</ul>
    {lesson.terms.length > 0 && <section aria-label="Key terms" className="mt-8"><h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">Key terms</h2>
      <dl className="mt-3 space-y-3">{lesson.terms.map((t) => GLOSSARY[t] && <div key={t}><dt className="text-sm font-semibold text-fg"><Term id={t} /></dt><dd className="m-0 mt-0.5 text-sm text-muted">{GLOSSARY[t]!.definition}</dd></div>)}</dl></section>}
    <div className="mt-8 flex flex-wrap items-center gap-3">
      <button type="button" disabled={pending || completed} onClick={() => void complete()} className="press rounded-full bg-fg px-5 py-2 font-medium text-bg disabled:opacity-50">{completed ? 'Completed' : pending ? 'Saving…' : 'Mark lesson complete'}</button>
      {lesson.href && (saveLoaded
        ? <Link href={lesson.href} className="press rounded-full btn-glass px-4 py-2 text-sm">{lesson.hrefLabel}</Link>
        : <span aria-disabled="true" className="rounded-full border border-white/5 px-4 py-2 text-sm text-muted">Load a save to view in-game</span>)}
      {next && <Link href={`/menu/academy/${next.id}`} className="ml-auto text-sm text-soft">Next: {next.title} →</Link>}
    </div>
    {note && <p role="status" className="mt-4 text-sm text-ochre">{note}</p>}
  </main>;
}
