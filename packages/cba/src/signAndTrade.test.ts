import { describe, expect, it } from 'vitest';
import { makeContract } from './contracts.js';
import { signAndTradeOutgoing } from './signAndTrade.js';
import { LEAGUE_FINANCIALS_2026 as lf } from './financials.js';
const c = makeContract({ id:'st', playerId:'P', teamId:'A', type:'SIGN_AND_TRADE', mechanism:'FULL_BIRD', startSeason:2026, salaries:[20e6,21e6,22e6] });
const evidence = { signedAt:'2026-08-01T10:00:00Z', signingOpensAt:'2026-07-06T16:01:00Z', regularSeasonStart:'2026-10-20', finishedPriorSeasonOnRoster:true, priorSalary:8e6, nonBirdFirstYearLimit:9.6e6, signingTeamSalaryAfterSigning:180e6, fifthYearHigherMax:false };
const validate = (contract = c, input = evidence, at = '2026-08-03T10:00:00Z') => signAndTradeOutgoing(contract,input,2026,at,lf);
describe('sign-and-trade source conditions', () => {
  it('requires an explicit first permitted signing instant, including the noon moratorium boundary', () => {
    for (const signingOpensAt of [undefined, 'nonsense', '2025-07-06T16:01:00Z', '2026-10-20T16:01:00Z']) {
      expect(validate(c, {...evidence, signingOpensAt} as typeof evidence)).toHaveProperty('unavailable');
    }
    for (const signedAt of ['2026-07-06T16:00:00Z', '2026-07-06T16:00:59Z']) {
      expect(validate(c, {...evidence, signedAt}, signedAt)).toHaveProperty('unavailable');
    }
    expect(validate(c, {...evidence, signedAt:'2026-07-06T16:01:00Z'}, '2026-07-06T16:01:00Z')).toEqual({outgoing:10e6});
  });
  it('enforces exactly five percent changes without a whole-dollar tolerance', () => {
    for (const salaries of [[20_000_000,21_000_000,22_000_000], [20_000_000,20_999_999,21_999_998], [20_000_000,19_000_000,18_000_000]]) {
      expect(validate(makeContract({...c,startSeason:2026,salaries}))).toEqual({outgoing:10e6});
    }
    for (const salaries of [[20_000_000,21_000_001,22_000_001], [20_000_000,18_999_999,18_999_999], [20_000_001,21_000_002,21_000_002]]) {
      expect(validate(makeContract({...c,startSeason:2026,salaries}))).toHaveProperty('unavailable');
    }
  });
  it('retains exact half-dollar BYC and the NonBird equality boundary', () => {
    const odd = makeContract({...c,startSeason:2026,salaries:[20_000_001,20_000_001,20_000_001]});
    expect(validate(odd)).toEqual({outgoing:10_000_000.5});
    expect(validate(odd,{...evidence,priorSalary:12_000_000})).toEqual({outgoing:12_000_000});
    expect(validate(odd,{...evidence,nonBirdFirstYearLimit:20_000_001})).toEqual({outgoing:20_000_001});
    expect(validate(odd,{...evidence,nonBirdFirstYearLimit:20_000_000})).toEqual({outgoing:10_000_000.5});
  });
  it('permits a fourth-year option only after three nonoption seasons', () => {
    const four = makeContract({...c,startSeason:2026,salaries:[20e6,21e6,22e6,23e6]});
    four.years[3]!.option = 'PLAYER';
    expect(validate(four)).toEqual({outgoing:10e6});
    const three = {...c,years:c.years.map((y,i)=>({...y,option:i===2?'TEAM' as const:'NONE' as const}))};
    expect(validate(three)).toHaveProperty('unavailable');
  });
  it('requires signing-window authority and the opener to belong to the transaction cap year', () => {
    expect(validate(c,{...evidence,signingOpensAt:'2027-07-06T16:01:00Z',regularSeasonStart:'2027-10-20',signedAt:'2027-08-01T10:00:00Z'},'2027-08-01T10:00:00Z')).toHaveProperty('unavailable');
    expect(validate(c,{...evidence,regularSeasonStart:'2027-10-20'})).toHaveProperty('unavailable');
  });
  it('compares safe-integer salaries exactly without overflowing the five-percent product', () => {
    const high = makeContract({...c,startSeason:2026,salaries:[9_007_199_254_740_991,8_556_839_292_003_942,8_556_839_292_003_942]});
    expect(validate(high)).toHaveProperty('outgoing');
    const over = makeContract({...c,startSeason:2026,salaries:[9_007_199_254_740_991,8_556_839_292_003_941,8_556_839_292_003_941]});
    expect(validate(over)).toHaveProperty('unavailable');
    const unsafe = makeContract({...c,startSeason:2026,salaries:[Number.MAX_SAFE_INTEGER+1,20e6,20e6]});
    expect(validate(unsafe)).toHaveProperty('unavailable');
  });
  it('includes exactly 48 hours and uses greater of prior salary and half new salary only when BYC applies', () => {
    expect(validate()).toEqual({ outgoing:10e6 });
    expect(validate(c,{...evidence,priorSalary:12e6})).toEqual({outgoing:12e6});
    expect(validate(c,{...evidence,signingTeamSalaryAfterSigning:lf.cap})).toEqual({outgoing:20e6});
    expect(validate(c,{...evidence,nonBirdFirstYearLimit:20e6})).toEqual({outgoing:20e6});
    expect(validate(c,evidence,'2026-08-03T10:00:01Z')).toHaveProperty('unavailable');
  });
  it('fails closed on malformed civil dates, unsigned time, missing roster/term/protection and unsupported salary terms', () => {
    for (const input of [{...evidence,signedAt:'2026-02-30T10:00:00Z'}, {...evidence,regularSeasonStart:'nonsense'}, {...evidence,finishedPriorSeasonOnRoster:false}]) expect(validate(c,input)).toHaveProperty('unavailable');
    expect(validate(c,evidence,'2026-08-01T09:59:59Z')).toHaveProperty('unavailable');
    expect(validate(c,{...evidence,signedAt:'2026-09-31T10:00:00Z'},'2026-10-02T10:00:00Z')).toHaveProperty('unavailable');
    for (const contract of [{...c,years:c.years.slice(0,2)}, {...c,years:c.years.map(y=>({...y,option:'TEAM' as const}))}, {...c,years:c.years.map(y=>({...y,likelyBonus:1}))}, {...c,years:c.years.map(y=>({...y,guarantee:{type:'NONE' as const,amount:0}}))}]) expect(validate(contract)).toHaveProperty('unavailable');
  });
  it('enforces opening-day and higher-max boundaries', () => {
    expect(validate(c,{...evidence,regularSeasonStart:'2026-08-01'})).toHaveProperty('unavailable');
    const high = {...c,years:c.years.map(y=>({...y,baseSalary:lf.cap*.25+1}))};
    expect(validate(high,{...evidence,fifthYearHigherMax:true})).toHaveProperty('unavailable');
  });
});
