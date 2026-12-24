"""Real-browser menu checks. Requires Playwright and an empty, disposable save host.

Start the host with SAVES_DIR pointing to a temporary folder, point the web server's
NBA_API_URL at that host, then run with --web-url and --api-url. Never uses player saves.
"""
import argparse
import json
import re
from pathlib import Path
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

# Cold league setup can take several seconds while the engine suite is running concurrently.
expect.set_options(timeout=15000)

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--web-url', required=True)
parser.add_argument('--api-url', required=True)
parser.add_argument('--artifacts', default='artifacts/menu-smoke')
args = parser.parse_args()
artifacts = Path(args.artifacts)
artifacts.mkdir(parents=True, exist_ok=True)


def api(path):
    with urlopen(args.api_url + '/api' + path) as response:
        return json.load(response)


assert api('/saves') == [], 'Use an EMPTY disposable save host; refusing to touch existing franchises.'
errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1440, 'height': 1000})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(args.web_url + '/menu')
    page.wait_for_load_state('networkidle')
    expect(page.get_by_role('button', name=re.compile('^Continue'))).to_be_disabled()
    expect(page.get_by_role('link', name='New franchise')).to_be_focused()
    expect(page.get_by_text('Front Office Task Hub', exact=True)).to_have_count(0)
    page.screenshot(path=str(artifacts / 'title.png'), full_page=True)
    page.keyboard.press('ArrowDown')
    expect(page.get_by_role('link', name='Settings')).to_be_focused()
    page.keyboard.press('Enter')
    expect(page.get_by_role('heading', name='Settings', exact=True)).to_be_visible()
    expect(page.get_by_role('button', name='Save gameplay settings')).to_be_disabled()
    page.get_by_label('Density', exact=True).select_option('compact')
    page.get_by_label('Motion', exact=True).select_option('reduced')
    page.get_by_label('Player photos', exact=True).uncheck()
    expect(page.locator('html')).to_have_attribute('data-density', 'compact')
    expect(page.locator('html')).to_have_attribute('data-motion', 'reduced')
    page.reload()
    expect(page.get_by_label('Density', exact=True)).to_have_value('compact')
    page.get_by_label('Density', exact=True).select_option('comfortable')
    page.get_by_label('Motion', exact=True).select_option('system')
    page.get_by_label('Player photos', exact=True).check()
    page.get_by_role('link', name='Back', exact=True).click()
    page.get_by_role('link', name='New franchise').click()
    expect(page.get_by_role('heading', name='New franchise', exact=True)).to_be_visible()
    expect(page.locator('button[aria-pressed]')).to_have_count(33)
    page.get_by_role('button', name='Western', exact=True).click()
    expect(page.locator('button[aria-pressed]')).to_have_count(18)
    page.get_by_role('button', name='All teams', exact=True).click()
    page.get_by_role('button').filter(has_text='Boston').click()
    page.screenshot(path=str(artifacts / 'team-selection.png'), full_page=True)
    page.get_by_role('button', name='Next: franchise setup').click()
    page.get_by_label('Player progression', exact=False).fill('1.25')
    page.get_by_role('button', name='Start franchise', exact=True).click()
    expect(page.get_by_role('heading', name='Eastern Conference Overview')).to_be_visible(timeout=30000)
    assert api('/game-settings')['game']['progressionRate'] == 1.25
    assert api('/league')['userTeamId'] == 'BOS'
    page.keyboard.press('Escape')
    pause = page.get_by_role('dialog', name='Paused')
    expect(pause).to_be_visible()
    expect(pause.get_by_role('button', name='Resume')).to_be_focused()
    page.keyboard.press('Shift+Tab')
    expect(pause.get_by_role('button', name='Main menu', exact=True)).to_be_focused()
    page.keyboard.press('Tab')
    expect(pause.get_by_role('button', name='Resume')).to_be_focused()
    pause.get_by_role('button', name='Save game', exact=True).click()
    expect(pause).not_to_be_visible()
    expect(page.get_by_text('Game saved', exact=True)).to_be_visible()
    save = api('/saves')[0]
    assert save['restorePoints'] == 1
    page.keyboard.press('Control+k')
    palette = page.get_by_role('dialog', name='Go to')
    expect(palette).to_be_visible()
    search = palette.get_by_role('combobox')
    search.fill('Ashvale')
    expect(palette.get_by_role('option').filter(has_text='Ashvale').first).to_be_visible()
    expect(search).to_have_value('Ashvale')
    page.screenshot(path=str(artifacts / 'command-palette.png'), full_page=True)
    page.keyboard.press('Enter')
    expect(page.get_by_role('heading', name='Pax Ashvale', exact=False)).to_be_visible()
    # Draft lottery is reachable from Ctrl+K and from the graphite top navigation.
    page.keyboard.press('Control+k')
    palette = page.get_by_role('dialog', name='Go to')
    expect(palette.get_by_role('option').filter(has_text='Draft lottery')).to_be_visible()
    palette.get_by_role('combobox').fill('lottery')
    page.keyboard.press('Enter')
    expect(page.get_by_role('heading', name='Draft lottery', exact=True)).to_be_visible()
    expect(page.get_by_role('heading', name='Waiting for the playoff field')).to_be_visible()
    # Season-end screens sit in the top-nav Offseason disclosure; it marks the current screen inside.
    nav = page.get_by_role('navigation', name='Screens')
    offseason_menu = nav.get_by_role('button', name='Offseason')
    expect(offseason_menu).to_have_attribute('aria-current', 'true')
    offseason_menu.click()
    lottery_link = nav.get_by_role('link', name='Draft lottery')
    expect(lottery_link).to_have_attribute('aria-current', 'page')
    expect(nav.get_by_role('link', name='Draft room')).to_be_visible()
    page.keyboard.press('Escape')
    expect(offseason_menu).to_have_attribute('aria-expanded', 'false')
    expect(offseason_menu).to_be_focused()
    page.screenshot(path=str(artifacts / 'draft-lottery.png'), full_page=True)
    page.goto(args.web_url + '/settings')
    expect(page.get_by_role('heading', name='Settings', exact=True)).to_be_visible()
    page.get_by_label('Player progression', exact=False).fill('1.5')
    page.get_by_label('Restore points to keep', exact=False).fill('3')
    page.get_by_role('button', name='Save gameplay settings').click()
    expect(page.get_by_role('status').filter(has_text='Gameplay settings saved.')).to_be_visible()
    assert api('/game-settings')['game'] == {'progressionRate': 1.5, 'restorePoints': 3}
    page.goto(args.web_url + '/menu/load')
    card = page.get_by_role('article', name='Boston Harbors', exact=True)
    expect(card).to_be_visible()
    card.get_by_role('button', name='Rename', exact=True).click()
    card.get_by_label('Franchise name', exact=True).fill('Renamed Harbors')
    card.get_by_role('button', name='Save name', exact=True).click()
    card = page.get_by_role('article', name='Renamed Harbors', exact=True)
    expect(card).to_be_visible()
    card.get_by_role('button', name='Duplicate', exact=True).click()
    copy = page.get_by_role('article', name='Renamed Harbors (copy)', exact=True)
    expect(copy).to_be_visible()
    delete = copy.get_by_role('button', name='Hold to delete franchise for two seconds')
    delete.click()
    expect(copy).to_be_visible()
    delete.focus()
    page.keyboard.down('Space')
    page.wait_for_timeout(400)
    page.keyboard.up('Space')
    expect(copy).to_be_visible()
    delete.focus()
    page.keyboard.down('Space')
    expect(copy).not_to_be_visible(timeout=10000)
    page.keyboard.up('Space')
    card.get_by_role('button', name='Restore points (1)').click()
    card.get_by_role('button', name='Restore', exact=True).click()
    expect(card.get_by_role('button', name='Confirm restore', exact=True)).to_be_visible()
    page.screenshot(path=str(artifacts / 'save-manager.png'), full_page=True)
    card.get_by_role('button', name='Confirm restore', exact=True).click()
    # Restore returns the snapshot's original name and gameplay settings.
    card = page.get_by_role('article', name='Boston Harbors', exact=True)
    expect(card).to_be_visible()
    assert api('/game-settings')['game']['progressionRate'] == 1.25
    card.get_by_role('button', name='Load franchise', exact=True).click()
    expect(page.get_by_role('heading', name='Eastern Conference Overview')).to_be_visible()
    page.goto(args.web_url + '/menu')
    page.get_by_role('button', name=re.compile('^Continue')).click()
    expect(page.get_by_role('heading', name='Eastern Conference Overview')).to_be_visible()
    page.set_viewport_size({'width': 390, 'height': 844})
    page.goto(args.web_url + '/menu/new')
    expect(page.get_by_role('heading', name='New franchise', exact=True)).to_be_visible()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Mobile screen overflows horizontally'
    page.screenshot(path=str(artifacts / 'team-selection-mobile.png'), full_page=True)
    browser.close()

assert not errors, '\n'.join(errors)
print('Menu browser smoke passed: fresh launch, keyboard navigation, 30 teams, franchise creation, settings, pause/save, palette, draft lottery navigation, rename, duplicate, hold cancellation/delete, restore, load, Continue and mobile layout.')
