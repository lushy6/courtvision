"""Failure-path browser checks. Requires an EMPTY disposable save host and its exact save directory."""
import argparse
import json
import re
from pathlib import Path
from urllib.request import Request, urlopen
from playwright.sync_api import expect, sync_playwright

expect.set_options(timeout=15000)

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--web-url', required=True)
parser.add_argument('--api-url', required=True)
parser.add_argument('--saves-dir', required=True)
args = parser.parse_args()
directory = Path(args.saves_dir).resolve()


def api(path, method='GET', body=None):
    request = Request(args.api_url + '/api' + path, method=method,
                      data=json.dumps(body).encode() if body is not None else None,
                      headers={'Content-Type': 'application/json'} if body is not None else {})
    with urlopen(request) as response:
        return json.load(response)


assert api('/saves') == [] and not list(directory.glob('*.sqlite')), 'Refusing to touch existing saves.'
save = api('/saves', 'POST', {'displayName': 'Recovery Fixture', 'teamId': 'BOS', 'startOption': 'opening-night', 'seed': 7})
assert save['name'] == 'recovery-fixture'
snapshot = api('/session/save', 'POST')
copy = api('/saves/recovery-fixture/duplicate', 'POST')
api('/session/unload', 'POST')
# Only files created above in the empty disposable host are modified.
(directory / 'recovery-fixture.sqlite').write_bytes(b'corrupt fixture')
assert next(s for s in api('/saves') if s['name'] == save['name'])['error']
failures = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page()
    page.goto(args.web_url + '/menu')
    page.wait_for_load_state('networkidle')
    if not page.get_by_role('button', name=re.compile('^Continue')).is_enabled():
        failures.append('Continue selects the unreadable last save instead of an available healthy franchise.')
    page.goto(args.web_url + '/menu/load')
    broken = page.get_by_role('article', name='recovery-fixture', exact=True)
    expect(broken).to_be_visible()
    restore = broken.get_by_role('button', name='Restore points (1)')
    if not restore.is_enabled():
        failures.append('Restore points are disabled for an unreadable franchise, preventing recovery.')
    else:
        restore.click()
        broken.get_by_role('button', name='Restore', exact=True).click()
        broken.get_by_role('button', name='Confirm restore', exact=True).click()
        expect(page.get_by_role('article', name='Recovery Fixture', exact=True)).to_be_visible()
        assert not next(s for s in api('/saves') if s['name'] == save['name']).get('error')

    # A hold must not continue deleting in the background after the app loses focus.
    copied = page.get_by_role('article', name='Recovery Fixture (copy)', exact=True)
    delete = copied.get_by_role('button', name='Hold to delete franchise for two seconds')
    delete.focus()
    page.keyboard.down('Space')
    page.wait_for_timeout(150)
    page.evaluate('window.dispatchEvent(new Event("blur"))')
    page.wait_for_timeout(2200)
    page.keyboard.up('Space')
    if copied.count() == 0:
        failures.append('A pending delete hold completes after the app loses focus.')

    preferences = browser.new_context()
    preferences.add_init_script("localStorage.setItem('nba:display', JSON.stringify({density:'invalid',photos:null,motion:42}))")
    settings = preferences.new_page()
    settings.goto(args.web_url + '/menu/settings')
    settings.wait_for_load_state('networkidle')
    if settings.locator('html').get_attribute('data-density') != 'comfortable':
        failures.append('Malformed stored display preferences are accepted instead of falling back to defaults.')
    if settings.locator('html').get_attribute('data-motion') != 'system':
        failures.append('Malformed motion preference leaves the display controls in an invalid state.')
    if not settings.get_by_label('Player photos', exact=True).is_checked():
        failures.append('Malformed photo preference disables photos instead of using the default.')
    preferences.close()

    blocked = browser.new_context()
    blocked.add_init_script("Storage.prototype.setItem = function() { throw new Error('Storage disabled for test'); }")
    settings = blocked.new_page()
    settings.goto(args.web_url + '/menu/settings')
    settings.get_by_label('Density', exact=True).select_option('compact')
    expect(settings.locator('html')).to_have_attribute('data-density', 'compact')
    settings.get_by_label('Motion', exact=True).select_option('reduced')
    expect(settings.locator('html')).to_have_attribute('data-motion', 'reduced')
    blocked.close()
    browser.close()

assert not failures, '\n'.join(failures)
print('Recovery browser smoke passed: healthy Continue fallback, corrupt-save restoration, cancelled background deletion, malformed preferences and blocked storage.')
