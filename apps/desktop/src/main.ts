import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, Menu, nativeTheme, screen, shell } from 'electron';
import { initialWindowBounds } from './window-bounds.js';
import type { DesktopServices } from './services.js';
import { startServices } from './services.js';
import { coachingSmoke } from './coachingSmoke.js';

app.setName('CourtVision');
app.setAppUserModelId('com.nba-manager.desktop');
// Keep existing franchises/settings in their original directory across the display-name change.
app.setPath('userData', process.env.NBA_DESKTOP_DATA_DIR ?? join(app.getPath('appData'), 'CourtVision'));
const smokeReport = process.env.NBA_DESKTOP_SMOKE_REPORT;
let window: BrowserWindow | undefined;
let services: DesktopServices | undefined;
let quitting = false;
let switchingSave = false;

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus(); });
  app.on('window-all-closed', () => { app.quit(); });
  app.on('before-quit', (event) => {
    if (quitting || !services) return;
    event.preventDefault(); quitting = true;
    void services.close().finally(() => { app.quit(); });
  });
  void app.whenReady().then(main).catch(fail);
}

async function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (smokeReport) writeFileSync(smokeReport, JSON.stringify({ error: message }));
  else dialog.showErrorBox('CourtVision could not start', `${message}\n\nDetails: ${join(app.getPath('userData'), 'desktop.log')}`);
  await services?.close();
  services = undefined;
  app.exit(1);
}

async function main() {
  nativeTheme.themeSource = 'dark';
  const userData = app.getPath('userData');
  const savesDir = join(userData, 'saves');
  const settingsPath = join(userData, 'desktop.json');
  mkdirSync(savesDir, { recursive: true });
  let savePath = join(savesDir, 'default.sqlite');
  try {
    const settings: unknown = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (typeof settings === 'object' && settings && 'savePath' in settings && typeof settings.savePath === 'string') savePath = settings.savePath;
  } catch { /* First launch uses a fresh local franchise. */ }

  window = new BrowserWindow({
    title: 'CourtVision', ...initialWindowBounds(screen.getPrimaryDisplay().workArea),
    icon: join(app.getAppPath(), 'icon.ico'),
    backgroundColor: '#0b0b0c', show: !smokeReport, autoHideMenuBar: false,
    // Start fullscreen. The supplied bounds are used when leaving fullscreen and during smoke runs.
    fullscreen: !smokeReport, fullscreenable: true, frame: true, titleBarStyle: 'default',
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, devTools: !app.isPackaged },
  });
  const win = window;
  const session = win.webContents.session;
  session.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false); });
  session.setPermissionCheckHandler(() => false);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!services || new URL(url).origin !== services.webUrl) event.preventDefault();
  });
  session.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    // Window buttons in the page call /_desktop/<action>; handled here and never forwarded to the web server.
    if (url.origin === services?.webUrl && url.pathname.startsWith('/_desktop/')) {
      const action = url.pathname.slice('/_desktop/'.length);
      if (action === 'minimize') win.minimize();
      else if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
      callback({ cancel: true });
      return;
    }
    callback({ cancel: !(url.protocol === 'file:' || url.origin === services?.webUrl) });
  });
  session.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
    ] } });
  });
  const openSave = async (path: string) => {
    if (switchingSave) return;
    switchingSave = true;
    try {
      await win.loadFile(join(app.getAppPath(), 'loading.html'));
      await services?.close();
      services = undefined;
      services = await startServices(app.getAppPath(), path, join(userData, 'desktop.log'));
      if (quitting || win.isDestroyed()) { await services.close(); return; }
      await win.loadURL(`${services.webUrl}/menu`);
      savePath = path;
      writeFileSync(settingsPath, JSON.stringify({ savePath }, null, 2));
    } finally { switchingSave = false; }
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'File', submenu: [
      { label: 'Main menu', accelerator: 'Ctrl+M', click: () => { if (services && !switchingSave) void win.loadURL(`${services.webUrl}/menu`); } },
      { label: 'Open saves folder', click: () => { void shell.openPath(savesDir); } },
      { type: 'separator' }, { role: 'quit', label: 'Exit CourtVision' },
    ] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen', accelerator: 'F11' }] },
    { label: 'Help', submenu: [{ label: 'About CourtVision', click: () => { void dialog.showMessageBox(win, { title: 'CourtVision', message: 'CourtVision', detail: 'GM + Head Coach\nLocal saves · Personal use', type: 'info' }); } }] },
  ]));
  // Game window: no File/View/Help bar. The menu stays registered so its shortcuts (Ctrl+M, F11, zoom) still work.
  win.setMenuBarVisibility(false);
  await openSave(savePath);
  if (smokeReport && services) {
    if(process.env.NBA_DESKTOP_COURT_SMOKE==='1')await courtSmoke(win,services,smokeReport);
    else await smoke(win, services, smokeReport);
  }
}

/** Focused offline package check. No franchise creation or simulation. */
async function courtSmoke(win:BrowserWindow,running:DesktopServices,reportPath:string){
  if (win.isFullScreen() || win.isMaximized()) throw new Error('App must launch in a normal window');
  const bounds = win.getBounds(), area = screen.getDisplayMatching(bounds).workArea;
  if (bounds.x < area.x || bounds.y < area.y || bounds.x + bounds.width > area.x + area.width || bounds.y + bounds.height > area.y + area.height) throw new Error('Launch window exceeds the desktop work area');
  const js=<T,>(code:string)=>win.webContents.executeJavaScript(code) as Promise<T>;
  const wait=async(code:string)=>{for(let i=0;i<60;i++){if(await js<boolean>(code))return;await new Promise(r=>setTimeout(r,100));}throw new Error(`Court smoke timed out: ${code}`);};
  const pages:string[]=[];
  // Keep the offline replay fixture accessible to verification without a Settings demo card.
  await js(`location.assign('/menu/court-demo')`);
  await wait(`!!document.querySelector('[aria-label="Replay timeline"]')`);pages.push('court:menu-entry');
  if(!await js<boolean>(`document.querySelector('#tab-court')?.getAttribute('aria-selected')==='true'&&!!document.querySelector('svg[viewBox="0 0 94 50"]')`))throw new Error('Court tab is not integrated');
  const initial=await js<string>(`document.querySelector('[aria-label="Replay scoreboard"]').textContent`);
  await js(`document.querySelector('[aria-label="Next qualifying play"]').click()`);
  await wait(`document.querySelector('[aria-label="Replay scoreboard"]').textContent!==${JSON.stringify(initial)}`);pages.push('court:step');
  await js(`document.querySelector('[aria-label="Previous qualifying play"]').click()`);
  await wait(`document.querySelector('[aria-label="Replay scoreboard"]').textContent===${JSON.stringify(initial)}`);pages.push('court:rewind');
  await js(`(()=>{const s=[...document.querySelectorAll('select')].find(s=>[...s.options].some(o=>o.value==='instant'));s.value='instant';s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await wait(`document.querySelector('[aria-label="Replay scoreboard"]').textContent.includes('22')&&document.querySelector('[aria-label="Replay scoreboard"]').textContent.includes('20')`);pages.push('court:instant-final');
  await js(`(()=>{const s=[...document.querySelectorAll('select')].find(s=>[...s.options].some(o=>o.value==='home-guard'));s.value='home-guard';s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await wait(`document.querySelector('[aria-label="Replay timeline"]').getAttribute('aria-valuetext').includes('HOME 22')`);pages.push('court:filter-score');
  await win.reload();await wait(`!!document.querySelector('[aria-label="Replay timeline"]')`);pages.push('court:reload');
  if((await fetch(`${running.apiUrl}/api/saves`).then(r=>r.json()) as unknown[]).length)throw new Error('Court demo created a franchise');
  const rendererAccess=await js<{require:string;process:string}>(`({require:typeof require,process:typeof process})`);
  writeFileSync(reportPath,JSON.stringify({pages,apiUrl:running.apiUrl,webUrl:running.webUrl,pids:running.pids,rendererAccess,courtDemo:true},null,2));
  app.quit();
}

/** Packaged-app integration check: uses a disposable userData directory.
 * Page text is read with CSS text-transform disabled, so uppercase headings (UI glass) match their source copy. */
async function smoke(win: BrowserWindow, running: DesktopServices, reportPath: string) {
  const pages = [
    ['/menu', 'New franchise'], ['/menu/academy', 'GM Academy'], ['/menu/new', 'Choose your team'], ['/menu/load', 'Smoke'], ['/menu/settings', 'Gameplay'], ['/settings', 'Controls'],
    ['/', 'Western Conference Overview'], ['/teams/BOS', 'First team roster'], ['/franchise-history?team=BOS', 'Franchise History Museum'], ['/players/tatumja01', 'Player attributes'],
    ['/teams/BOS/cap-sheet', 'Five-season cap sheet'], ['/teams/PHX/picks', 'Owed-away first-round picks'],
    ['/standings', 'Conference'], ['/teams/BOS/schedule', 'Back-to-backs'], ['/games/2026-R-0001', 'Box score'], ['/inbox', 'Inbox'],
    ['/playoffs', 'Bracket'], ['/all-star', 'All-Star Weekend'], ['/free-agency', 'Free Agency'], ['/teams/GSW/tactics', 'Game plan'],
    ['/draft-lottery', 'Waiting for the playoff field'],
  ] as const;
  const checked: string[] = [];
  await win.loadURL(`${running.webUrl}/menu`);
  const menuText: string = await win.webContents.executeJavaScript('(()=>{const s=document.createElement("style");s.textContent="*{text-transform:none!important}";document.head.append(s);const t=document.body.innerText;s.remove();return t})()');
  if (!menuText.toLowerCase().includes('new franchise') || menuText.toLowerCase().includes('front office task hub')) throw new Error('First launch must show the full-window title screen');
  // Disposable profile has no franchise yet: create one the way New Franchise does. Seed 11 is fixed so the
  // lottery is reproducible: Golden State then picks third, ahead of the first pick held up by a pending swap.
  const created = await fetch(`${running.apiUrl}/api/saves`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Smoke', teamId: 'GSW', seed: 11 }) });
  if (created.status !== 201) throw new Error(`Desktop smoke could not create a franchise (${created.status})`);
  const franchise = await created.json() as { name: string };
  for (const [path, content] of pages) {
    await win.loadURL(`${running.webUrl}${path}`);
    const text: string = await win.webContents.executeJavaScript('(()=>{const s=document.createElement("style");s.textContent="*{text-transform:none!important}";document.head.append(s);const t=document.body.innerText;s.remove();return t})()');
    if (!text.toLowerCase().includes(content.toLowerCase())) throw new Error(`Desktop screen check failed: ${path}`);
    if (path === '/menu') {
      let opened = false;
      for (let i = 0; i < 60 && !opened; i++) {
        opened = await win.webContents.executeJavaScript(`(() => {
          if (document.getElementById('gm-panel-title')) return true;
          [...document.querySelectorAll('button')].find(b => b.textContent === 'Skip')?.click();
          document.querySelector('button[aria-label^="GM profile:"]')?.click();
          return false;
        })()`);
        if (!opened) await new Promise(r => setTimeout(r, 100));
      }
      if (!opened) throw new Error('Native GM profile did not open');
      const profile = await win.webContents.executeJavaScript(`document.querySelector('[role="dialog"][aria-labelledby="gm-panel-title"]')?.innerText ?? ''`);
      if (!profile.includes('GM Profile') || !profile.includes('GM Academy')) throw new Error('Native GM profile is missing its identity or Academy link');
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent === 'Close')?.click()`);
    }
    if (path === '/franchise-history?team=BOS') {
      for (const section of ['The Rafters', 'Record Books']) {
        if (!text.toLowerCase().includes(section.toLowerCase())) throw new Error(`Museum section missing: ${section}`);
      }
    }
    checked.push(path);
  }
  if (process.env.NBA_DESKTOP_COACHING_SMOKE === '1') checked.push(...await coachingSmoke(win, running.apiUrl, running.webUrl, app.getAppPath(), app.getPath('userData'), join(app.getPath('userData'), 'saves', `${franchise.name}.sqlite`)));
  // Press Continue and wait for the franchise date in the header to move.
  await win.loadURL(`${running.webUrl}/standings`);
  const dateBefore: string = await win.webContents.executeJavaScript(`document.querySelector('header time[datetime]')?.getAttribute('datetime') ?? ''`);
  await win.webContents.executeJavaScript(`document.querySelector('.continue-main')?.click()`);
  let dateAfter = dateBefore;
  for (let i = 0; i < 100 && dateAfter === dateBefore; i++) {
    await new Promise((r) => setTimeout(r, 200));
    dateAfter = await win.webContents.executeJavaScript(`document.querySelector('header time[datetime]')?.getAttribute('datetime') ?? ''`);
  }
  if (!dateBefore || dateAfter === dateBefore) throw new Error(`Continue did not advance the calendar (still ${dateBefore})`);
  checked.push(`continue:${dateBefore}->${dateAfter}`);
  if (process.env.NBA_DESKTOP_DEADLINE_SMOKE === '1') {
    // Disposable fixture only: exercise the real persisted guarantee clock and public guard/UI.
    const fixturePath = join(app.getPath('userData'), 'saves', `${franchise.name}.sqlite`);
    const fixtureScript = `const Database=require(process.argv[1]);const db=new Database(process.argv[2]);const result=db.prepare("UPDATE contract_year SET guarantee_type='NONE', guarantee_amount=0, guarantee_trigger_dates=? WHERE id=(SELECT y.id FROM contract_year y JOIN contract c ON c.id=y.contract_id WHERE c.team_id=(SELECT user_team_id FROM save_meta LIMIT 1) AND c.type<>'TWO_WAY' AND c.terminated_date IS NULL AND y.season=(SELECT MAX(season) FROM season) LIMIT 1)").run(JSON.stringify([process.argv[3]]));db.close();if(result.changes!==1)throw Error('No own-team contract for deadline fixture');`;
    const fixture = spawnSync(join(app.getAppPath(), 'runtime/node.exe'), ['-e', fixtureScript, join(app.getAppPath(), 'backend/node_modules/better-sqlite3'), fixturePath, dateAfter], { windowsHide: true, encoding: 'utf8' });
    if (fixture.status !== 0) throw new Error(`Deadline fixture failed: ${fixture.stderr}`);
    const advanceDeadline = async () => (await (await fetch(`${running.apiUrl}/api/advance`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'day' }) })).json()) as { stoppedReason: string; daysAdvanced: number };
    if ((await advanceDeadline()).stoppedReason !== 'USER_DECISIONS_PENDING') throw new Error('Due contract reminder did not block Continue');
    await fetch(`${running.apiUrl}/api/inbox/read-all`, { method: 'POST' });
    if ((await advanceDeadline()).daysAdvanced !== 0) throw new Error('Reading mail bypassed the contract deadline');
    checked.push('deadline:blocked');
    await win.loadURL(`${running.webUrl}/inbox`);
    const review = await win.webContents.executeJavaScript(`document.querySelector('.inbox-message a[href^="/players/"]')?.getAttribute('href')`);
    if (!review) throw new Error('Deadline Inbox omitted the contract deep link');
    await win.loadURL(`${running.webUrl}${review}`);
    if (!await win.webContents.executeJavaScript(`document.body.textContent.includes('Contract')`)) throw new Error('Deadline deep link did not open the player contract');
    checked.push('deadline:contract-link');
    await win.loadURL(`${running.webUrl}/inbox`);
    let dismissed = false;
    for (let attempt = 0; attempt < 100 && !dismissed; attempt++) {
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')?.startsWith('Dismiss reminder and allow Continue')&&!b.disabled)?.click()`);
      await new Promise(r => setTimeout(r, 200));
      dismissed = await win.webContents.executeJavaScript(`document.body.textContent.includes('Explicitly dismissed; Continue is allowed.')`);
    }
    if (!dismissed) throw new Error('Explicit deadline dismissal failed');
    await win.loadURL(`${running.webUrl}/inbox`);
    if (!await win.webContents.executeJavaScript(`document.body.textContent.includes('Explicitly dismissed; Continue is allowed.')`)) throw new Error('Deadline dismissal did not survive reload');
    if ((await advanceDeadline()).stoppedReason === 'USER_DECISIONS_PENDING') throw new Error('Dismissed reminder still blocks Continue');
    writeFileSync(join(app.getPath('userData'), 'deadline-inbox.png'), (await win.webContents.capturePage()).toPNG());
    checked.push('deadline:dismiss-reload');
  }
  // Draft lottery is reachable from the graphite top navigation and from Ctrl+K.
  const navHasLottery: boolean = await win.webContents.executeJavaScript(`!!document.querySelector('nav[aria-label="Screens"] a[href="/draft-lottery"]')`);
  if (!navHasLottery) throw new Error('Top navigation is missing Draft lottery');
  await win.webContents.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`);
  let palette = '';
  for (let i = 0; i < 25 && !palette; i++) {
    await new Promise((r) => setTimeout(r, 100));
    palette = await win.webContents.executeJavaScript(`document.querySelector('[role="dialog"][aria-label="Go to"]')?.innerText ?? ''`);
  }
  if (!palette.includes('Draft lottery')) throw new Error('Ctrl+K palette is missing Draft lottery');
  checked.push('palette:Draft lottery');
  // Play the rest of the season through the real backend; the calendar draws the lottery and resolves rights.
  let stopped = '';
  for (let i = 0; i < 24 && stopped !== 'SEASON_COMPLETE'; i++) {
    const res = await fetch(`${running.apiUrl}/api/advance`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'month' }) });
    if (!res.ok) throw new Error(`Advance failed (${res.status})`);
    stopped = ((await res.json()) as { stoppedReason: string }).stoppedReason;
    if (stopped === 'USER_DECISIONS_PENDING') {
      const mail = await (await fetch(`${running.apiUrl}/api/inbox`)).json() as { id: string; deadlineReminder?: { resolved: boolean } }[];
      const due = mail.filter(m => m.deadlineReminder && !m.deadlineReminder.resolved);
      if (!due.length) throw new Error('Continue blocked without a visible deadline reminder');
      for (const m of due) {
        const dismissed = await fetch(`${running.apiUrl}/api/inbox/${encodeURIComponent(m.id)}/dismiss-deadline`, { method: 'POST' });
        if (!dismissed.ok) throw new Error('Smoke could not explicitly dismiss a due deadline');
      }
    }
  }
  if (stopped !== 'SEASON_COMPLETE') throw new Error('Season did not reach a champion');
  await win.loadURL(`${running.webUrl}/draft-lottery`);
  const lotteryText: string = await win.webContents.executeJavaScript('(()=>{const s=document.createElement("style");s.textContent="*{text-transform:none!important}";document.head.append(s);const t=document.body.innerText;s.remove();return t})()');
  for (const content of ['Lottery results & odds', 'First-round draft order', 'Season complete']) {
    if (!lotteryText.includes(content)) throw new Error(`Draft lottery results check failed: ${content}`);
  }
  checked.push('/draft-lottery#results');
  // Draft board (published by the calendar) and Offseason readiness backed by the real draft status.
  for (const [path, contents] of [
    ['/draft', ['Draft board', 'Media big board', 'Est. OVR range']],
    ['/offseason', ['Offseason', 'Offseason calendar', 'Free agency 2027-28', 'Ready for 2027-28?', 'Historical option outcomes', 'Review draft and rookie rights']],
  ] as const) {
    await win.loadURL(`${running.webUrl}${path}`);
    const text: string = await win.webContents.executeJavaScript('(()=>{const s=document.createElement("style");s.textContent="*{text-transform:none!important}";document.head.append(s);const t=document.body.innerText;s.remove();return t})()');
    for (const content of contents) if (!text.includes(content)) throw new Error(`Desktop screen check failed: ${path} (${content}) :: ${text.replace(/\s+/g, ' ').slice(-1200)}`);
    if (text.includes('Draft unavailable')) throw new Error('Offseason still reports the draft as unavailable');
    const nav: boolean = await win.webContents.executeJavaScript(`!!document.querySelector('nav[aria-label="Screens"] a[href="${path}"][aria-current="page"]')`);
    if (!nav) throw new Error(`Top navigation is missing ${path}`);
    checked.push(path);
  }
  // Draft room: AI teams pick up to the user's slot, then a real selection is made through the UI and read back from the API.
  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code);
  const waitFor = async (code: string, what: string) => {
    for (let i = 0; i < 300; i++) { if (await js<boolean>(code)) return; await new Promise((r) => setTimeout(r, 200)); }
    throw new Error(`Draft room: timed out waiting for ${what}`);
  };
  await win.loadURL(`${running.webUrl}/draft/room`);
  const roomText = await js<string>('(()=>{const s=document.createElement("style");s.textContent="*{text-transform:none!important}";document.head.append(s);const t=document.body.innerText;s.remove();return t})()');
  for (const content of ['Draft Night', 'Pick order', 'Rookie contracts']) if (!roomText.includes(content)) throw new Error(`Desktop screen check failed: /draft/room (${content})`);
  if (!await js<boolean>(`!!document.querySelector('nav[aria-label="Screens"] a[href="/draft/room"][aria-current="page"]')`)) throw new Error('Top navigation is missing /draft/room');
  checked.push('/draft/room');
  // The top bar stays on one row in the default 1440-wide window: the nav and the date share a line.
  const oneRow = await js<boolean>(`(() => {
    const n = document.querySelector('nav[aria-label="Screens"]').getBoundingClientRect();
    const t = document.querySelector('header time').getBoundingClientRect();
    return Math.abs((n.top + n.bottom) / 2 - (t.top + t.bottom) / 2) < 12 && document.querySelector('header').getBoundingClientRect().height < 80;
  })()`);
  if (!oneRow) throw new Error(`Top bar wraps at ${await js<number>('innerWidth')}px`);
  checked.push('header:one-row');
  // Opening the Draft Room lets the league office settle pending pick rights.
  await waitFor(`!![...document.querySelectorAll('button')].find(b => b.textContent === 'Sim to my pick' && !b.disabled) || document.querySelector('.draft-night-showcase')?.textContent.includes('Your pick')`, 'an active clock after league settlement');
  checked.push('draft-room:league-settlement');
  await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Sim to my pick')?.click()`);
  await waitFor(`document.querySelector('.draft-night-showcase .draft-night-label')?.textContent === 'Your pick'`, 'the user pick');
  await waitFor(`!!document.querySelector('#draft-view-prospects button[aria-label^="Choose "]:not(:disabled)')`, 'the selectable prospect list');
  if (process.env.NBA_DESKTOP_DRAFT_TRADE_SMOKE === '1') {
    type TradeRoom = { onClock: { pickId: string; teamId: string; number: number; isUser: boolean } | null;
      picks: { pickId: string; teamId: string; round: number; number: number | null; status: string }[]; available: { id: string }[] };
    const readRoom = async () => {
      const response = await fetch(`${running.apiUrl}/api/draft/room`);
      if (!response.ok) throw new Error(`Draft trade room read failed: ${response.status}`);
      return await response.json() as TradeRoom;
    };
    const before = await readRoom(), clock = before.onClock;
    if (!clock?.isUser) throw new Error('Draft trade smoke requires the user on the clock');
    await js(`[...document.querySelectorAll('a')].find(a => a.textContent === 'Trade / shop this pick')?.click()`);
    await waitFor(`location.pathname === '/trades' && !![...document.querySelectorAll('a')].find(a => a.textContent.includes('Cancel trade'))`, 'the draft negotiation cancellation action');
    await js(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent==='Find offers');b?.closest('details')?.setAttribute('open','');b?.click()})()`);
    await waitFor(`[...document.querySelectorAll('[role="status"]')].some(e=>e.textContent.includes('proposals'))`, 'the shop-pick search result');
    if (!await js<boolean>(`(()=>{const a=[...document.querySelectorAll('a')].find(a=>a.textContent.includes('Cancel trade'));a?.focus();return !!a&&document.activeElement===a})()`)) throw new Error('Draft cancellation link cannot receive keyboard focus');
    // The smoke window is hidden; dispatch trusted keyboard input without focusing the user's desktop.
    const keyboard = win.webContents.debugger;
    keyboard.attach('1.3');
    try {
      await keyboard.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await keyboard.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await keyboard.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    } finally { keyboard.detach(); }
    await waitFor(`location.pathname === '/draft/room'`, 'keyboard cancellation back to draft');
    const cancelled = await readRoom();
    if (JSON.stringify([cancelled.onClock, cancelled.picks, cancelled.available]) !== JSON.stringify([before.onClock, before.picks, before.available])) throw new Error('Cancelling negotiation changed draft ownership, progress or prospects');
    checked.push('draft-trade:cancelled', 'draft-trade:keyboard');
    let exchange: { teams: string[]; assets: { kind: 'PICK'; pickId: string; from: string; to: string }[] } | undefined;
    let acquired: TradeRoom['picks'][number] | undefined;
    const refusals: unknown[] = [];
    for (const candidate of before.picks.filter(p => p.round === 1 && p.status === 'UPCOMING' && p.teamId !== clock.teamId && p.number !== null && p.number > clock.number).sort((a, b) => b.number! - a.number!)) {
      const proposal = { teams: [clock.teamId, candidate.teamId], assets: [
        { kind: 'PICK' as const, pickId: clock.pickId, from: clock.teamId, to: candidate.teamId },
        { kind: 'PICK' as const, pickId: candidate.pickId, from: candidate.teamId, to: clock.teamId },
      ] };
      const response = await fetch(`${running.apiUrl}/api/trades/validate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proposal) });
      const preview = await response.json() as { committable?: boolean; acceptance?: { accepted: boolean }; blockers?: unknown[] };
      if (response.ok && preview.committable && preview.acceptance?.accepted) { exchange = proposal; acquired = candidate; break; }
      refusals.push({ pick: candidate.pickId, status: response.status, blockers: preview.blockers });
    }
    if (!exchange || !acquired) throw new Error(`No real-CPU-approved draft exchange: ${JSON.stringify(refusals)}`);
    await win.loadURL(`${running.webUrl}/trades?teams=${exchange.teams.join(',')}&returnTo=draft&proposal=${encodeURIComponent(JSON.stringify(exchange))}`);
    await waitFor(`!![...document.querySelectorAll('button')].find(b=>b.textContent==='Check trade'&&!b.disabled)`, 'the preselected draft exchange');
    win.setSize(390, 960);
    await js('document.fonts.ready.then(() => true)');
    if (await js<boolean>('document.documentElement.scrollWidth > document.documentElement.clientWidth')) throw new Error('Draft trade page overflows the mobile viewport');
    checked.push('draft-trade:mobile');
    win.setSize(1440, 960);
    await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='Check trade')?.click()`);
    await waitFor(`!![...document.querySelectorAll('button')].find(b=>b.textContent==='Execute trade'&&!b.disabled)`, 'real CPU acceptance in the trade machine');
    await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='Execute trade')?.click()`);
    await waitFor(`document.body.textContent.includes('Trade completed.')`, 'the committed draft trade');
    const moved = await readRoom();
    if (moved.onClock?.pickId !== clock.pickId || moved.onClock.teamId !== acquired.teamId || moved.onClock.isUser || moved.picks.find(p => p.pickId === acquired.pickId)?.teamId !== clock.teamId || JSON.stringify(moved.available) !== JSON.stringify(before.available)) throw new Error('Trade did not preserve the draft clock/prospects and transfer both picks');
    checked.push('draft-trade:committed', 'draft-trade:ownership');
    await js(`[...document.querySelectorAll('a')].find(a=>a.textContent==='Return to Draft Room')?.click()`);
    await waitFor(`location.pathname === '/draft/room' && !![...document.querySelectorAll('button')].find(b=>b.textContent==='Sim to my pick'&&!b.disabled)`, 'the refreshed CPU-owned clock');
    await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='Sim to my pick')?.click()`);
    await waitFor(`!!document.querySelector('#draft-view-prospects button[aria-label^="Choose "]:not(:disabled)')`, 'the newly acquired user pick');
    if ((await readRoom()).onClock?.pickId !== acquired.pickId) throw new Error('Draft did not stop at the newly acquired pick');
    checked.push('draft-trade:resumed');
  }
  const choice = await js<string>(`(() => {
    const b = document.querySelector('#draft-view-prospects button');
    b?.click();
    return b?.getAttribute('aria-label')?.replace('Choose ', '') ?? '';
  })()`);
  if (!choice) throw new Error('Draft room: no Choose button while the user is on the clock');
  await waitFor(`!!document.getElementById('confirm-title')`, 'the confirmation');
  await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(`Draft ${choice}`)})?.click()`);
  await waitFor(`(()=>{const s=document.createElement("style");s.textContent="*{text-transform:none!important}";document.head.append(s);const t=document.body.innerText;s.remove();return t})().includes(${JSON.stringify(`You selected ${choice}`)})`, 'the selection');
  let room = await (await fetch(`${running.apiUrl}/api/draft/room`)).json() as {
    status: string; onClock: { round: number } | null;
    picks: { round: number; isUser: boolean; status: string; player: { name: string } | null }[];
  };
  if (!room.picks.some((p) => p.isUser && p.status === 'MADE' && p.player?.name === choice)) throw new Error(`Draft room: ${choice} was not saved as the user's pick`);
  checked.push(`draft-room:selected:${choice}`);
  const waitForRound = async (round: number) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const response = await fetch(`${running.apiUrl}/api/draft/room`);
      if (response.ok) {
        const current = await response.json() as typeof room;
        const picks = current.picks.filter((p) => p.round === round);
        if (picks.length === 30 && picks.every((p) => p.status === 'MADE')) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Draft room: timed out waiting for all 30 round ${round} selections`);
  };
  for (const round of [1, 2]) {
    if (room.picks.filter((p) => p.round === round).every((p) => p.status === 'MADE')) {
      checked.push(`draft-room:round${round}-complete`);
      continue;
    }
    if (room.onClock?.round !== round || room.status !== 'OPEN') throw new Error(`Draft room: round ${round} is not the active open round`);
    const clicked = await js<boolean>(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent === 'Sim round'); if (!b || b.disabled) return false; b.click(); return true; })()`);
    if (!clicked) throw new Error(`Draft room: Sim round was unavailable for round ${round}`);
    await waitForRound(round);
    room = await (await fetch(`${running.apiUrl}/api/draft/room`)).json() as typeof room;
    if (!room.picks.filter((p) => p.round === round).every((p) => p.status === 'MADE')) throw new Error(`Draft room: round ${round} contains unresolved picks`);
    checked.push(`draft-room:round${round}-complete`);
  }
  if (room.status !== 'COMPLETE' || room.picks.length !== 60 || room.picks.some((pick) => pick.status !== 'MADE')) throw new Error('Draft room: both rounds did not persist all 60 selections');
  // Draft rights (C3): the Finals persisted the 2027-28 cap projection and the labelled GAME rookie scale
  // (secondary-sourced, user-approved 2026-27 anchor), so terms are offered at once; retaining still works.
  await js(`document.querySelector('button[aria-controls="draft-view-contracts"]')?.click()`);
  const rightsRow = `[...document.querySelectorAll('section[aria-labelledby="rights-title"] tbody tr')].find((r) => r.innerText.includes(${JSON.stringify(choice)}))`;
  await waitFor(`!!${rightsRow}`, 'the draft rights panel');
  const signState = await js<{ disabled: boolean; text: string }>(`(() => { const r = ${rightsRow}; const b = [...r.querySelectorAll('button')].find((x) => x.textContent === 'Sign'); return { disabled: !!b?.disabled, text: r.innerText }; })()`);
  if (signState.disabled || signState.text.includes('salary cap figures are not in this save yet') || !signState.text.includes('secondary-sourced, user-approved')) throw new Error(`Draft rights: the Finals should have saved a labelled rookie scale (${signState.text})`);
  const rightsBefore = await (await fetch(`${running.apiUrl}/api/draft/rights`)).json() as { rights: { playerId: string; playerName: string; isUser: boolean; status: string }[] };
  const mine = rightsBefore.rights.find((r) => r.isUser && r.playerName === choice);
  if (!mine || mine.status !== 'UNSIGNED') throw new Error(`Draft rights: ${choice} should start unsigned`);
  checked.push('draft-rights:scale-saved-at-finals');
  await js(`[...(${rightsRow}).querySelectorAll('button')].find((x) => x.textContent === 'Retain rights')?.click()`);
  await waitFor(`(()=>{const s=document.createElement("style");s.textContent="*{text-transform:none!important}";document.head.append(s);const t=document.body.innerText;s.remove();return t})().includes(${JSON.stringify(`You retained ${choice}'s rights.`)})`, 'the retained rights');
  const rightsAfter = await (await fetch(`${running.apiUrl}/api/draft/rights`)).json() as typeof rightsBefore;
  if (rightsAfter.rights.find((r) => r.playerId === mine.playerId)?.status !== 'RETAINED') throw new Error('Draft rights: retaining did not persist');
  checked.push('draft-rights:retained');
  const checkReserveActions = async () => {
    if (!await js<boolean>(`document.body.textContent.includes('Unsigned Draft Rights / Prospect Reserve')`)) throw new Error('Prospect reserve is missing');
    checked.push('draft-rights:reserve');
    await js(`[...(${rightsRow}).querySelectorAll('button')].find(b=>b.textContent==='Stash overseas')?.click()`);
    await waitFor(`document.body.textContent.includes(${JSON.stringify(`${choice} is stashed.`)})`, 'the stash election');
    const readRights = async () => await (await fetch(`${running.apiUrl}/api/draft/rights`)).json() as { rights: { playerId: string; capHold: number | null; stash: { active: boolean } | null }[] };
    const stashed = (await readRights()).rights.find(r => r.playerId === mine.playerId);
    if (!stashed?.stash?.active || stashed.capHold !== 0) throw new Error('Stash election did not remove the cap hold');
    await win.loadURL(`${running.webUrl}/draft/room`);
    await waitFor(`!!${rightsRow} && (${rightsRow}).textContent.includes('Stash election')`, 'the stash after reload');
    checked.push('draft-rights:stashed');
    await js(`[...(${rightsRow}).querySelectorAll('button')].find(b=>b.textContent==='Renounce rights')?.click()`);
    await waitFor(`!![...document.querySelectorAll('button')].find(b=>b.textContent==='Confirm renounce rights')`, 'explicit renunciation confirmation');
    await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='Confirm renounce rights')?.click()`);
    await waitFor(`document.body.textContent.includes(${JSON.stringify(`You renounced ${choice}'s draft rights.`)})`, 'the renounced draft rights');
    if ((await readRights()).rights.some(r => r.playerId === mine.playerId)) throw new Error('Renounced player remains in the prospect reserve');
    checked.push('draft-rights:renounced');
  };
  // The real host advances the offseason without a fake draft-readiness provider.
  await win.loadURL(`${running.webUrl}/offseason`);
  await waitFor(`!![...document.querySelectorAll('button')].find((b) => b.textContent === 'Advance one day')`, 'the offseason calendar');
  await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Advance one day')?.click()`);
  await waitFor(`document.body.textContent.includes('Moved 1 day') && [...document.querySelectorAll('summary')].some(s => s.textContent.includes('2027-28 league figures (projected)'))`, 'the persisted cap projection');
  const projection = await (await fetch(`${running.apiUrl}/api/offseason`)).json() as { freeAgency: { projected: boolean; financials: { season: number; cap: number } | null } };
  if (!projection.freeAgency.projected || projection.freeAgency.financials?.season !== 2027 || projection.freeAgency.financials.cap <= 0) throw new Error('Offseason UI is not backed by persisted next-season financials');
  const firstDate = await js<string>(`(document.body.textContent.match(/Moved 1 day to ([0-9]{4}-[0-9]{2}-[0-9]{2})/) ?? [])[1] ?? ''`);
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(firstDate)) throw new Error('The first offseason advance did not report its new date');
  // The result line appears before the transition settles; the button reads 'Advancing…' (disabled) until then, so a click now would be a no-op.
  await waitFor(`!![...document.querySelectorAll('button')].find((b) => b.textContent === 'Advance one day' && !b.disabled)`, 'the enabled Advance one day button');
  await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Advance one day')?.click()`);
  await waitFor(`(document.body.textContent.match(/Moved 1 day to ([0-9]{4}-[0-9]{2}-[0-9]{2})/) ?? [])[1] > ${JSON.stringify(firstDate)} && !![...document.querySelectorAll('button')].find((b) => b.textContent === 'Advance one day')`, 'consecutive offseason days after an early Finals');
  const projectedRights = await (await fetch(`${running.apiUrl}/api/draft/rights`)).json() as { rights: { playerId: string; signBlockedReason: string | null; terms: { projected: boolean; gameScale: boolean; salaries: number[] } | null }[] };
  const projectedMine = projectedRights.rights.find((r) => r.playerId === mine.playerId);
  if (!projectedMine?.terms?.projected || !projectedMine.terms.gameScale || projectedMine.terms.salaries.length !== 4) throw new Error(`Draft and offseason did not share the persisted GAME rookie scale: ${JSON.stringify(projectedMine)}`);
  checked.push('offseason:projection-shared');
  await waitFor(`!!document.getElementById('decision-center')`, 'the offseason Decision Center');
  if (!await js<boolean>(`document.getElementById('decision-center').textContent.includes(${JSON.stringify(choice)})`)) throw new Error('Decision Center omitted the retained user prospect');
  checked.push('offseason:decision-center');
  const scenarioSave = join(app.getPath('userData'), 'saves', `${franchise.name}.sqlite`);
  const scenarioBytes = readFileSync(scenarioSave);
  await win.loadURL(`${running.webUrl}/offseason/cap-plan`);
  await waitFor(`!![...document.querySelectorAll('button')].find(b=>b.textContent==='Calculate scenario'&&!b.disabled)`, 'the cap-space worksheet');
  await js(`(()=>{const label=[...document.querySelectorAll('label')].find(l=>l.textContent.includes(${JSON.stringify(choice)})&&l.querySelector('input[type="checkbox"]'));if(!label)throw new Error('Worksheet omitted retained rights');label.querySelector('input').click()})()`);
  await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='Calculate scenario')?.click()`);
  try {
    await waitFor(`document.querySelector('[aria-labelledby="cap-plan-results"] [role="status"]')?.textContent.includes('Scenario calculated; no decisions saved')`, 'the read-only cap scenario');
  } catch (error) {
    throw new Error(`${String(error)}; worksheet: ${await js<string>(`JSON.stringify({statuses:[...document.querySelectorAll('[role="status"], [role="alert"]')].map(e=>e.textContent),button:[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Calculat'))?.outerHTML,checked:[...document.querySelectorAll('input[type="checkbox"]')].map(e=>e.checked)})`)}`);
  }
  if (!readFileSync(scenarioSave).equals(scenarioBytes)) throw new Error('Cap worksheet changed the live disposable save');
  const rightsAfterPlan = await (await fetch(`${running.apiUrl}/api/draft/rights`)).json() as typeof rightsBefore;
  if (rightsAfterPlan.rights.find(r=>r.playerId===mine.playerId)?.status !== 'RETAINED') throw new Error('Cap scenario renounced actual draft rights');
  checked.push('offseason:cap-plan-read-only');
  win.setSize(960, 960);
  await js('document.fonts.ready.then(() => true)');
  if (await js<boolean>('document.documentElement.scrollWidth > document.documentElement.clientWidth')) throw new Error('Cap worksheet overflows the minimum supported desktop viewport');
  writeFileSync(join(app.getPath('userData'), 'cap-plan.png'), (await win.webContents.capturePage()).toPNG());
  checked.push('offseason:cap-plan-responsive');
  win.setSize(1440, 960);
  await win.loadURL(`${running.webUrl}/offseason`);
  await waitFor(`!!document.getElementById('decision-center')`, 'the Decision Center after scenario');
  if (process.env.NBA_DESKTOP_DRAFT_RIGHTS_SMOKE === '1') {
    await win.loadURL(`${running.webUrl}/draft/room`);
    await waitFor(`!!${rightsRow}`, 'the retained prospect reserve');
    await checkReserveActions();
    await win.loadURL(`${running.webUrl}/offseason`);
    await waitFor(`!!document.querySelector('section[aria-labelledby="offseason-calendar"]')`, 'the offseason after rights renunciation');
  }
  // Graphite UI at both supported desktop widths; capture artifacts alongside the disposable report.
  for (const width of [1440, 960]) {
    win.setSize(width, 960);
    await waitFor(`document.documentElement.clientWidth <= ${width}`, 'the resized offseason page');
    if (await js<boolean>('document.documentElement.scrollWidth > document.documentElement.clientWidth')) throw new Error(`Offseason overflows at ${width}: ${await js<string>(`[...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).slice(-3).map((e) => e.tagName + '.' + String(e.className).slice(0, 60) + ' ' + Math.round(e.getBoundingClientRect().right)).join(' | ')`)}`);
    if (width === 1440) writeFileSync(join(app.getPath('userData'), 'offseason.png'), (await win.webContents.capturePage()).toPNG());
  }
  checked.push('offseason:responsive');
  // Bundled real media: the team crest in the top bar must load from the packaged public folder.
  await win.loadURL(`${running.webUrl}/teams/BOS`);
  let media = 0;
  for (let i = 0; i < 25 && !media; i++) {
    await new Promise((r) => setTimeout(r, 100));
    media = await win.webContents.executeJavaScript(`[...document.images].filter((img) => img.src.includes('/media/') && img.complete && img.naturalWidth > 0).length`);
  }
  if (!media) throw new Error('No bundled player or team media rendered');
  checked.push(`media:${media}`);
  const access: { require: string; process: string } = await win.webContents.executeJavaScript('({require: typeof require, process: typeof process})');
  if (access.require !== 'undefined' || access.process !== 'undefined') throw new Error('Renderer unexpectedly has Node access');
  writeFileSync(reportPath, JSON.stringify({ pages: checked, apiUrl: running.apiUrl, webUrl: running.webUrl, pids: running.pids, savePath: join(app.getPath('userData'), 'saves', `${franchise.name}.sqlite`), rendererAccess: access }, null, 2));
  app.quit();
}
