import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TradeFinderDto, WarRoomDto } from '@nba/server/api';
import { SelectionControl } from './selection-control';
import { OfferDelivery } from './offer-delivery';
import { FinderResults, TradeFinder } from './finder';
import { WarRoom } from './war-room';

describe('trade selection controls and compact bid presentation',()=>{
  it('shows named incoming and outgoing assets before opening the trade board', () => {
    const proposal = { teams: ['LAL', 'CLE'], assets: [
      { kind: 'PLAYER' as const, playerId: 'outgoing', from: 'LAL', to: 'CLE' },
      { kind: 'PLAYER' as const, playerId: 'incoming', from: 'CLE', to: 'LAL' },
      { kind: 'PICK' as const, pickId: 'pick', from: 'CLE', to: 'LAL' },
    ] };
    const results: TradeFinderDto = { offers: [{ partnerId: 'CLE', proposal, preview: { committable: true, version: '1', season: 2026, date: '2026-12-01', blockers: [], validation: { legal: true, teams: {}, violations: [] } } }],
      inspected: 120, teamsChecked: 29, truncated: true, note: 'Bounded search.', assetDetails: {
        'PLAYER:incoming': { label: 'Incoming Wing', player: { position: 'SF', salary: 5_000_000 } },
        'PLAYER:outgoing': { label: 'Outgoing Guard', player: { position: 'PG', salary: 6_000_000 } },
        'PICK:pick': { label: '2028 second-round pick' },
      } };
    const html = renderToStaticMarkup(createElement(FinderResults, { results, teams: [{ id: 'CLE', name: 'Forge' }], choices: [] }));
    for (const text of ['1 offer found', 'Forge', 'You receive', 'Incoming Wing', '2028 second-round pick', 'You send', 'Outgoing Guard', 'Search details']) expect(html).toContain(text);
    expect(html.indexOf('Incoming Wing')).toBeLessThan(html.indexOf('You send'));
    expect(html.indexOf('Outgoing Guard')).toBeGreaterThan(html.indexOf('You send'));
    expect(html).toContain(`${encodeURIComponent(JSON.stringify(proposal))}#trade-board`);
  });
  it('preserves labeled native checkbox/radio semantics, checked state and disabled behavior',()=>{
    const checkbox=renderToStaticMarkup(createElement(SelectionControl,{checked:true,disabled:true,onChange:()=>{},label:'Select our package'}));
    expect(checkbox).toContain('type="checkbox"');expect(checkbox).toContain('checked=""');expect(checkbox).toContain('disabled=""');expect(checkbox).toContain('Select our package');expect(checkbox).toContain('aria-hidden="true"');
    const radio=renderToStaticMarkup(createElement(SelectionControl,{type:'radio',name:'target',checked:false,onChange:()=>{},label:'Target one player'}));
    expect(radio).toContain('type="radio"');expect(radio).toContain('name="target"');expect(radio).not.toContain('checked=""');
  });
  it('keeps delivery state and long finder labels readable without changing search scope',()=>{
    const enabled=renderToStaticMarkup(createElement(OfferDelivery,{enabled:true})),disabled=renderToStaticMarkup(createElement(OfferDelivery,{enabled:false}));
    expect(enabled).toContain('Receive new CPU trade offers');expect(enabled).toContain('checked=""');expect(disabled).not.toContain('checked=""');
    const long='2033 first-round pick — Extremely Long Franchise Name (top-four protected)';
    const finder=renderToStaticMarkup(createElement(TradeFinder,{owned:[{kind:'PICK',assetId:'pick',label:long},{kind:'PLAYER',assetId:'player',label:'A Player With A Long Name'}],targets:[],teams:[]}));
    expect(finder).toContain(long);expect(finder).toContain('A Player With A Long Name');expect(finder).toContain('Select up to eight');expect(finder).toContain('Finder assets');expect(finder.match(/type="checkbox"/g)).toHaveLength(2);expect(finder).not.toContain('undefined');
  });
  it('shows incoming bid assets, sweeteners and distinct review destinations, with an explicit no-bid state',()=>{
    const proposal={teams:['A','B'],assets:[{kind:'PLAYER' as const,playerId:'star',from:'A',to:'B'},{kind:'PLAYER' as const,playerId:'return',from:'B',to:'A'},{kind:'PICK' as const,pickId:'second',from:'B',to:'A'}]};
    const room:WarRoomDto={open:true,closed:false,deadline:'2027-02-11',date:'2027-02-11',tick:9,clock:'2:15 PM',contenders:['B'],block:[{kind:'PLAYER',assetId:'star'},{kind:'PICK',assetId:'waiting'}],bids:[{tick:9,teamId:'B',asset:{kind:'PLAYER',assetId:'star'},proposal,sweetened:true}],note:'Review and revalidate bids on the trade board.'};
    const html=renderToStaticMarkup(createElement(WarRoom,{initial:room,labels:{star:'Our Star',return:'Incoming Wing',second:'2030 second-round pick',waiting:'2031 first-round pick'}}));
    for(const text of ['Our Star','Incoming Wing, 2030 second-round pick','2 assets','+ 2nd-round sweetener','1 bid','Waiting for contender bids','Review B bid for Our Star on trade board'])expect(html).toContain(text);
    expect(html).toContain(encodeURIComponent(JSON.stringify(proposal)));expect(html).not.toContain('undefined');
  });
});
