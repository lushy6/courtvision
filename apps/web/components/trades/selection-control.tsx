'use client';
import type { ReactNode } from 'react';

/** Native keyboard/label behavior with the trade board's styled selection mark. */
export function SelectionControl({checked,onChange,label,disabled=false,type='checkbox',name,className=''}:{checked:boolean;onChange:(checked:boolean)=>void;label:ReactNode;disabled?:boolean;type?:'checkbox'|'radio';name?:string;className?:string}){
  return <label className={`relative flex min-h-11 min-w-0 cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 py-2 text-sm has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-45 ${className}`}>
    <input className="peer sr-only" type={type} name={name} checked={checked} disabled={disabled} onChange={e=>onChange(e.target.checked)}/>
    <span aria-hidden="true" className={`grid h-4 w-4 shrink-0 place-items-center border border-line-strong text-[10px] text-transparent transition-colors peer-checked:border-fg peer-checked:bg-fg peer-checked:text-bg peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-soft ${type==='radio'?'rounded-full':'rounded'}`}>✓</span>
    <span className="min-w-0 flex-1 break-words text-left leading-snug">{label}</span>
  </label>;
}
