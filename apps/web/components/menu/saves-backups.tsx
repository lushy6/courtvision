'use client';

import type { SaveSummary } from '@nba/server';
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import type { BackupItemDto } from '../../lib/franchise-actions';
import { createBackupAction, listBackupsAction, restoreSaveAction } from '../../lib/franchise-actions';
import { button, control, primary } from './gameplay-controls';

/** The parts of a save summary this section needs to offer recovery. */
export type DamagedSave = Pick<SaveSummary, 'name' | 'displayName' | 'error' | 'errorCode' | 'availableBackup'>;
export type Notice = { kind: 'status' | 'error'; text: string } | null;

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** Locale- and timezone-independent, so server and client render the same text. */
export const backupTime = (iso: string) => iso.slice(0, 16).replace('T', ' ') + ' UTC';
const sizeLabel = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

export interface SavesBackupsViewProps {
  saveName: string | null;
  franchiseName?: string | null | undefined;
  backups: BackupItemDto[];
  /** Saves that failed their open-time check, from the save list. */
  damaged?: DamagedSave[] | undefined;
  busy?: boolean | undefined;
  notice?: Notice | undefined;
  /** Backup id (or `damaged:<save>`) awaiting a second, confirming press. */
  confirming?: string | null | undefined;
  importName?: string | undefined;
  importFileName?: string | null | undefined;
  /** Changing it clears the (uncontrolled) file input after an import. */
  importKey?: number | undefined;
  onBackup?: () => void;
  onRefresh?: () => void;
  onRestore?: (backupId: string) => void;
  onRestoreDamaged?: (saveName: string) => void;
  onConfirm?: (key: string | null) => void;
  onImportName?: (name: string) => void;
  onImportFile?: (file: File | null) => void;
  onImport?: () => void;
  onExport?: () => void;
}

/** Stateless view: every state the section can be in is a prop, so each one renders deterministically. */
export function SavesBackupsView(p: SavesBackupsViewProps) {
  const { saveName, backups, busy = false, notice = null, confirming = null, damaged = [], importName = '', importFileName = null } = p;
  const nameOk = NAME.test(importName);
  const restoreRow = (key: string, label: string, onYes: () => void, enabled: boolean): ReactNode =>
    confirming === key
      ? <span className="flex gap-2">
          <button type="button" className={primary} disabled={busy} onClick={onYes} aria-label={`Confirm: ${label}`}>Confirm restore</button>
          <button type="button" className={button} disabled={busy} onClick={() => p.onConfirm?.(null)}>Cancel</button>
        </span>
      : <button type="button" className={button} disabled={!enabled || busy} onClick={() => p.onConfirm?.(key)} aria-label={label}>Restore</button>;

  return (
    <section className="glass rounded-[var(--radius-panel)] p-5 lg:col-span-2" aria-labelledby="saves-backups-heading" aria-busy={busy || undefined}>
      <h2 id="saves-backups-heading" className="font-display text-2xl uppercase text-fg">Saves and backups</h2>
      <p className="mt-1 mb-4 text-xs text-muted">
        {saveName
          ? `${p.franchiseName || saveName}: back up, restore or export this franchise. Restoring always asks first and keeps a copy of what it replaces.`
          : 'Load a franchise to back it up or export it. You can import a save package at any time.'}
      </p>

      {/* Live regions stay mounted so screen readers announce each new message. */}
      <p role="status" aria-live="polite" className={notice?.kind === 'status' ? 'mt-2 text-sm text-soft' : 'sr-only'}>{notice?.kind === 'status' ? notice.text : ''}</p>
      <p role="alert" className={notice?.kind === 'error' ? 'mt-2 text-sm text-brick' : 'sr-only'}>{notice?.kind === 'error' ? notice.text : ''}</p>

      {damaged.length > 0 && (
        <div className="mt-4 rounded-lg border border-brick/50 p-4">
          <h3 className="font-display text-lg uppercase text-fg">Needs attention</h3>
          <ul className="mt-3 space-y-3" aria-label="Saves that could not be opened">
            {damaged.map((s) => (
              <li key={s.name} className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <div>
                  <div className="text-fg">{s.displayName}</div>
                  <div className="text-xs text-muted">
                    {s.error}{' '}
                    {s.errorCode === 'SAVE_TOO_NEW' ? ''
                      : s.availableBackup ? `Newest verified backup: ${backupTime(s.availableBackup.createdAt)}.`
                        : 'No verified backup exists for this save.'}
                  </div>
                </div>
                {s.errorCode !== 'SAVE_TOO_NEW' && s.availableBackup
                  ? restoreRow(`damaged:${s.name}`, `Restore ${s.displayName} from the backup of ${backupTime(s.availableBackup.createdAt)}`, () => p.onRestoreDamaged?.(s.name), true)
                  : null}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-4 grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
        <div className="space-y-5">
          <div className="flex flex-wrap gap-3">
            <button type="button" className={button} disabled={!saveName || busy} onClick={p.onBackup}>{busy ? 'Working…' : 'Back up now'}</button>
            <button type="button" className={button} disabled={!saveName || busy} onClick={p.onExport}>Export save</button>
            <button type="button" className={button} disabled={!saveName || busy} onClick={p.onRefresh}>Refresh list</button>
          </div>
          <div>
            <h3 className="mb-3 font-display text-lg uppercase text-fg">Backups</h3>
            {!saveName ? <p className="text-xs text-muted">No franchise loaded.</p>
              : backups.length === 0 ? <p className="text-xs text-muted">No backups yet for this franchise.</p>
                : <ul aria-label="Backups" className="space-y-3">
                    {backups.map((b) => (
                      <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 glass-flat rounded-[var(--radius-control)] p-3">
                        <div>
                          <div className="text-sm text-fg">{backupTime(b.createdAt)}</div>
                          <div className="text-xs text-muted">
                            Schema v{b.schemaVersion} · {sizeLabel(b.sizeBytes)} ·{' '}
                            {b.verified ? <span className="text-soft">Verified</span> : <span className="text-brick">Failed verification{b.verifyError ? `: ${b.verifyError}` : ''}</span>}
                          </div>
                        </div>
                        {restoreRow(b.id, `Restore backup from ${backupTime(b.createdAt)}`, () => p.onRestore?.(b.id), b.verified)}
                      </li>
                    ))}
                  </ul>}
          </div>
        </div>

        <form className="grid min-w-0 gap-3 glass-flat rounded-[var(--radius-panel)] p-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); p.onImport?.(); }}>
          <h3 className="font-display text-lg uppercase text-fg">Import save</h3>
          <p className="text-xs text-muted sm:col-span-2">
            Imports a <span className="font-mono">.nbaexport</span> package. It is checked (hash, version, integrity) and copied in under a new name; existing saves are never overwritten.
          </p>
          <div>
            <label htmlFor="import-package" className="mb-1 block text-xs text-soft">Save package</label>
            <input key={p.importKey ?? 0} id="import-package" type="file" accept=".nbaexport" disabled={busy}
              onChange={(e) => p.onImportFile?.(e.target.files?.[0] ?? null)}
              className="block w-full text-xs text-muted file:mr-3 file:rounded-md file:border file:border-line-strong file:bg-raised file:px-3 file:py-1 file:text-xs file:text-fg" />
            {importFileName ? <p className="mt-1 text-xs text-muted">Selected: {importFileName}</p> : null}
          </div>
          <div>
            <label htmlFor="import-name" className="mb-1 block text-xs text-soft">New save name</label>
            <input id="import-name" type="text" className={control} value={importName} disabled={busy} placeholder="e.g. celtics-rebuild"
              aria-describedby="import-name-help" aria-invalid={importName !== '' && !nameOk ? true : undefined}
              onChange={(e) => p.onImportName?.(e.target.value)} />
            <p id="import-name-help" className="mt-1 text-xs text-muted">Lowercase letters, numbers, - and _.</p>
          </div>
          <button type="submit" className={`${primary} justify-self-start sm:col-span-2`} disabled={!importFileName || !nameOk || busy}>Import save</button>
        </form>
      </div>
    </section>
  );
}

export interface SavesBackupsProps {
  saveName: string | null;
  franchiseName?: string | null | undefined;
  initialBackups?: BackupItemDto[] | undefined;
  damaged?: DamagedSave[] | undefined;
}

export function SavesAndBackupsSection({ saveName, franchiseName, initialBackups = [], damaged = [] }: SavesBackupsProps) {
  const router = useRouter();
  const [backups, setBackups] = useState(initialBackups);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [importName, setImportName] = useState('');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importKey, setImportKey] = useState(0);

  const run = async (work: () => Promise<string | null>) => {
    setBusy(true); setNotice(null); setConfirming(null);
    try {
      const failure = await work();
      if (failure) setNotice({ kind: 'error', text: failure });
    } finally { setBusy(false); }
  };
  const reload = async () => {
    if (!saveName) return;
    const r = await listBackupsAction(saveName);
    if (r.ok) setBackups(r.data);
  };

  return <SavesBackupsView
    saveName={saveName} franchiseName={franchiseName} backups={backups} damaged={damaged}
    busy={busy} notice={notice} confirming={confirming} importName={importName} importFileName={importFile?.name ?? null} importKey={importKey}
    onConfirm={setConfirming} onImportName={setImportName} onImportFile={setImportFile}
    onRefresh={() => void run(async () => {
      if (!saveName) return null;
      const r = await listBackupsAction(saveName);
      if (!r.ok) return r.error;
      setBackups(r.data);
      setNotice({ kind: 'status', text: `${r.data.length} backup${r.data.length === 1 ? '' : 's'} found.` });
      return null;
    })}
    onBackup={() => void run(async () => {
      if (!saveName) return null;
      const r = await createBackupAction(saveName);
      if (!r.ok) return r.error;
      await reload();
      setNotice({ kind: 'status', text: `Backup created and verified (${backupTime(r.data.createdAt)}).` });
      return null;
    })}
    onRestore={(id) => void run(async () => {
      if (!saveName) return null;
      const r = await restoreSaveAction(saveName, id);
      if (!r.ok) return r.error;
      await reload();
      setNotice({ kind: 'status', text: 'Franchise restored from the backup. A backup of the replaced state was kept.' });
      return null;
    })}
    onRestoreDamaged={(name) => void run(async () => {
      const r = await restoreSaveAction(name);
      if (!r.ok) return r.error;
      setNotice({ kind: 'status', text: `${r.data.displayName} restored from its newest verified backup. The damaged file was kept in quarantine.` });
      router.refresh();
      return null;
    })}
    onExport={() => {
      if (!saveName) return;
      const link = document.createElement('a');
      link.href = `/settings/save-files/${encodeURIComponent(saveName)}/export`;
      link.download = `${saveName}.nbaexport`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setNotice({ kind: 'status', text: `Export started: ${saveName}.nbaexport.` });
    }}
    onImport={() => void run(async () => {
      if (!importFile || !NAME.test(importName)) return 'Choose a package and a valid new save name.';
      let res: Response;
      try {
        res = await fetch(`/settings/save-files/import?name=${encodeURIComponent(importName)}`, {
          method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: importFile,
        });
      } catch { return 'The local game service is not reachable.'; }
      const json = await res.json().catch(() => null) as { message?: string; displayName?: string } | null;
      if (!res.ok) return json?.message ?? `Import failed (${res.status}).`;
      setNotice({ kind: 'status', text: `Imported as "${json?.displayName ?? importName}". Find it under Load franchise.` });
      setImportName(''); setImportFile(null); setImportKey((k) => k + 1);
      router.refresh();
      return null;
    })}
  />;
}
