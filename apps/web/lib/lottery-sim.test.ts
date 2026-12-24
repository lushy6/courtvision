import { describe, expect, it } from 'vitest';
import { COMBINATIONS, drawLottery, lotteryOdds, projectField, type LotteryTeam } from './lottery-sim';

const team = (id: string, wins: number, conference = 'EAST'): LotteryTeam => ({ teamId: id, name: id, wins, losses: 82 - wins, conference });
const conf = (prefix: string, conference: string) => ({ rows: Array.from({ length: 15 }, (_, i) => team(`${prefix}${i}`, 60 - i * 3, conference)) });

describe('lottery simulator', () => {
  it('projects seeds 9-15 from both conferences, worst record first', () => {
    const field = projectField([conf('E', 'EAST'), conf('W', 'WEST')]);
    expect(field).toHaveLength(14);
    expect(field.map((t) => t.teamId)).not.toContain('E7');
    expect(field[0]!.wins).toBeLessThanOrEqual(field[13]!.wins);
  });
  it('moves at most four teams up and keeps the rest in seed order', () => {
    const field = Array.from({ length: 14 }, (_, i) => team(`T${i}`, 10 + i));
    let seed = 7; const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const order = drawLottery(field, rand);
    expect(new Set(order.map((t) => t.teamId)).size).toBe(14);
    const rest = order.slice(4).map((t) => Number(t.teamId.slice(1)));
    expect(rest).toEqual([...rest].sort((a, b) => a - b));
  });
  it('matches published No. 1 odds within Monte Carlo error', () => {
    const field = Array.from({ length: 14 }, (_, i) => team(`T${i}`, 10 + i));
    const odds = lotteryOdds(field, 20000);
    expect(odds.get('T0')!.first).toBeCloseTo(COMBINATIONS[0] / 1000, 1);
    expect(odds.get('T13')!.first).toBeLessThan(0.02);
  });
});
