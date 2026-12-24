import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { GamePlanDto } from '@nba/server/api';
import { SCHEME_GROUPS, schemeTactics } from '../lib/tactic-options';
import { CoachBoard } from './coach-board';
import { GamePlanEditor } from './game-plan-editor';
import { LiveSchemeFields } from './live-game';

vi.mock('../lib/actions', () => ({ saveGamePlanAction: vi.fn(), applyCoachSuggestionAction: vi.fn() }));
vi.mock('../lib/coaching-actions', () => ({ saveCoachingControlAction: vi.fn() }));

const KEYS = ['defenseScheme', 'helpPolicy', 'playbook', 'isoHunt', 'transitionPolicy', 'reboundPolicy', 'foulTroublePolicy'] as const;
const plan = (mode: string, tacticLocks: string[] = [], tactics: object = {}) => ({
  teamId: 'BOS', editable: true, auto: false, players: [], coachClutch: {}, teamStats: { pace: null },
  tactics: { tempo: 'NORMAL', shotProfile: 0, ...tactics },
  coachBoard: { config: { mode, tacticLocks, startingFive: [], minimumMinutes: {} }, explanations: [] },
}) as unknown as GamePlanDto;
const editor = (p: GamePlanDto) => renderToStaticMarkup(createElement(GamePlanEditor, { plan: p }));
const fieldset = (html: string, key: string) => html.split('<fieldset').find((f) => f.includes(`name="${key}"`))!;

describe('tactics wave 1', () => {
  it('defaults absent fields to neutral values and gives every option a hint', () => {
    expect(schemeTactics({})).toEqual({ defenseScheme: 'MAN', helpPolicy: 'STANDARD', playbook: 'BALANCED', isoHunt: false, transitionPolicy: 'STANDARD', reboundPolicy: 'NORMAL', foulTroublePolicy: 'STANDARD' });
    expect(SCHEME_GROUPS.map((g) => g.key).sort()).toEqual([...KEYS].sort());
    for (const g of SCHEME_GROUPS) {
      expect(g.options.map((o) => o.value)).toContain(schemeTactics({})[g.key]);
      for (const o of g.options) expect(o.hint, `${g.key} ${o.label}`).not.toBe('');
    }
  });
  it('shows saved choices in the game plan editor', () => {
    const html = editor(plan('NO_COACH_CONTROL', [], { defenseScheme: 'ZONE_2_3', isoHunt: true }));
    expect(fieldset(html, 'defenseScheme')).toMatch(/<input[^>]*checked=""[^>]*value="ZONE_2_3"|<input[^>]*value="ZONE_2_3"[^>]*checked=""/);
    expect(fieldset(html, 'isoHunt')).toMatch(/<input[^>]*checked=""[^>]*value="true"|<input[^>]*value="true"[^>]*checked=""/);
    for (const key of KEYS) expect(fieldset(html, key)).not.toContain('disabled=""');
  });
  it('is read-only under full coach control, and only locked keys are editable under shared control', () => {
    const full = editor(plan('FULL_COACH'));
    for (const key of KEYS) expect(fieldset(full, key)).toContain('disabled=""');
    const semi = editor(plan('SEMI_COLLABORATIVE', ['playbook']));
    expect(fieldset(semi, 'playbook')).not.toContain('disabled=""');
    expect(fieldset(semi, 'helpPolicy')).toContain('disabled=""');
  });
  it('offers every scheme lock toggle only under shared control', () => {
    const board = (mode: string) => renderToStaticMarkup(createElement(CoachBoard, { plan: plan(mode) }));
    for (const g of SCHEME_GROUPS) {
      expect(board('SEMI_COLLABORATIVE')).toContain(g.label);
      expect(board('FULL_COACH')).not.toContain(g.label);
    }
  });
  it('renders a labelled live control with the current hint for each setting', () => {
    const html = renderToStaticMarkup(createElement(LiveSchemeFields, { value: schemeTactics({ helpPolicy: 'NAIL_HELP' }), onChange: () => {} }));
    for (const key of KEYS) expect(html).toContain(`for="live-${key}"`);
    expect(html).toContain('Slows drives; gives up kick-out threes');
  });
});
