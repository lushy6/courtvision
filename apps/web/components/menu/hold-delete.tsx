'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { button } from './gameplay-controls';

/** Pointer and keyboard holds share a timer. Release, blur and cancellation always cancel it. */
export function HoldDelete({ disabled, onDelete }: { disabled: boolean; onDelete: () => void }) {
  const [holding, setHolding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => { if (timer.current) clearTimeout(timer.current); timer.current = null; setHolding(false); }, []);
  useEffect(() => {
    const onVisibility = () => { if (document.hidden) cancel(); };
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', onVisibility);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [cancel]);
  useEffect(() => { if (disabled) cancel(); }, [disabled, cancel]);
  const begin = () => {
    if (disabled || timer.current) return;
    setHolding(true);
    timer.current = setTimeout(() => { timer.current = null; setHolding(false); onDelete(); }, 2000);
  };
  return <button type="button" disabled={disabled} className={`${button} relative overflow-hidden text-brick select-none`} aria-label="Hold to delete franchise for two seconds"
    onPointerDown={(e) => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); begin(); }} onPointerUp={cancel} onPointerCancel={cancel} onLostPointerCapture={cancel} onBlur={cancel}
    onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!e.repeat) begin(); } }}
    onKeyUp={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); cancel(); } }} onContextMenu={(e) => e.preventDefault()}>
    <span aria-hidden="true" className="absolute inset-0 bg-brick/20" style={{ clipPath: `inset(0 ${holding ? '0' : '100%'} 0 0)`, transition: `clip-path ${holding ? '2000' : '200'}ms linear` }} />
    <span className="relative">{holding ? 'Keep holding…' : 'Hold to delete · 2s'}</span>
  </button>;
}
