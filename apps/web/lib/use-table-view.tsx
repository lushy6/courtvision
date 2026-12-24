'use client';

import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type SetStateAction } from 'react';

const TableViewScope = createContext('');

export function TableViewProvider({ scope, children }: { scope: string; children: ReactNode }) {
  return <TableViewScope.Provider value={scope}>{children}</TableViewScope.Provider>;
}

const views = new Map<string, { state: unknown; top: number; left: number }>();

/** Restore the workspace and table offsets when a player profile remounts its source table. */
export function useTableView<T>(name: string, initial: T) {
  const scope = useContext(TableViewScope);
  const key = JSON.stringify([scope, name]);
  const [state, setState] = useState(initial);
  const stateRef = useRef(initial);
  const defaults = useRef(initial);
  const table = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const outer = table.current?.closest('main');
    const inner = table.current;
    const saved = views.get(key);
    stateRef.current = saved ? saved.state as T : defaults.current;
    setState(stateRef.current);
    const frame = requestAnimationFrame(() => {
      if (saved && outer && inner) {
        outer.scrollTop = saved.top;
        inner.scrollLeft = saved.left;
      }
    });
    const rememberScroll = () => {
      if (outer && inner) views.set(key, { state: stateRef.current, top: outer.scrollTop, left: inner.scrollLeft });
    };
    outer?.addEventListener('scroll', rememberScroll, { passive: true });
    inner?.addEventListener('scroll', rememberScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      outer?.removeEventListener('scroll', rememberScroll);
      inner?.removeEventListener('scroll', rememberScroll);
    };
  }, [key]);

  const update = (action: SetStateAction<T>) => {
    const next = typeof action === 'function' ? (action as (before: T) => T)(stateRef.current) : action;
    stateRef.current = next;
    views.set(key, { state: next, top: table.current?.closest('main')?.scrollTop ?? 0,
      left: table.current?.scrollLeft ?? 0 });
    setState(next);
  };
  return [state, update, table] as const;
}
