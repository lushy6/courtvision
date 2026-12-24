import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CapPlanDto } from '@nba/server/api';
import { CapPlan } from './cap-plan';

vi.mock('../../lib/cap-plan-actions', () => ({ calculateCapPlanAction: vi.fn() }));
const initial: CapPlanDto = { date: '2027-06-20', season: 2027, teamId: 'BOS', source: 'PROJECTED', marketOpen: false,
  financials: { cap: 170e6, tax: 200e6, apron1: 210e6, apron2: 220e6 },
  books: { salary: 80e6, committedSalary: 70e6, deadMoney: 1e6, holdsTotal: 8e6, holds: [{ playerId: 'p', name: 'Held Player', amount: 8e6 }], incompleteRosterCharge: 1e6, capRoom: 90e6, overCap: 0, hardCap: 'NONE', hardCapLine: null, standardContracts: 10, twoWayContracts: 1, exceptions: [{ mechanism: 'NT_MLE', maximum: 15e6, remaining: 15e6, maxYears: 4 }] },
  renounce: [{ playerId: 'p', kind: 'FREE_AGENT', name: 'Held Player', capHold: 8e6 }], options: [{ contractYearId: 'option', name: 'Option Player', salary: 5e6, deadline: '2027-06-29' }], secondRound: [{ playerId: 'rookie', name: 'Unsigned Rookie', reason: null }], freeAgents: [] };
describe('cap worksheet', () => {
  it('explains the read-only scenario and exposes all supported planning choices', () => {
    const html = renderToStaticMarkup(createElement(CapPlan, { initial }));
    for (const label of ['Preview only', 'Held Player', 'Option Player', 'Unsigned Rookie', 'MLE', 'Calculate scenario', 'Incomplete-roster charge']) expect(html).toContain(label);
    expect(html).toContain('July 1'); expect(html).not.toContain('Commit scenario');
    expect(html).toContain('Your franchise is unchanged');
  });
});
