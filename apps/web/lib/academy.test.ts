import { describe, expect, it } from 'vitest';
import { ACADEMY_LESSONS } from '../../server/src/executive/meta';
import { GLOSSARY, LESSONS, isTypingTarget } from './academy';

describe('GM Academy content', () => {
  it('has one lesson per server lesson id, in order, with known glossary terms', () => {
    expect(LESSONS.map((l) => l.id)).toEqual([...ACADEMY_LESSONS]);
    for (const l of LESSONS) for (const t of l.terms) expect(GLOSSARY[t], `${l.id}:${t}`).toBeDefined();
  });
  it('? help ignores typing targets', () => {
    const el = (tag: string, extra: Record<string, unknown> = {}) => ({ tagName: tag, isContentEditable: false, closest: () => null, ...extra }) as unknown as Element;
    expect(isTypingTarget(null)).toBe(false);
    expect(isTypingTarget(el('BUTTON'))).toBe(false);
    expect(isTypingTarget(el('INPUT', { type: 'text' }))).toBe(true);
    expect(isTypingTarget(el('INPUT', { type: 'search' }))).toBe(true);
    expect(isTypingTarget(el('INPUT', { type: 'checkbox' }))).toBe(false);
    expect(isTypingTarget(el('TEXTAREA'))).toBe(true);
    expect(isTypingTarget(el('DIV', { isContentEditable: true }))).toBe(true);
    expect(isTypingTarget(el('DIV', { closest: () => ({}) }))).toBe(true);
  });
});
