import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { BackupItemDto } from '../../lib/franchise-actions';
import { SavesBackupsView, type DamagedSave, type SavesBackupsViewProps } from './saves-backups';

vi.mock('../../lib/franchise-actions', () => ({ createBackupAction: vi.fn(), listBackupsAction: vi.fn(), restoreSaveAction: vi.fn() }));

const render = (props: Partial<SavesBackupsViewProps>) =>
  renderToStaticMarkup(createElement(SavesBackupsView, { saveName: 'celtics', franchiseName: 'Boston Harbors', backups: [], ...props }));
/** The opening tag of the first <button> whose text or aria-label matches. */
const buttonTag = (html: string, text: string) => {
  const m = [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].find(([, attrs, body]) => body === text || attrs!.includes(`aria-label="${text}"`));
  if (!m) throw new Error(`no button "${text}" in ${html}`);
  return m[1]!;
};
const isDisabled = (html: string, text: string) => /\sdisabled=""/.test(buttonTag(html, text));
const region = (html: string, role: 'status' | 'alert') => html.match(new RegExp(`<p role="${role}"[^>]*>([^<]*)</p>`))?.[1];

const backup = (over: Partial<BackupItemDto>): BackupItemDto => ({
  id: '2026-11-07T12-00-00-000Z', saveName: 'celtics', schemaVersion: 2, engineVersion: 'node', datasetSha256: '7d5f',
  appVersion: '0.0.0', createdAt: '2026-11-07T12:00:00.000Z', backupSha256: 'ab', sizeBytes: 2_621_440, verified: true, ...over,
});

describe('Saves and backups settings section', () => {
  it('with no franchise loaded: backup/export disabled, import still available, labelled controls, empty live regions', () => {
    const html = render({ saveName: null, franchiseName: null });
    expect(html).toContain('Saves and backups');
    expect(html).toContain('aria-labelledby="saves-backups-heading"');
    expect(html).toContain('Load a franchise to back it up or export it.');
    expect(html).toContain('No franchise loaded.');
    for (const b of ['Back up now', 'Export save', 'Refresh list', 'Import save']) expect(isDisabled(html, b)).toBe(true);
    expect(html).toMatch(/<label for="import-package"[^>]*>Save package<\/label>/);
    expect(html).toMatch(/<input id="import-package" type="file"/);
    expect(html).toMatch(/<label for="import-name"[^>]*>New save name<\/label>/);
    expect(html).toMatch(/<input id="import-name" type="text"[^>]*aria-describedby="import-name-help"/);
    // Live regions are mounted (empty) before anything happens, so later messages are announced.
    expect(region(html, 'status')).toBe('');
    expect(region(html, 'alert')).toBe('');
    expect(html).toContain('aria-live="polite"');
  });

  it('lists backups with time, size, schema and verification; only verified ones can be restored', () => {
    const html = render({
      backups: [
        backup({}),
        backup({ id: 'old', createdAt: '2026-11-06T09:30:00.000Z', sizeBytes: 4096, verified: false, verifyError: 'Hash mismatch' }),
      ],
    });
    expect(html).toContain('Boston Harbors: back up, restore or export');
    expect(html).toContain('2026-11-07 12:00 UTC');
    expect(html).toContain('Schema v2 · 2.5 MB');
    expect(html).toContain('Verified');
    expect(html).toContain('Failed verification: Hash mismatch');
    expect(html).toContain('4 KB');
    expect(isDisabled(html, 'Back up now')).toBe(false);
    expect(isDisabled(html, 'Export save')).toBe(false);
    expect(isDisabled(html, 'Restore backup from 2026-11-07 12:00 UTC')).toBe(false);
    expect(isDisabled(html, 'Restore backup from 2026-11-06 09:30 UTC')).toBe(true);
    expect(html).not.toContain('Confirm restore');
  });

  it('shows an empty-list message for a loaded franchise without backups', () => {
    expect(render({})).toContain('No backups yet for this franchise.');
  });

  it('asks for confirmation before restoring, only on the chosen backup', () => {
    const html = render({ backups: [backup({}), backup({ id: 'b2', createdAt: '2026-11-05T08:00:00.000Z' })], confirming: '2026-11-07T12-00-00-000Z' });
    expect(html.match(/Confirm restore/g)).toHaveLength(1);
    expect(buttonTag(html, 'Confirm restore')).toContain('aria-label="Confirm: Restore backup from 2026-11-07 12:00 UTC"');
    expect(isDisabled(html, 'Cancel')).toBe(false);
    expect(isDisabled(html, 'Restore backup from 2026-11-05 08:00 UTC')).toBe(false);
  });

  it('while busy: every action is disabled and the section is marked busy', () => {
    const html = render({ backups: [backup({})], busy: true, importName: 'copy', importFileName: 'x.nbaexport' });
    expect(html).toContain('aria-busy="true"');
    for (const b of ['Working…', 'Export save', 'Refresh list', 'Restore backup from 2026-11-07 12:00 UTC', 'Import save']) expect(isDisabled(html, b)).toBe(true);
  });

  it('announces success in the status region and failures in the alert region', () => {
    const ok = render({ notice: { kind: 'status', text: 'Backup created and verified.' } });
    expect(region(ok, 'status')).toBe('Backup created and verified.');
    expect(region(ok, 'alert')).toBe('');
    const bad = render({ notice: { kind: 'error', text: 'A save named &quot;celtics&quot; already exists' } });
    expect(region(bad, 'alert')).toContain('already exists');
    expect(region(bad, 'status')).toBe('');
  });

  it('offers recovery for damaged saves: restore when a verified backup exists, never for a too-new save', () => {
    const damaged: DamagedSave[] = [
      { name: 'broken', displayName: 'Broken', errorCode: 'CORRUPT_SAVE', error: 'This franchise file is damaged.', availableBackup: { id: 'b', createdAt: '2026-11-04T10:00:00.000Z', schemaVersion: 2 } },
      { name: 'lost', displayName: 'Lost', errorCode: 'CORRUPT_SAVE', error: 'This franchise file is damaged.', availableBackup: null },
      { name: 'future', displayName: 'Future', errorCode: 'SAVE_TOO_NEW', error: 'This franchise was saved by a newer version of the game.', availableBackup: null },
    ];
    const html = render({ saveName: null, damaged });
    expect(html).toContain('Needs attention');
    expect(html).toContain('aria-label="Saves that could not be opened"');
    expect(html).toContain('Newest verified backup: 2026-11-04 10:00 UTC.');
    expect(isDisabled(html, 'Restore Broken from the backup of 2026-11-04 10:00 UTC')).toBe(false);
    expect(html).toContain('No verified backup exists for this save.');
    expect(html).toContain('saved by a newer version');
    expect(html).not.toMatch(/Restore (Lost|Future)/);
    expect(render({ damaged: [damaged[0]!], confirming: 'damaged:broken' })).toContain('aria-label="Confirm: Restore Broken from the backup of 2026-11-04 10:00 UTC"');
  });

  it('import needs a package and a valid new name', () => {
    expect(isDisabled(render({ importName: 'copy' }), 'Import save')).toBe(true); // no file
    const invalid = render({ importName: 'Bad Name', importFileName: 'pkg.nbaexport' });
    expect(isDisabled(invalid, 'Import save')).toBe(true);
    expect(invalid).toContain('aria-invalid="true"');
    const ready = render({ importName: 'celtics-copy', importFileName: 'pkg.nbaexport' });
    expect(isDisabled(ready, 'Import save')).toBe(false);
    expect(ready).toContain('Selected: pkg.nbaexport');
    expect(ready).not.toContain('aria-invalid');
    expect(buttonTag(ready, 'Import save')).toContain('type="submit"');
  });
});
