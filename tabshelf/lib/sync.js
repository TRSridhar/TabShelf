// TabShelf — folder sync using the File System Access API.
// Only usable from extension *pages* (popup / manager), not the service worker.
//
// Folder layout (one chosen folder can serve all your Chrome profiles):
//   <chosen folder>/
//     <profile label>/              e.g. you@gmail.com
//       tabshelf-data.json          ← your tabs, readable & editable
//       tabshelf-settings.json      ← your settings, readable & editable
//       backups/tabshelf-data_2026-12-13_21-30-05_v1.0.0.json

import {
  APP_NAME, SCHEMA_VERSION, appVersion, nowIso,
  loadData, saveData, loadSettings, saveSettings, getSyncState, setSyncState,
  validateAndNormalize, getProfileLabel
} from './store.js';

export const DATA_FILE = 'tabshelf-data.json';
export const SETTINGS_FILE = 'tabshelf-settings.json';
export const BACKUP_DIR = 'backups';

// ---------- IndexedDB: the folder handle can't live in chrome.storage ----------

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('tabshelf', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function kv(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', mode);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}
export const getRootHandle = () => kv('readonly', (s) => s.get('rootDir'));
const setRootHandle = (h) => kv('readwrite', (s) => s.put(h, 'rootDir'));
export const clearRootHandle = () => kv('readwrite', (s) => s.delete('rootDir'));

// ---------- folder & permission ----------

export function fsSupported() {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

/** Must be called from a user click. */
export async function pickFolder() {
  const h = await window.showDirectoryPicker({ id: 'tabshelf', mode: 'readwrite' });
  await setRootHandle(h);
  await setSyncState({ fileLastModified: 0 }); // new folder: treat as unknown
  return h;
}

/** {state: 'none'|'granted'|'prompt'|'denied', name} */
export async function folderStatus() {
  const h = await getRootHandle();
  if (!h) return { state: 'none', name: '' };
  let state = 'prompt';
  try { state = await h.queryPermission({ mode: 'readwrite' }); } catch { /* ignore */ }
  return { state, name: h.name };
}

/** Must be called from a user click when state is 'prompt'. */
export async function requestFolderPermission() {
  const h = await getRootHandle();
  if (!h) return 'none';
  return h.requestPermission({ mode: 'readwrite' });
}

async function profileDir(create = true) {
  const root = await getRootHandle();
  if (!root) return null;
  if ((await root.queryPermission({ mode: 'readwrite' })) !== 'granted') return null;
  const label = await getProfileLabel();
  return root.getDirectoryHandle(label, { create });
}

async function readText(dir, name) {
  try {
    const fh = await dir.getFileHandle(name);
    const f = await fh.getFile();
    return { text: await f.text(), lastModified: f.lastModified };
  } catch (e) {
    if (e.name === 'NotFoundError') return null;
    throw e;
  }
}

async function writeText(dir, name, text) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable(); // writes to a temp file, swapped in on close()
  await w.write(text);
  await w.close();
  return (await fh.getFile()).lastModified;
}

const pretty = (obj) => JSON.stringify(obj, null, 2) + '\n';

/** Local time stamp for file names, e.g. 2026-12-13_21-30-05 */
function stamp() {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

// ---------- backups ----------

export async function makeBackup(text, reason = 'auto') {
  const dir = await profileDir();
  if (!dir) return null;
  const bdir = await dir.getDirectoryHandle(BACKUP_DIR, { create: true });
  const name = `tabshelf-data_${stamp()}_v${appVersion()}_${reason}.json`;
  await writeText(bdir, name, text);
  await setSyncState({ lastBackupAt: nowIso() });
  await pruneBackups();
  return name;
}

export async function backupNow() {
  return makeBackup(pretty(await loadData()), 'manual');
}

export async function listBackups() {
  const dir = await profileDir(false).catch(() => null);
  if (!dir) return [];
  let bdir;
  try { bdir = await dir.getDirectoryHandle(BACKUP_DIR); } catch { return []; }
  const out = [];
  for await (const [name, h] of bdir.entries()) {
    if (h.kind !== 'file' || !name.endsWith('.json')) continue;
    const f = await h.getFile();
    out.push({ name, size: f.size, lastModified: f.lastModified });
  }
  return out.sort((a, b) => b.name.localeCompare(a.name));
}

async function pruneBackups() {
  const { backupsToKeep } = await loadSettings();
  const list = await listBackups();
  if (list.length <= backupsToKeep) return;
  const bdir = await (await profileDir()).getDirectoryHandle(BACKUP_DIR);
  for (const b of list.slice(backupsToKeep)) await bdir.removeEntry(b.name).catch(() => {});
}

export async function readBackup(name) {
  const dir = await profileDir();
  const bdir = await dir.getDirectoryHandle(BACKUP_DIR);
  const r = await readText(bdir, name);
  return validateAndNormalize(JSON.parse(r.text));
}

/** Restore a backup into the app (current app data is backed up first). */
export async function restoreBackup(name) {
  const { data, warnings } = await readBackup(name);
  await makeBackup(pretty(await loadData()), 'before-restore');
  await saveData(data);            // marks dirty → next push rewrites the data file
  await pushToFile({ force: true });
  return { count: data.items.length, warnings };
}

// ---------- sync ----------

/**
 * Compare app state with the file on disk.
 * states: no-support | no-folder | no-permission | missing | in-sync |
 *         app-newer | file-newer | conflict | corrupt
 */
export async function checkFile() {
  if (!fsSupported()) return { state: 'no-support' };
  const fst = await folderStatus();
  if (fst.state === 'none') return { state: 'no-folder' };
  if (fst.state !== 'granted') return { state: 'no-permission', folder: fst.name };
  const dir = await profileDir();
  const sync = await getSyncState();
  const file = await readText(dir, DATA_FILE);
  const base = { folder: fst.name, label: await getProfileLabel() };
  if (!file) return { ...base, state: 'missing' };
  try { validateAndNormalize(JSON.parse(file.text)); }
  catch (e) { return { ...base, state: 'corrupt', error: e.message }; }
  const fileChanged = file.lastModified !== sync.fileLastModified;
  if (fileChanged && sync.dirty) return { ...base, state: 'conflict' };
  if (fileChanged) return { ...base, state: 'file-newer' };
  if (sync.dirty) return { ...base, state: 'app-newer' };
  return { ...base, state: 'in-sync' };
}

/** Write app data + settings to the folder. */
export async function pushToFile({ force = false } = {}) {
  const status = await checkFile();
  if (['no-support', 'no-folder', 'no-permission'].includes(status.state)) return { ok: false, ...status };
  if (!force && (status.state === 'conflict' || status.state === 'file-newer' || status.state === 'corrupt')) {
    return { ok: false, ...status };
  }
  const dir = await profileDir();
  const [data, settings, sync] = await Promise.all([loadData(), loadSettings(), getSyncState()]);
  data.account = status.label;

  // Back up the file we're about to overwrite (at most once per interval).
  const existing = await readText(dir, DATA_FILE);
  const due = !sync.lastBackupAt ||
    Date.now() - Date.parse(sync.lastBackupAt) >= settings.backupIntervalMinutes * 60000;
  if (existing && (due || force)) await makeBackup(existing.text, force ? 'before-overwrite' : 'auto');

  const lm = await writeText(dir, DATA_FILE, pretty(data));
  await writeText(dir, SETTINGS_FILE, pretty({
    _about: `${APP_NAME} settings. You can edit this file; changes load when you open the manager.`,
    app: APP_NAME, appVersion: appVersion(), schemaVersion: SCHEMA_VERSION,
    settings
  }));
  await setSyncState({ dirty: false, lastSyncedAt: nowIso(), fileLastModified: lm });
  return { ok: true, state: 'in-sync', count: data.items.length };
}

/** Load the file from disk into the app (app data is backed up first). */
export async function pullFromFile() {
  const dir = await profileDir();
  if (!dir) throw new Error('Folder not connected');
  const file = await readText(dir, DATA_FILE);
  if (!file) throw new Error(`${DATA_FILE} not found`);
  const { data, warnings } = validateAndNormalize(JSON.parse(file.text)); // throws if corrupt
  await makeBackup(pretty(await loadData()), 'before-load');
  await saveData(data, { markDirty: false });

  const sfile = await readText(dir, SETTINGS_FILE);
  if (sfile) {
    try {
      const parsed = JSON.parse(sfile.text);
      const { profileLabel, ...rest } = parsed.settings || {}; // label is tied to the folder; keep local
      await saveSettings(rest, { markDirty: false });
    } catch (e) { warnings.push(`Settings file ignored: ${e.message}`); }
  }
  await setSyncState({ dirty: false, lastSyncedAt: nowIso(), fileLastModified: file.lastModified });
  return { count: data.items.length, warnings };
}

/** Best-effort quiet sync used by the popup and after edits. */
export async function autoSync() {
  try {
    const st = await checkFile();
    if (st.state === 'file-newer') { await pullFromFile(); return { state: 'in-sync', pulled: true }; }
    if (st.state === 'app-newer' || st.state === 'missing') return await pushToFile();
    return st;
  } catch (e) {
    console.warn('TabShelf autoSync failed', e);
    return { state: 'error', error: e.message };
  }
}

// ---------- export / import (independent of the folder) ----------

export async function buildExport() {
  const [data, settings] = await Promise.all([loadData(), loadSettings()]);
  return {
    _about: `${APP_NAME} export. Import it from the manager (Import → Merge or Replace).`,
    exportFormat: 1,
    app: APP_NAME, appVersion: appVersion(), schemaVersion: SCHEMA_VERSION,
    exportedAt: nowIso(),
    account: await getProfileLabel(),
    data, settings
  };
}

/** Accepts an export bundle, a raw tabshelf-data.json, or a backup file. */
export function parseImport(text) {
  const obj = JSON.parse(text);
  const raw = obj && obj.exportFormat ? obj.data : obj;
  const { data, warnings } = validateAndNormalize(raw);
  return { data, settings: obj?.exportFormat ? obj.settings : null, warnings, account: obj?.account || raw?.account || '' };
}

export { pretty };
