"""Trade UI interaction checks against trade-smoke-fixture.ts, never a real save host.

Run fixture with npx tsx apps/web/scripts/trade-smoke-fixture.ts; point a dedicated
Next server at it with NBA_API_URL=http://127.0.0.1:4017 npm run dev -w @nba/web.
"""
import argparse
import json
from pathlib import Path
from urllib.request import Request, urlopen
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--web-url', required=True)
parser.add_argument('--api-url', required=True)
parser.add_argument('--artifacts', default='artifacts/trade-ui-smoke')
args = parser.parse_args()
out = Path(args.artifacts)
out.mkdir(parents=True, exist_ok=True)
expect.set_options(timeout=20000)

def api(path, post=False):
    req = Request(args.api_url + '/api' + path, data=b'{}' if post else None, headers={'Content-Type': 'application/json'})
    with urlopen(req) as response:
        return json.load(response)

assert api('/league')['saveName'] == 'Synthetic trade smoke', 'Requires the synthetic in-memory fixture.'
assert api('/transactions') == {'ledger': [], 'trades': [], 'assets': []}
errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1440, 'height': 1000})
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(args.web_url + '/trades')
    expect(page.get_by_role('heading', name='Trades & transactions')).to_be_visible()
    expect(page.get_by_text('Trade execution is currently unavailable in all real saves.', exact=False)).to_be_visible()
    validate = page.get_by_role('button', name='Validate proposal', exact=True)
    expect(validate).to_be_disabled()
    pick = page.get_by_label('2028 round 2', exact=False)
    pick.check()
    validate.click()
    expect(page.get_by_text('PICK_SOURCE_REQUIRED', exact=True)).to_be_visible()
    expect(page.get_by_role('button', name='Confirm and commit trade')).to_have_count(0)
    pick.uncheck()
    page.get_by_label('Alpha Player', exact=False).first.check()
    page.get_by_label('Beta Player', exact=False).first.check()
    validate.click()
    expect(page.get_by_text('PLAYER_CONSENT_REQUIRED', exact=True)).to_be_visible()
    expect(page.get_by_role('button', name='Confirm and commit trade')).to_have_count(0)
    assert api('/transactions')['ledger'] == []
    expect(page.get_by_text('This player requires authoritative consent; that workflow is unavailable.', exact=False)).to_be_visible()
    expect(page.get_by_label('Consent obtained', exact=False)).to_have_count(0)
    page.get_by_label('Alpha Player', exact=False).first.uncheck()
    page.get_by_label('Gamma Player', exact=False).first.check()
    expect(page.get_by_role('heading', name='2. Server validation')).to_have_count(0)
    validate.click()
    expect(page.get_by_text('COUNTERPARTY_ACCEPTANCE_UNAVAILABLE', exact=True)).to_be_visible()
    expect(page.get_by_role('button', name='Confirm and commit trade')).to_have_count(0)
    cash = page.get_by_label('Cash from A to B (USD)', exact=True)
    for invalid in ['-5', '1.5', '0', '9007199254740992', '1e3']:
        cash.fill(invalid)
        expect(cash).to_have_attribute('aria-invalid', 'true')
        expect(validate).to_be_disabled()
    cash.fill('100')
    expect(cash).to_have_attribute('aria-invalid', 'false')
    expect(validate).to_be_enabled()
    # Explicit synthetic transport preview for exercising otherwise gated UI recovery.
    # All real commits still encounter the production acceptance blocker.
    api('/test/transport-preview', post=True)
    validate.click()
    expect(page.get_by_text('Ready to commit', exact=True)).to_be_visible()
    page.evaluate('() => { window.__tradeUuid = crypto.randomUUID.bind(crypto); crypto.randomUUID = () => { throw new Error("synthetic UUID failure") }; }')
    page.get_by_role('button', name='Confirm and commit trade').click()
    expect(page.locator('.lottery-copy[role=alert]')).to_contain_text('CLIENT_COMMAND_ERROR')
    expect(validate).to_be_enabled()
    expect(page.get_by_label('First team', exact=True)).to_be_enabled()
    assert api('/test/requests') == []
    page.evaluate('() => { crypto.randomUUID = window.__tradeUuid; }')
    api('/test/fail-commit', post=True)
    page.get_by_role('button', name='Confirm and commit trade').click()
    expect(page.locator('.lottery-copy[role=alert]')).to_contain_text('Synthetic uncertain response')
    expect(cash).to_be_disabled()
    expect(validate).to_be_disabled()
    expect(page.get_by_label('First team', exact=True)).to_be_disabled()
    expect(page.get_by_label('Second team', exact=True)).to_be_disabled()
    expect(page.get_by_role('button', name='Load teams / refresh assets')).to_be_disabled()
    page.get_by_role('button', name='Retry same commit').click()
    expect(page.locator('.lottery-copy[role=alert]')).to_contain_text('COUNTERPARTY_ACCEPTANCE_UNAVAILABLE')
    expect(page.get_by_label('First team', exact=True)).to_be_enabled()
    requests = api('/test/requests')
    assert len(requests) == 2 and requests[0] == requests[1], 'Retry changed pending command identity'
    assert api('/transactions') == {'ledger': [], 'trades': [], 'assets': []}
    assert page.locator('[aria-live] [role=alert], [aria-live] [role=status]').count() == 0
    page.screenshot(path=str(out / 'desktop.png'), full_page=True)
    page.reload()
    expect(page.get_by_text('No transactions recorded in this save.', exact=True)).to_be_visible()
    page.set_viewport_size({'width': 390, 'height': 844})
    expect(page.get_by_role('heading', name='Trades & transactions')).to_be_visible()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Document overflows mobile viewport'
    assert page.locator('.trade-columns').evaluate('(e) => getComputedStyle(e).gridTemplateColumns.split(" ").length') == 1
    # Verify keyboard selection on an enabled native asset checkbox.
    box = page.locator('.trade-fields input[type=checkbox]').first
    box.focus()
    expect(box).to_be_focused()
    page.keyboard.press('Space')
    expect(box).to_be_checked()
    page.screenshot(path=str(out / 'mobile.png'), full_page=True)
    # Synthetic evidence only: exercises production code, never a real-data franchise save.
    api('/test/trusted-evidence', post=True)
    page.set_viewport_size({'width': 1440, 'height': 1000})
    page.reload()
    page.get_by_label('Gamma Player', exact=False).first.check()
    page.get_by_label('Beta Player', exact=False).first.check()
    page.get_by_role('button', name='Validate proposal', exact=True).click()
    expect(page.get_by_role('heading', name='Counterparty valuation (provisional)')).to_be_visible()
    expect(page.get_by_text('Ready to commit', exact=True)).to_be_visible()
    page.screenshot(path=str(out / 'synthetic-valuation.png'), full_page=True)
    page.get_by_role('button', name='Confirm and commit trade').click()
    expect(page.get_by_text('No transactions recorded in this save.', exact=True)).to_have_count(0)
    assert len(api('/transactions')['trades']) == 1
    assert len(api('/transactions')['ledger']) == 2
    page.reload()
    page.get_by_role('region', name='Transaction history', exact=True).locator('details summary').click()
    expect(page.get_by_text('A \u2192 B: PLAYER g', exact=False)).to_be_visible()
    assert len(api('/transactions')['trades']) == 1
    page.screenshot(path=str(out / 'trusted-commit.png'), full_page=True)
    assert not errors, errors
    browser.close()
print('Trade browser smoke passed: all-real-saves unavailable copy, acceptance/pick/consent gates, invalid cash, UUID recovery, exact-key retry, mobile/keyboard checks, then synthetic-evidence valuation/commit/history/reload through production code with one trade and two ledger rows; no real-data commit claim.')
