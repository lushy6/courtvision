'use client';

import { useId, useRef } from 'react';

/** A native modal stays above the cap table and restores focus to its trigger. */
export function ExtensionExplanation({ name, reasons }: { name: string; reasons: string[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  return <>
    <button type="button" className="extension-why" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>Why?</button>
    <dialog ref={dialog} aria-labelledby={title} className="extension-popup" onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
      <h2 id={title}>Extension unavailable</h2>
      <p className="mt-2 text-sm font-semibold text-fg">{name}</p>
      <ul className="my-4 space-y-2 text-sm leading-relaxed text-soft">{reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
      <form method="dialog" className="flex justify-end"><button autoFocus>Got it</button></form>
    </dialog>
  </>;
}
