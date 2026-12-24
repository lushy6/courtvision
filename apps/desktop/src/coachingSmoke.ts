import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import type { CoachPerkViewDto, CoachingMarketDto, GamePlanDto } from '@nba/server/api';

/** Disposable packaged profile only: actual renderer controls and public coaching APIs. */
export async function coachingSmoke(win: BrowserWindow, apiUrl: string, webUrl: string, appPath: string, dataDir: string, savePath: string): Promise<string[]> {
  const checked: string[] = [];
  // CDP delivers trusted renderer input even while the disposable native window stays hidden.
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const key = async (key: string, virtualKey: number) => {
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: virtualKey,
      ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}) });
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: virtualKey });
  };
  const request = async (path: string, method = 'GET', body?: unknown) => fetch(`${apiUrl}/api${path}`, { method,
    headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const get = async <T>(path: string): Promise<T> => { const r = await request(path); assert.ok(r.ok, `${path}: ${r.status}`); return r.json() as Promise<T>; };
  const market = await get<CoachingMarketDto>('/coaching/market'), team = market.teamId;
  const planPath = `/teams/${team}/game-plan`, tacticsPath = `/teams/${team}/tactics`;
  const original = await get<GamePlanDto>(planPath), config = original.coachBoard!.config;
  const waitFor = async (check: () => Promise<boolean>, message: string) => {
    for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 100)); }
    throw new Error(message);
  };
  const mode = async (value: string) => {
    await win.loadURL(`${webUrl}${tacticsPath}`);
    await waitFor(() => win.webContents.executeJavaScript(`!!document.querySelector('#coach-board-title')`), 'Coach board missing');
    await waitFor(async () => {
      // Select/change, let React commit the new handler, then activate Save. Repeating the same mode is
      // idempotent and covers deferred hydration without treating a DOM-only value assignment as a save.
      await win.webContents.executeJavaScript(`(async()=>{const s=document.querySelector('#coach-board-title').closest('section').querySelector('select');s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('input',{bubbles:true}));s.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,50));const b=[...document.querySelectorAll('button')].find(b=>b.textContent==='Save coaching controls');if(b&&!b.disabled)b.click();})()`);
      await new Promise(r => setTimeout(r, 100));
      return (await get<GamePlanDto>(planPath)).coachBoard?.config.mode === value;
    }, `Mode not saved: ${value}`);
  };
  assert.equal((await request(planPath, 'PUT', { tactics: { tempo: 'VERY_FAST', pnrCoverageScheme: 'HIGH_HEDGE' } })).status, 200);
  await mode('FULL_COACH');
  assert.equal((await request(planPath, 'PUT', { tactics: { tempo: 'SLOW' } })).status, 403);
  await win.loadURL(`${webUrl}${tacticsPath}`);
  await waitFor(() => win.webContents.executeJavaScript(`document.body.textContent.includes('read-only')`), 'Full control omitted read-only explanation');
  checked.push('coaching:full');
  await mode('SEMI_COLLABORATIVE');
  assert.equal((await request('/coaching/delegation', 'PUT', { ...config, mode: 'SEMI_COLLABORATIVE', tacticLocks: ['tempo'], clutchLocks: ['foulUpThreePolicy'] })).status, 200);
  assert.equal((await request(planPath, 'PUT', { tactics: { tempo: 'SLOW' } })).status, 200);
  // Shared-control updates filter unlocked fields; returning to manual below proves the saved value survived.
  assert.equal((await request(planPath, 'PUT', { tactics: { pnrCoverageScheme: 'DROP' } })).status, 200);
  checked.push('coaching:shared');
  await mode('NO_COACH_CONTROL');
  const manual = await get<GamePlanDto>(planPath);
  assert.equal(manual.tactics.tempo, 'SLOW'); assert.equal(manual.tactics.pnrCoverageScheme, 'HIGH_HEDGE');
  checked.push('coaching:manual');

  // Earned-XP fixture in this newly created disposable save; user profiles are never opened here.
  const script = `const D=require(process.argv[1]),db=new D(process.argv[2]);const row=db.prepare('SELECT settings FROM save_meta').get(),s=JSON.parse(row.settings);s.coachProgression.coaches[process.argv[3]]={xp:600,spent:0,manual:true,tiers:{}};db.prepare('UPDATE save_meta SET settings=?').run(JSON.stringify(s));db.close();`;
  const fixture = spawnSync(join(appPath, 'runtime/node.exe'), ['-e', script, join(appPath, 'backend/node_modules/better-sqlite3'), savePath, config.coachId], { windowsHide: true, encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);
  await win.loadURL(`${webUrl}/coaching`);
  await waitFor(() => win.webContents.executeJavaScript(`!!document.querySelector('#coach-skills-title')`), 'Skill tree missing');
  for (const text of ['Offensive Architect', 'Defensive Coordinator', 'Sideline Tactician', 'Player Whisperer', 'Coverage Chameleon', 'Badge Forger', 'Unavailable'])
    assert.ok(await win.webContents.executeJavaScript(`document.body.textContent.includes(${JSON.stringify(text)})`), `Skill tree omitted ${text}`);
  await win.webContents.executeJavaScript(`document.querySelector('button[aria-label^="Upgrade Shot Doctor"]')?.focus()`);
  const keyboardState = await win.webContents.executeJavaScript(`JSON.stringify({focus:document.hasFocus(),active:document.activeElement?.outerHTML,ready:document.readyState})`);
  await key('Enter', 13);
  await waitFor(async () => (await get<CoachPerkViewDto>('/coaching/perks')).perks.find(p => p.id === 'SHOT_DOCTOR')?.tier === 1, `Keyboard skill upgrade failed: ${keyboardState}`);
  const skills = await get<CoachPerkViewDto>('/coaching/perks');
  assert.equal((await request('/coaching/perks', 'POST', { perkId: 'SHOT_DOCTOR', staffId: config.coachId, expectedTier: 0 })).status, 409);
  assert.equal((await request('/coaching/perks', 'POST', { perkId: 'BADGE_FORGER' })).status, 400);
  assert.equal((await get<CoachPerkViewDto>('/coaching/perks')).points, skills.points);
  checked.push('coaching:skills-keyboard');
  await win.loadURL(`${webUrl}/coaching`);
  assert.ok((await get<CoachPerkViewDto>('/coaching/perks')).perks.some(p => p.id === 'SHOT_DOCTOR' && p.tier === 1));
  try {
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    assert.ok(await win.webContents.executeJavaScript(`matchMedia('(prefers-reduced-motion: reduce)').matches`));
    win.setMinimumSize(360, 640); win.setSize(390, 960);
    await new Promise(r => setTimeout(r, 200));
    assert.ok(await win.webContents.executeJavaScript(`document.documentElement.scrollWidth<=document.documentElement.clientWidth+1`), 'Coaching mobile overflow');
    assert.ok(await win.webContents.executeJavaScript(`innerWidth<=430`), 'Mobile viewport was not reached');
    win.setSize(1440, 960); win.setMinimumSize(960, 640);
    await new Promise(r => setTimeout(r, 200));
    await win.webContents.executeJavaScript(`document.querySelector('#coach-skills-title').scrollIntoView()`);
    writeFileSync(join(dataDir, 'coaching.png'), (await win.webContents.capturePage()).toPNG());
  } finally { win.webContents.debugger.detach(); }
  checked.push('coaching:reload-responsive');
  const candidate = market.candidates.find(c => market.staffPayroll - (market.headCoach?.annualSalary ?? 0) + c.annualSalary <= market.staffBudget);
  assert.ok(candidate && market.cashAvailable >= market.departureCost, 'No affordable coaching fixture');
  const hired = await request('/coaching/hire', 'POST', { candidateId: candidate.id, stateVersion: market.stateVersion, requestId: 'native-coaching-acceptance' });
  assert.equal(hired.status, 200, await hired.text());
  assert.equal((await get<GamePlanDto>(planPath)).coachBoard?.config.mode, 'NO_COACH_CONTROL');
  assert.equal((await request('/coaching/perks', 'POST', { perkId: 'SHOT_DOCTOR', staffId: config.coachId, expectedTier: 1 })).status, 409);
  // Restore the original bench through the public market before the shared season/draft regression.
  // Otherwise a coaching acceptance check silently changes the downstream deterministic trade fixture.
  const restoreMarket = await get<CoachingMarketDto>('/coaching/market');
  assert.ok(restoreMarket.candidates.some(c => c.id === config.coachId), 'Original coach did not return to the market');
  const restored = await request('/coaching/hire', 'POST', { candidateId: config.coachId, stateVersion: restoreMarket.stateVersion, requestId: 'native-coaching-restore' });
  assert.equal(restored.status, 200, await restored.text());
  assert.equal((await get<GamePlanDto>(planPath)).coachBoard?.config.mode, 'NO_COACH_CONTROL');
  assert.equal((await request(planPath, 'PUT', { tactics: { tempo: original.tactics.tempo, pnrCoverageScheme: original.tactics.pnrCoverageScheme } })).status, 200);
  checked.push('coaching:hire-reset');
  return checked;
}
