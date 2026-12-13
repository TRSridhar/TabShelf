// TabShelf — data model, validation, migrations and chrome.storage layer.
// The same shape is written to disk as pretty-printed JSON, so keep field
// names human-friendly: users are allowed to edit the file by hand.

export const APP_NAME = 'TabShelf';

// Bump SCHEMA_VERSION only when the *shape* of the data file changes, and add
// a matching step to MIGRATIONS below. The app version (manifest.json) can be
// bumped freely for features/bug fixes without touching this.
export const SCHEMA_VERSION = 1;

export const STATUSES = ['unread', 'reading', 'done'];
export const DEFAULT_CATEGORY = 'Inbox';

export const DEFAULT_SETTINGS = {
  profileLabel: '',          // sub-folder name for this Chrome profile
  defaultCategory: DEFAULT_CATEGORY,
  defaultTargetDays: 7,      // default "read by" = today + N days (0 = none)
  closeTabAfterSave: false,
  backupsToKeep: 20,
  backupIntervalMinutes: 60, // at most one automatic backup per interval
  showBadge: true
};

const K_DATA = 'data';
const K_SETTINGS = 'settings';
const K_SYNC = 'syncState';

// ---------- small helpers ----------

export function appVersion() {
  try { return chrome.runtime.getManifest().version; } catch { return '0.0.0'; }
}

export const nowIso = () => new Date().toISOString();

export function newId() {
  const rnd = Math.random().toString(36).slice(2, 8);
  return `t_${Date.now().toString(36)}_${rnd}`;
}

/** Local calendar date as YYYY-MM-DD (not UTC). */
export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return localDate(new Date(y, m - 1, d + days));
}

export function normalizeCategory(path) {
  const clean = String(path ?? '')
    .split('/')
    .map((s) => s.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .join('/');
  return clean || DEFAULT_CATEGORY;
}

/** "A/B/C" -> ["A", "A/B", "A/B/C"] */
export function ancestors(path) {
  const parts = path.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

export function isUnder(path, root) {
  return path === root || path.startsWith(root + '/');
}

export function slugLabel(s) {
  return String(s || '').trim().replace(/[^a-zA-Z0-9._@+-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

/** Classify an item by its target date. */
export function dueState(item, today = localDate()) {
  if (item.status === 'done') return 'done';
  if (!item.targetDate) return 'none';
  if (item.targetDate < today) return 'overdue';
  if (item.targetDate === today) return 'today';
  if (item.targetDate <= addDays(today, 7)) return 'week';
  return 'later';
}

// ---------- validation & normalization ----------

function isValidDateStr(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
}

function isoOr(value, fallback) {
  if (!value) return fallback;
  const t = Date.parse(value);
  return Number.isNaN(t) ? fallback : new Date(t).toISOString();
}

export function normalizeItem(raw, warnings = []) {
  if (!raw || typeof raw !== 'object') { warnings.push('Skipped a non-object item'); return null; }
  const url = String(raw.url ?? '').trim();
  if (!url) { warnings.push(`Skipped item without url (${raw.title ?? 'untitled'})`); return null; }
  const now = nowIso();
  let status = String(raw.status ?? 'unread').toLowerCase();
  if (!STATUSES.includes(status)) { warnings.push(`Unknown status "${status}" → unread`); status = 'unread'; }
  let targetDate = raw.targetDate ? String(raw.targetDate).slice(0, 10) : '';
  if (targetDate && !isValidDateStr(targetDate)) { warnings.push(`Bad targetDate "${raw.targetDate}" cleared`); targetDate = ''; }
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => String(t).trim()).filter(Boolean)
    : String(raw.tags ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  const savedAt = isoOr(raw.savedAt, now);
  return {
    id: raw.id ? String(raw.id) : newId(),
    title: String(raw.title ?? '').trim() || url,
    url,
    category: normalizeCategory(raw.category),
    status,
    openedAt: isoOr(raw.openedAt, savedAt),
    savedAt,
    targetDate,
    tags: [...new Set(tags)],
    notes: String(raw.notes ?? ''),
    updatedAt: isoOr(raw.updatedAt, savedAt),
    ...(raw.doneAt ? { doneAt: isoOr(raw.doneAt, now) } : {})
  };
}

export function collectCategories(data) {
  const set = new Set();
  for (const c of data.categories || []) for (const a of ancestors(normalizeCategory(c))) set.add(a);
  for (const it of data.items || []) for (const a of ancestors(it.category)) set.add(a);
  if (!set.size) set.add(DEFAULT_CATEGORY);
  return [...set].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/**
 * Validate any object that claims to be TabShelf data (from storage, the file,
 * an import or a backup). Throws on fatal problems; returns warnings otherwise.
 */
export function validateAndNormalize(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Not a TabShelf data object');
  if (!Array.isArray(input.items)) throw new Error('Missing "items" array');
  const warnings = [];
  const data = migrate(structuredClone(input));
  const seenIds = new Set();
  const items = [];
  for (const raw of data.items) {
    const it = normalizeItem(raw, warnings);
    if (!it) continue;
    if (seenIds.has(it.id)) { it.id = newId(); warnings.push(`Duplicate id fixed for "${it.title}"`); }
    seenIds.add(it.id);
    items.push(it);
  }
  const out = {
    app: APP_NAME,
    schemaVersion: SCHEMA_VERSION,
    appVersion: String(data.appVersion || appVersion()),
    account: String(data.account || ''),
    updatedAt: isoOr(data.updatedAt, nowIso()),
    categories: [],
    items
  };
  out.categories = collectCategories({ categories: Array.isArray(data.categories) ? data.categories : [], items });
  return { data: out, warnings };
}

// ---------- schema migrations ----------
// Each entry upgrades FROM that version to the next one.
// Example for the future:
//   1: (d) => { d.items.forEach(i => i.priority ??= 'normal'); d.schemaVersion = 2; return d; }
const MIGRATIONS = {};

export function migrate(d) {
  let v = Number(d.schemaVersion) || 1;
  if (v > SCHEMA_VERSION) {
    throw new Error(`This file uses data schema v${v}, but this TabShelf version only understands up to v${SCHEMA_VERSION}. Please update the extension.`);
  }
  while (v < SCHEMA_VERSION) {
    const step = MIGRATIONS[v];
    if (!step) throw new Error(`No migration from schema v${v}`);
    d = step(d);
    v = Number(d.schemaVersion);
  }
  d.schemaVersion = SCHEMA_VERSION;
  return d;
}

export function emptyData() {
  return {
    app: APP_NAME,
    schemaVersion: SCHEMA_VERSION,
    appVersion: appVersion(),
    account: '',
    updatedAt: nowIso(),
    categories: [DEFAULT_CATEGORY],
    items: []
  };
}

// ---------- chrome.storage persistence ----------

export async function loadData() {
  const r = await chrome.storage.local.get(K_DATA);
  if (!r[K_DATA]) return emptyData();
  try { return validateAndNormalize(r[K_DATA]).data; }
  catch (e) { console.error('Stored data invalid, starting empty', e); return emptyData(); }
}

export async function saveData(data, { markDirty = true } = {}) {
  data.app = APP_NAME;
  data.schemaVersion = SCHEMA_VERSION;
  data.appVersion = appVersion();
  data.updatedAt = nowIso();
  data.categories = collectCategories(data);
  await chrome.storage.local.set({ [K_DATA]: data });
  if (markDirty) await setSyncState({ dirty: true, dirtySince: nowIso() });
  return data;
}

/** Load → apply fn(data) → save. Returns fn's result. */
export async function mutate(fn) {
  const data = await loadData();
  const result = await fn(data);
  await saveData(data);
  return result;
}

export async function loadSettings() {
  const r = await chrome.storage.local.get(K_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(r[K_SETTINGS] || {}) };
}

export async function saveSettings(patch, { markDirty = true } = {}) {
  const s = { ...(await loadSettings()), ...patch };
  s.backupsToKeep = Math.max(1, Math.min(500, Number(s.backupsToKeep) || DEFAULT_SETTINGS.backupsToKeep));
  s.backupIntervalMinutes = Math.max(0, Number(s.backupIntervalMinutes) || 0);
  s.defaultTargetDays = Math.max(0, Number(s.defaultTargetDays) || 0);
  s.defaultCategory = normalizeCategory(s.defaultCategory);
  s.profileLabel = slugLabel(s.profileLabel);
  await chrome.storage.local.set({ [K_SETTINGS]: s });
  if (markDirty) await setSyncState({ dirty: true, dirtySince: nowIso() });
  return s;
}

export async function getSyncState() {
  const r = await chrome.storage.local.get(K_SYNC);
  return { dirty: false, lastSyncedAt: '', fileLastModified: 0, lastBackupAt: '', ...(r[K_SYNC] || {}) };
}

export async function setSyncState(patch) {
  const s = { ...(await getSyncState()), ...patch };
  await chrome.storage.local.set({ [K_SYNC]: s });
  return s;
}

// ---------- profile / account ----------

export async function getAccountEmail() {
  try {
    const info = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' });
    return info?.email || '';
  } catch { return ''; }
}

/** Folder name used for this Chrome profile. Creates a stable one on first use. */
export async function getProfileLabel() {
  const s = await loadSettings();
  if (s.profileLabel) return s.profileLabel;
  const email = await getAccountEmail();
  const label = slugLabel(email) || `profile-${Math.random().toString(36).slice(2, 6)}`;
  await saveSettings({ profileLabel: label }, { markDirty: false });
  return label;
}

// ---------- item operations ----------

export function findByUrl(data, url) {
  return data.items.find((i) => i.url === url);
}

/** Add items; if the URL already exists it is updated instead. Returns {added, updated}. */
export function upsertItems(data, rawItems) {
  let added = 0, updated = 0;
  for (const raw of rawItems) {
    const existing = findByUrl(data, raw.url);
    if (existing) {
      const keepSaved = existing.savedAt;
      Object.assign(existing, normalizeItem({ ...existing, ...raw, id: existing.id, savedAt: keepSaved, updatedAt: nowIso() }));
      updated++;
    } else {
      const it = normalizeItem({ ...raw, savedAt: nowIso(), updatedAt: nowIso() });
      if (it) { data.items.push(it); added++; }
    }
  }
  return { added, updated };
}

export function updateItem(data, id, patch) {
  const it = data.items.find((i) => i.id === id);
  if (!it) return null;
  const wasDone = it.status === 'done';
  const merged = normalizeItem({ ...it, ...patch, id: it.id, updatedAt: nowIso() });
  if (merged.status === 'done' && !wasDone) merged.doneAt = nowIso();
  if (merged.status !== 'done') delete merged.doneAt;
  Object.keys(it).forEach((k) => delete it[k]);
  Object.assign(it, merged);
  return it;
}

export function deleteItems(data, ids) {
  const set = new Set(ids);
  const before = data.items.length;
  data.items = data.items.filter((i) => !set.has(i.id));
  return before - data.items.length;
}

export function addCategory(data, path) {
  const p = normalizeCategory(path);
  data.categories = collectCategories({ categories: [...data.categories, p], items: data.items });
  return p;
}

/** Rename/move a category subtree: "A/B" -> "X/Y" moves "A/B/C" to "X/Y/C". */
export function renameCategory(data, from, to) {
  from = normalizeCategory(from); to = normalizeCategory(to);
  if (from === to) return 0;
  if (isUnder(to, from)) throw new Error('Cannot move a category inside itself');
  const re = (p) => (isUnder(p, from) ? to + p.slice(from.length) : p);
  let n = 0;
  for (const it of data.items) { const nc = re(it.category); if (nc !== it.category) { it.category = nc; it.updatedAt = nowIso(); n++; } }
  data.categories = collectCategories({ categories: data.categories.map(re), items: data.items });
  return n;
}

/** Delete a category subtree; its items move to the parent (or Inbox). */
export function deleteCategory(data, path) {
  path = normalizeCategory(path);
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : DEFAULT_CATEGORY;
  const target = parent === path ? DEFAULT_CATEGORY : parent;
  let moved = 0;
  for (const it of data.items) if (isUnder(it.category, path)) { it.category = target; it.updatedAt = nowIso(); moved++; }
  data.categories = data.categories.filter((c) => !isUnder(c, path));
  data.categories = collectCategories(data);
  return { moved, target };
}

/** Merge imported data into existing: match by URL, newer updatedAt wins. */
export function mergeData(base, incoming) {
  let added = 0, replaced = 0, kept = 0;
  const byUrl = new Map(base.items.map((i) => [i.url, i]));
  for (const it of incoming.items) {
    const ex = byUrl.get(it.url);
    if (!ex) { base.items.push({ ...it, id: base.items.some((b) => b.id === it.id) ? newId() : it.id }); added++; }
    else if ((it.updatedAt || '') > (ex.updatedAt || '')) { Object.assign(ex, { ...it, id: ex.id }); replaced++; }
    else kept++;
  }
  base.categories = collectCategories({ categories: [...base.categories, ...incoming.categories], items: base.items });
  return { added, replaced, kept };
}
