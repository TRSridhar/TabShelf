import {
  SCHEMA_VERSION, STATUSES, DEFAULT_CATEGORY, appVersion, localDate, dueState, isUnder, ancestors,
  normalizeCategory, loadData, saveData, loadSettings, saveSettings, getSyncState, setSyncState,
  updateItem, deleteItems, addCategory, renameCategory, deleteCategory, mergeData,
  getProfileLabel, getAccountEmail, slugLabel
} from '../lib/store.js';
import {
  fsSupported, pickFolder, folderStatus, requestFolderPermission, clearRootHandle,
  checkFile, pushToFile, pullFromFile, listBackups, backupNow, restoreBackup,
  buildExport, parseImport, makeBackup, pretty, DATA_FILE
} from '../lib/sync.js';
import { $, $$, esc, faviconUrl, domain, toast, prettyDate, relDue } from '../lib/ui.js';

// ---------------- state ----------------
let data, settings;
const ui = {
  view: 'all',          // smart view
  category: null,       // selected category path
  q: '',
  status: 'active',
  sort: 'target',
  group: 'category',
  collapsed: {}         // category path -> true
};
const selected = new Set();
let today = localDate();

const VIEWS = [
  ['all', '☰', 'All'],
  ['today', '◎', 'Due today'],
  ['overdue', '!', 'Overdue'],
  ['week', '◷', 'Next 7 days'],
  ['nodate', '–', 'No read-by date'],
  ['done', '✓', 'Done']
];

// ---------------- persistence helpers ----------------

async function savePrefs() {
  const { q, ...rest } = ui;
  await chrome.storage.local.set({ uiPrefs: rest });
}

let syncTimer;
function scheduleSync(delay = 700) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncCheck, delay);
}

/** Apply a mutation to data, persist, re-render, sync to file. */
async function change(fn, msg) {
  data = await loadData();           // always start from latest (popup may have written)
  const res = await fn(data);
  await saveData(data);
  render();
  if (msg) toast(typeof msg === 'function' ? msg(res) : msg);
  scheduleSync();
  return res;
}

// ---------------- filtering ----------------

function matchesView(it) {
  const d = dueState(it, today);
  switch (ui.view) {
    case 'today': return d === 'today';
    case 'overdue': return d === 'overdue';
    case 'week': return d === 'overdue' || d === 'today' || d === 'week';
    case 'nodate': return d === 'none';
    case 'done': return it.status === 'done';
    default: return true;
  }
}
function matchesStatus(it) {
  if (ui.view === 'done') return true;
  if (ui.status === 'all') return true;
  if (ui.status === 'active') return it.status !== 'done';
  return it.status === ui.status;
}
function matchesQuery(it) {
  if (!ui.q) return true;
  const hay = `${it.title} ${it.url} ${it.notes} ${it.tags.join(' ')} ${it.category}`.toLowerCase();
  return ui.q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}
function visibleItems() {
  return data.items.filter((it) =>
    (!ui.category || isUnder(it.category, ui.category)) && matchesView(it) && matchesStatus(it) && matchesQuery(it));
}

const SORTS = {
  target: (a, b) => (a.targetDate || '9999') .localeCompare(b.targetDate || '9999') || b.openedAt.localeCompare(a.openedAt),
  opened: (a, b) => b.openedAt.localeCompare(a.openedAt),
  openedOld: (a, b) => a.openedAt.localeCompare(b.openedAt),
  saved: (a, b) => b.savedAt.localeCompare(a.savedAt),
  title: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
};

// ---------------- rendering ----------------

function render() {
  today = localDate();
  renderViews();
  renderTree();
  renderList();
  $('#catList').innerHTML = data.categories.map((c) => `<option value="${esc(c)}">`).join('');
}

function renderViews() {
  const active = data.items.filter((i) => i.status !== 'done');
  const counts = {
    all: active.length,
    today: data.items.filter((i) => dueState(i, today) === 'today').length,
    overdue: data.items.filter((i) => dueState(i, today) === 'overdue').length,
    week: data.items.filter((i) => ['overdue', 'today', 'week'].includes(dueState(i, today))).length,
    nodate: data.items.filter((i) => dueState(i, today) === 'none').length,
    done: data.items.filter((i) => i.status === 'done').length
  };
  $('#views').innerHTML = VIEWS.map(([id, ico, label]) => `
    <a data-view="${id}" class="${ui.view === id && !ui.category ? 'active' : ''}">
      <span class="v-ico">${ico}</span>${label}
      <span class="count ${id === 'overdue' && counts[id] ? 'hot' : ''}">${counts[id] || ''}</span>
    </a>`).join('');
}

function buildTree() {
  const root = { children: new Map() };
  for (const path of data.categories) {
    let node = root;
    for (const part of path.split('/')) {
      if (!node.children.has(part)) node.children.set(part, { name: part, path: node.path ? `${node.path}/${part}` : part, children: new Map() });
      node = node.children.get(part);
    }
  }
  return root;
}

function renderTree() {
  const counts = {};
  for (const it of data.items) {
    if (it.status === 'done') continue;
    for (const a of ancestors(it.category)) counts[a] = (counts[a] || 0) + 1;
  }
  const html = (node) => [...node.children.values()]
    .sort((a, b) => (a.path === DEFAULT_CATEGORY ? -1 : b.path === DEFAULT_CATEGORY ? 1 : a.name.localeCompare(b.name)))
    .map((n) => {
      const hasKids = n.children.size > 0;
      const collapsed = ui.collapsed[n.path];
      return `<li>
        <div class="node ${ui.category === n.path ? 'active' : ''}" data-cat="${esc(n.path)}" title="${esc(n.path)}">
          <span class="twisty" data-twisty="${esc(n.path)}">${hasKids ? (collapsed ? '▸' : '▾') : ''}</span>
          <span class="name">${esc(n.name)}</span>
          <span class="count">${counts[n.path] || ''}</span>
          <span class="acts">
            <button class="icon-btn" data-act="addsub" title="Add sub-category">＋</button>
            <button class="icon-btn" data-act="rename" title="Rename / move">✎</button>
            <button class="icon-btn" data-act="delcat" title="Delete category">✕</button>
          </span>
        </div>
        ${hasKids && !collapsed ? `<ul>${html(n)}</ul>` : ''}
      </li>`;
    }).join('');
  $('#tree').innerHTML = html(buildTree());
}

function dueChip(it) {
  if (!it.targetDate) return `<span class="chip due empty" data-act="date" title="Set read-by date">+ date</span>`;
  const st = dueState(it, today);
  const cls = st === 'overdue' ? 'overdue' : st === 'today' ? 'today' : st === 'week' ? 'week' : '';
  return `<span class="chip due ${it.status === 'done' ? '' : cls}" data-act="date" title="Read by ${esc(it.targetDate)} — click to change">
    ${prettyDate(it.targetDate)}${it.status === 'done' ? '' : ` · ${relDue(it.targetDate, today)}`}</span>`;
}

function itemRow(it, showCat) {
  const tags = it.tags.map((t) => `<span class="tag">#${esc(t)}</span>`).join(' ');
  return `<div class="item ${it.status} ${selected.has(it.id) ? 'selected' : ''}" draggable="true" data-id="${esc(it.id)}">
    <input type="checkbox" data-act="sel" ${selected.has(it.id) ? 'checked' : ''}>
    <img class="favicon" src="${esc(faviconUrl(it.url))}" alt="" loading="lazy">
    <div style="min-width:0">
      <a class="title" href="${esc(it.url)}" data-act="open" title="${esc(it.url)}">${esc(it.title)}</a>
      <div class="meta">${esc(domain(it.url))} · opened ${prettyDate(it.openedAt)} · saved ${prettyDate(it.savedAt)}${tags ? ' · ' + tags : ''}</div>
      ${it.notes ? `<div class="notes">${esc(it.notes)}</div>` : ''}
    </div>
    ${showCat ? `<span class="chip cat" data-act="gocat" title="Go to category">${esc(it.category.split('/').join(' › '))}</span>` : '<span></span>'}
    ${dueChip(it)}
    <div class="row" style="gap:6px">
      <button class="status-btn ${it.status}" data-act="status" title="Click to change status">${it.status[0].toUpperCase() + it.status.slice(1)}</button>
      <span class="row-acts">
        <button class="icon-btn" data-act="edit" title="Edit">✎</button>
        <button class="icon-btn" data-act="del" title="Delete">✕</button>
      </span>
    </div>
  </div>`;
}

function groupItems(items) {
  if (ui.group === 'none') return [['', items]];
  const map = new Map();
  if (ui.group === 'category') {
    for (const it of items) { if (!map.has(it.category)) map.set(it.category, []); map.get(it.category).push(it); }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }
  const order = [['overdue', 'Overdue'], ['today', 'Due today'], ['week', 'Next 7 days'], ['later', 'Later'], ['none', 'No date'], ['done', 'Done']];
  for (const [k] of order) map.set(k, []);
  for (const it of items) map.get(dueState(it, today)).push(it);
  return order.filter(([k]) => map.get(k).length).map(([k, label]) => [label, map.get(k)]);
}

function renderList() {
  // breadcrumb / title
  const viewLabel = VIEWS.find((v) => v[0] === ui.view)?.[2] || 'All';
  const items = visibleItems().sort(SORTS[ui.sort]);
  let crumbs;
  if (ui.category) {
    const parts = ui.category.split('/');
    crumbs = parts.map((p, i) => `<a data-crumb="${esc(parts.slice(0, i + 1).join('/'))}">${esc(p)}</a>`).join('<span class="sep">›</span>');
  } else crumbs = esc(viewLabel);
  $('#crumbs').innerHTML = `${crumbs}<span class="sub">${items.length} item${items.length === 1 ? '' : 's'}</span>`;

  // drop selections that are no longer visible
  const visibleIds = new Set(items.map((i) => i.id));
  for (const id of [...selected]) if (!visibleIds.has(id)) selected.delete(id);
  renderBulk();

  if (!data.items.length) {
    $('#list').innerHTML = `<div class="empty-state"><h3>Your shelf is empty</h3>
      Click the TabShelf icon in the toolbar (or press <b>Alt+Shift+S</b>) on any page to save it.<br>
      You can also right-click a page or link → <b>Save to TabShelf</b>.</div>`;
    return;
  }
  if (!items.length) {
    $('#list').innerHTML = `<div class="empty-state"><h3>Nothing here</h3>Try another view, status filter or search.</div>`;
    return;
  }
  const showCat = ui.group !== 'category';
  $('#list').innerHTML = groupItems(items).map(([label, list]) => `
    <section class="group">
      ${label ? `<div class="group-head"><input type="checkbox" data-groupsel ${list.every((i) => selected.has(i.id)) ? 'checked' : ''}>
        ${ui.group === 'category' ? esc(label.split('/').join(' › ')) : esc(label)} <span class="muted">(${list.length})</span></div>` : ''}
      ${list.map((it) => itemRow(it, showCat)).join('')}
    </section>`).join('');
}

function renderBulk() {
  $('#bulk').hidden = selected.size === 0;
  $('#selCount').textContent = `${selected.size} selected`;
}

// ---------------- sync status UI ----------------

const SYNC_UI = {
  'in-sync': ['ok', 'Saved to folder'],
  'app-newer': ['warn', 'Saving…'],
  missing: ['warn', 'Creating file…'],
  'no-folder': ['warn', 'No folder chosen'],
  'no-permission': ['warn', 'Folder access needed'],
  'no-support': ['bad', 'Folder sync unsupported'],
  'file-newer': ['warn', 'File changed'],
  conflict: ['bad', 'Conflict'],
  corrupt: ['bad', 'File damaged'],
  error: ['bad', 'Sync error']
};

function setSyncChip(state) {
  const [cls, text] = SYNC_UI[state] || ['', state];
  $('#syncDot').className = `dot ${cls}`;
  $('#syncText').textContent = text;
}

function banner(kind, html, buttons = []) {
  const b = $('#banner');
  if (!html) { b.hidden = true; b.innerHTML = ''; return; }
  b.className = `banner ${kind}`;
  b.innerHTML = `<div class="msg">${html}</div>`;
  for (const [label, fn, primary] of buttons) {
    const btn = document.createElement('button');
    btn.className = `btn ${primary ? 'primary' : ''}`;
    btn.textContent = label;
    btn.onclick = async () => { try { await fn(); } catch (e) { toast(`Error: ${e.message}`, 5000); } };
    b.appendChild(btn);
  }
  b.hidden = false;
}

/** Look at app vs file and act / ask. */
async function syncCheck() {
  let st;
  try { st = await checkFile(); } catch (e) { st = { state: 'error', error: e.message }; }

  try {
  switch (st.state) {
    case 'no-support':
      banner('bad', 'This browser doesn’t support saving to a folder. Your data is still kept in Chrome — use <b>Export</b> regularly.');
      break;
    case 'no-folder':
      banner('', '<b>Choose a folder</b> to keep your shelf as readable files (with backups). Tip: a folder in Google Drive / OneDrive syncs it across computers.',
        [['Choose folder…', chooseFolder, true]]);
      break;
    case 'no-permission':
      banner('warn', `Chrome needs your OK to keep writing to <b>${esc(st.folder)}</b>. Choose “Allow on every visit” to not be asked again.`,
        [['Allow access', reconnect, true]]);
      break;
    case 'missing':
    case 'app-newer': {
      const r = await pushToFile();
      st = r.ok ? { state: 'in-sync' } : r;
      if (r.ok) banner();
      break;
    }
    case 'file-newer': {
      const r = await pullFromFile();
      data = await loadData(); settings = await loadSettings(); render();
      toast(`Loaded changes from ${DATA_FILE} (${r.count} items)` + (r.warnings.length ? ` · ${r.warnings.length} fixes applied` : ''), 4000);
      st = { state: 'in-sync' };
      banner();
      break;
    }
    case 'conflict':
      banner('bad', `<b>${DATA_FILE}</b> was changed outside TabShelf, and there are also unsaved changes here. Which one should win? (The other is kept as a backup.)`,
        [['Use the file', async () => { await pullFromFile(); data = await loadData(); render(); banner(); setSyncChip('in-sync'); toast('Loaded file'); }],
         ['Keep TabShelf’s version', async () => { await pushToFile({ force: true }); banner(); setSyncChip('in-sync'); toast('File overwritten (old one backed up)'); }, true]]);
      break;
    case 'corrupt':
      banner('bad', `<b>${DATA_FILE}</b> can’t be read (${esc(st.error)}). If you edited it, fix the JSON and click Re-check — or restore a backup / overwrite it with the copy kept in Chrome.`,
        [['Re-check', syncCheck], ['Restore a backup…', openSettings],
         ['Overwrite with Chrome copy', async () => { await pushToFile({ force: true }); banner(); setSyncChip('in-sync'); toast('File rewritten'); }, true]]);
      break;
    case 'in-sync':
      banner();
      break;
    default:
      banner('bad', `Sync error: ${esc(st.error || st.state)}`, [['Retry', syncCheck]]);
  }
  } catch (e) {
    st = { state: 'error', error: e.message };
    banner('bad', `Sync error: ${esc(e.message)}`, [['Retry', syncCheck], ['Open settings', openSettings]]);
  }
  setSyncChip(st.state);
  return st;
}

async function chooseFolder() {
  try {
    await pickFolder();
  } catch (e) {
    if (e.name === 'AbortError') return;
    throw e;
  }
  const label = await getProfileLabel();
  // If a data file already exists in that folder for this profile, offer to load it.
  const st = await checkFile();
  if (st.state === 'file-newer' || st.state === 'conflict') {
    const ok = await ask({ title: 'Existing shelf found', message: `This folder already has a shelf for “${label}”. Load it into TabShelf? (Choose Cancel to overwrite it with what’s in Chrome now; the old file is backed up either way.)`, okText: 'Load from folder' });
    if (ok !== null) { await pullFromFile(); data = await loadData(); render(); }
    else await pushToFile({ force: true });
  }
  await syncCheck();
  await refreshSettingsDialog();
  toast('Folder connected');
}

async function reconnect() {
  const r = await requestFolderPermission();
  if (r === 'granted') { await syncCheck(); await refreshSettingsDialog(); toast('Access granted'); }
}

// ---------------- dialogs ----------------

function ask({ title, message = '', value, okText = 'OK', danger = false }) {
  const dlg = $('#askDlg');
  $('#askTitle').textContent = title;
  $('#askMsg').textContent = message;
  const input = $('#askInput');
  input.hidden = value === undefined;
  input.value = value ?? '';
  $('#askOk').textContent = okText;
  $('#askOk').className = `btn ${danger ? 'danger' : 'primary'}`;
  dlg.returnValue = '';
  dlg.showModal();
  if (!input.hidden) { input.focus(); input.select(); }
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? (input.hidden ? true : input.value) : null), { once: true });
  });
}

function toLocalInput(iso) {
  const d = new Date(iso); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function openEdit(id) {
  const it = data.items.find((i) => i.id === id);
  if (!it) return;
  const f = $('#editForm').elements;
  f.title.value = it.title; f.url.value = it.url; f.category.value = it.category;
  f.targetDate.value = it.targetDate; f.status.value = it.status;
  f.openedAt.value = toLocalInput(it.openedAt); f.tags.value = it.tags.join(', '); f.notes.value = it.notes;
  $('#editMeta').textContent = `Saved ${new Date(it.savedAt).toLocaleString()} · last updated ${new Date(it.updatedAt).toLocaleString()}${it.doneAt ? ` · done ${new Date(it.doneAt).toLocaleString()}` : ''} · id ${it.id}`;
  const dlg = $('#editDlg');
  dlg.returnValue = '';
  dlg.showModal();
  dlg.addEventListener('close', async () => {
    if (dlg.returnValue !== 'ok') return;
    await change((d) => updateItem(d, id, {
      title: f.title.value, url: f.url.value.trim(), category: f.category.value, targetDate: f.targetDate.value,
      status: f.status.value, openedAt: f.openedAt.value ? new Date(f.openedAt.value).toISOString() : it.openedAt,
      tags: f.tags.value, notes: f.notes.value
    }), 'Saved');
  }, { once: true });
}

function pickDate(current) {
  // Use a throw-away native date input so the browser's own picker appears.
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'date'; inp.value = current || '';
    Object.assign(inp.style, { position: 'fixed', opacity: 0, pointerEvents: 'none', left: '50%', top: '30%' });
    document.body.appendChild(inp);
    let done = false;
    const finish = (v) => { if (done) return; done = true; inp.remove(); resolve(v); };
    inp.addEventListener('change', () => finish(inp.value));
    inp.addEventListener('blur', () => setTimeout(() => finish(null), 200));
    inp.focus();
    try { inp.showPicker(); } catch { finish(null); }
  });
}

async function askDateFor(ids, current) {
  const v = await pickDate(current);
  if (v === null) return;
  await change((d) => ids.forEach((id) => updateItem(d, id, { targetDate: v })), v ? `Read by ${prettyDate(v)}` : 'Date cleared');
}

// ---------------- settings dialog ----------------

async function refreshSettingsDialog() {
  const dlg = $('#settingsDlg');
  if (!dlg.open) return;
  const fst = await folderStatus();
  const label = await getProfileLabel();
  const sync = await getSyncState();
  const box = $('#folderBox');
  if (!fsSupported()) box.innerHTML = 'Folder saving is not supported in this browser.';
  else if (fst.state === 'none') box.innerHTML = '<b>No folder chosen.</b> Data is kept only inside Chrome for now.';
  else box.innerHTML = `📁 <b>${esc(fst.name)}</b> / <code>${esc(label)}</code> / <code>${DATA_FILE}</code><br>
    <span class="muted">Access: ${fst.state === 'granted' ? '✅ allowed' : '⚠️ needs permission'} · last written ${sync.lastSyncedAt ? new Date(sync.lastSyncedAt).toLocaleString() : 'never'}${sync.lastBackupAt ? ` · last backup ${new Date(sync.lastBackupAt).toLocaleString()}` : ''}</span>`;
  $('#reconnect').hidden = fst.state !== 'prompt';
  $('#disconnect').hidden = fst.state === 'none';
  $('#pickFolder').textContent = fst.state === 'none' ? 'Choose folder…' : 'Change folder…';
  ['backupNow', 'pushNow', 'pullNow'].forEach((id) => { $('#' + id).disabled = fst.state !== 'granted'; });

  const backups = fst.state === 'granted' ? await listBackups() : [];
  $('#backupList').innerHTML = backups.map((b) => `
    <div class="backup-row">
      <span class="name" title="${esc(b.name)}">${esc(b.name)}</span>
      <span class="muted">${(b.size / 1024).toFixed(1)} KB</span>
      <button type="button" class="btn small" data-restore="${esc(b.name)}">Restore</button>
    </div>`).join('');

  const email = await getAccountEmail();
  $('#emailNote').textContent = email ? `Chrome account: ${email}` : 'Not signed in to Chrome — keep this label unique per profile.';
  $('#about').innerHTML = `TabShelf <b>v${esc(appVersion())}</b> · data schema <b>v${SCHEMA_VERSION}</b> · ${data.items.length} items in ${data.categories.length} categories<br>
    Keyboard: <b>Alt+Shift+S</b> save tab · <b>Alt+Shift+M</b> open shelf · <a href="#" id="shortcuts">change shortcuts</a>`;
  $('#shortcuts').onclick = (e) => { e.preventDefault(); chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); };
}

async function openSettings() {
  settings = await loadSettings();
  const f = $('#settingsForm').elements;
  f.profileLabel.value = await getProfileLabel();
  f.defaultCategory.value = settings.defaultCategory;
  f.defaultTargetDays.value = settings.defaultTargetDays;
  f.closeTabAfterSave.checked = settings.closeTabAfterSave;
  f.showBadge.checked = settings.showBadge;
  f.backupsToKeep.value = settings.backupsToKeep;
  f.backupIntervalMinutes.value = settings.backupIntervalMinutes;
  const dlg = $('#settingsDlg');
  dlg.returnValue = '';
  dlg.showModal();
  await refreshSettingsDialog();
}

$('#settingsDlg').addEventListener('close', async () => {
  if ($('#settingsDlg').returnValue !== 'ok') return;
  const f = $('#settingsForm').elements;
  const oldLabel = await getProfileLabel();
  const newLabel = slugLabel(f.profileLabel.value) || oldLabel;
  settings = await saveSettings({
    profileLabel: newLabel,
    defaultCategory: f.defaultCategory.value,
    defaultTargetDays: f.defaultTargetDays.value,
    closeTabAfterSave: f.closeTabAfterSave.checked,
    showBadge: f.showBadge.checked,
    backupsToKeep: f.backupsToKeep.value,
    backupIntervalMinutes: f.backupIntervalMinutes.value
  });
  if (newLabel !== oldLabel) {
    // New sub-folder: start fresh tracking so the file there is created/compared properly.
    await setSyncState({ fileLastModified: 0, dirty: true });
    $('#account').textContent = newLabel;
  }
  toast('Settings saved');
  await syncCheck();
});

$('#pickFolder').onclick = () => chooseFolder().catch((e) => toast(`Error: ${e.message}`, 5000));
$('#reconnect').onclick = () => reconnect();
$('#disconnect').onclick = async () => {
  if (await ask({ title: 'Disconnect folder?', message: 'TabShelf will stop writing to the folder. Your files there are not deleted, and your data stays in Chrome.', okText: 'Disconnect', danger: true })) {
    await clearRootHandle(); await refreshSettingsDialog(); await syncCheck();
  }
};
$('#backupNow').onclick = async () => { const n = await backupNow(); toast(`Backup written: ${n}`); refreshSettingsDialog(); };
$('#pushNow').onclick = async () => { await pushToFile({ force: true }); toast('Written to file'); refreshSettingsDialog(); syncCheck(); };
$('#pullNow').onclick = async () => {
  try {
    const r = await pullFromFile();
    data = await loadData(); render();
    toast(`Loaded ${r.count} items from file` + (r.warnings.length ? ` · ${r.warnings.length} fixes` : ''));
    syncCheck();
  } catch (e) { toast(`Can’t load file: ${e.message}`, 6000); }
};
$('#backupList').addEventListener('click', async (e) => {
  const name = e.target.closest('[data-restore]')?.dataset.restore;
  if (!name) return;
  if (!(await ask({ title: 'Restore this backup?', message: `${name}\n\nYour current shelf will be backed up first, then replaced.`, okText: 'Restore' }))) return;
  try {
    const r = await restoreBackup(name);
    data = await loadData(); render(); refreshSettingsDialog(); syncCheck();
    toast(`Restored ${r.count} items`);
  } catch (err) { toast(`Restore failed: ${err.message}`, 6000); }
});

// ---------------- export / import ----------------

function download(name, text, type = 'application/json') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

$('#exportJson').onclick = async () => {
  $('.menu').open = false;
  const bundle = await buildExport();
  download(`tabshelf_${bundle.account}_${localDate()}_v${appVersion()}.json`, pretty(bundle));
  toast('Export downloaded');
};

$('#exportMd').onclick = async () => {
  $('.menu').open = false;
  const label = await getProfileLabel();
  const lines = [`# TabShelf reading list — ${label}`, '', `_Exported ${new Date().toLocaleString()} · TabShelf v${appVersion()}_`, ''];
  for (const cat of data.categories) {
    const items = data.items.filter((i) => i.category === cat).sort(SORTS.target);
    const depth = cat.split('/').length;
    lines.push(`${'#'.repeat(Math.min(depth + 1, 6))} ${cat.split('/').pop()}`, '');
    for (const it of items) {
      const bits = [it.targetDate && `read by ${it.targetDate}`, `opened ${it.openedAt.slice(0, 10)}`, it.tags.length && it.tags.map((t) => '#' + t).join(' ')].filter(Boolean);
      lines.push(`- [${it.status === 'done' ? 'x' : ' '}] [${it.title.replace(/[[\]]/g, '')}](${it.url}) — ${bits.join(' · ')}${it.notes ? `  \n  _${it.notes}_` : ''}`);
    }
    if (items.length) lines.push('');
  }
  download(`tabshelf_${label}_${localDate()}.md`, lines.join('\n'), 'text/markdown');
  toast('Markdown downloaded');
};

$('#importBtn').onclick = () => $('#importFile').click();
$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let parsed;
  try { parsed = parseImport(await file.text()); }
  catch (err) { toast(`Can’t import: ${err.message}`, 6000); return; }

  const label = await getProfileLabel();
  const otherAccount = parsed.account && parsed.account !== label;
  $('#importSummary').innerHTML = `<div class="summary-box">
    <b>${esc(file.name)}</b><br>${parsed.data.items.length} items · ${parsed.data.categories.length} categories · app v${esc(parsed.data.appVersion)}
    ${parsed.account ? `· from profile <b>${esc(parsed.account)}</b>` : ''}
    ${otherAccount ? `<br>⚠️ This came from a different profile than this one (<b>${esc(label)}</b>).` : ''}
    ${parsed.warnings.length ? `<br>${parsed.warnings.length} problem(s) were fixed automatically:<ul>${parsed.warnings.slice(0, 30).map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
  </div>`;
  $('#importSettingsRow').hidden = !parsed.settings;
  $('#importSettings').checked = false;
  const dlg = $('#importDlg');
  dlg.returnValue = '';
  dlg.showModal();
  dlg.addEventListener('close', async () => {
    if (dlg.returnValue !== 'ok') return;
    const mode = dlg.querySelector('input[name=mode]:checked').value;
    // safety copies before touching anything
    const before = await loadData();
    await chrome.storage.local.set({ preImportSnapshot: before });
    if ((await folderStatus()).state === 'granted') await makeBackup(pretty(before), 'before-import');
    if (mode === 'replace') {
      await change((d) => { d.items = parsed.data.items; d.categories = parsed.data.categories; }, `Replaced with ${parsed.data.items.length} items`);
    } else {
      await change((d) => mergeData(d, parsed.data), (r) => `Merged: ${r.added} added, ${r.replaced} updated, ${r.kept} unchanged`);
    }
    if (parsed.settings && $('#importSettings').checked) {
      const { profileLabel, ...rest } = parsed.settings;
      settings = await saveSettings(rest);
    }
  }, { once: true });
});

// ---------------- events ----------------

$('#views').addEventListener('click', (e) => {
  const a = e.target.closest('[data-view]');
  if (!a) return;
  ui.view = a.dataset.view; ui.category = null;
  savePrefs(); render();
});

$('#tree').addEventListener('click', async (e) => {
  const node = e.target.closest('.node');
  if (!node) return;
  const path = node.dataset.cat;
  const act = e.target.closest('[data-act]')?.dataset.act;
  const tw = e.target.closest('[data-twisty]');
  if (tw && tw.textContent.trim()) { ui.collapsed[path] = !ui.collapsed[path]; savePrefs(); renderTree(); return; }
  if (act === 'addsub') {
    const name = await ask({ title: 'New sub-category', message: `Inside “${path}”. You can type several levels, e.g. Papers/2026`, value: '', okText: 'Create' });
    if (name) { const p = await change((d) => addCategory(d, `${path}/${name}`)); ui.collapsed[path] = false; ui.category = p; savePrefs(); render(); }
    return;
  }
  if (act === 'rename') {
    const to = await ask({ title: 'Rename or move category', message: 'Edit the full path. Change the part before “/” to move it under another parent. Sub-categories and items move with it.', value: path, okText: 'Save' });
    if (to && normalizeCategory(to) !== path) {
      try {
        const n = await change((d) => renameCategory(d, path, to), (n) => `Moved ${n} item(s)`);
        if (ui.category && isUnder(ui.category, path)) ui.category = normalizeCategory(to) + ui.category.slice(path.length);
        savePrefs(); render();
      } catch (err) { toast(err.message, 4000); }
    }
    return;
  }
  if (act === 'delcat') {
    const n = data.items.filter((i) => isUnder(i.category, path)).length;
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : DEFAULT_CATEGORY;
    if (await ask({ title: `Delete “${path}”?`, message: `${n} item(s) inside (including sub-categories) will move to “${path === DEFAULT_CATEGORY ? DEFAULT_CATEGORY : parent}”. No tabs are deleted.`, okText: 'Delete category', danger: true })) {
      await change((d) => deleteCategory(d, path), (r) => `Category deleted · ${r.moved} item(s) moved to ${r.target}`);
      if (ui.category && isUnder(ui.category, path)) ui.category = null;
      savePrefs(); render();
    }
    return;
  }
  ui.category = path; ui.view = 'all'; savePrefs(); render();
});

$('#addRootCat').onclick = async () => {
  const name = await ask({ title: 'New category', message: 'Use “/” for sub-levels, e.g. Learning/AI/Agents', value: '', okText: 'Create' });
  if (name) { const p = await change((d) => addCategory(d, name)); ui.category = p; savePrefs(); render(); }
};

$('#crumbs').addEventListener('click', (e) => {
  const c = e.target.closest('[data-crumb]');
  if (c) { ui.category = c.dataset.crumb; savePrefs(); render(); }
});

$('#list').addEventListener('click', async (e) => {
  const gsel = e.target.closest('[data-groupsel]');
  if (gsel) {
    const ids = $$('.item', gsel.closest('.group')).map((r) => r.dataset.id);
    ids.forEach((id) => (gsel.checked ? selected.add(id) : selected.delete(id)));
    renderList(); return;
  }
  const row = e.target.closest('.item');
  if (!row) return;
  const id = row.dataset.id;
  const it = data.items.find((i) => i.id === id);
  const act = e.target.closest('[data-act]')?.dataset.act;
  switch (act) {
    case 'sel':
      e.target.checked ? selected.add(id) : selected.delete(id);
      row.classList.toggle('selected', e.target.checked); renderBulk(); break;
    case 'open':
      e.preventDefault();
      chrome.tabs.create({ url: it.url, active: !(e.ctrlKey || e.metaKey) });
      if (it.status === 'unread') await change((d) => updateItem(d, id, { status: 'reading' }));
      break;
    case 'status': {
      const next = STATUSES[(STATUSES.indexOf(it.status) + 1) % STATUSES.length];
      await change((d) => updateItem(d, id, { status: next }), next === 'done' ? 'Marked done ✓' : `Marked ${next}`);
      break;
    }
    case 'date': await askDateFor([id], it.targetDate); break;
    case 'edit': openEdit(id); break;
    case 'gocat': ui.category = it.category; ui.view = 'all'; savePrefs(); render(); break;
    case 'del':
      if (await ask({ title: 'Delete this item?', message: it.title, okText: 'Delete', danger: true })) {
        await change((d) => deleteItems(d, [id]), 'Deleted');
      }
      break;
    default:
      if (!e.target.closest('a,button,input')) openEdit(id);
  }
});

// drag & drop to categories
$('#list').addEventListener('dragstart', (e) => {
  const row = e.target.closest('.item');
  if (!row) return;
  const ids = selected.has(row.dataset.id) ? [...selected] : [row.dataset.id];
  e.dataTransfer.setData('application/x-tabshelf', JSON.stringify(ids));
  e.dataTransfer.effectAllowed = 'move';
});
$('#tree').addEventListener('dragover', (e) => {
  const node = e.target.closest('.node');
  if (!node || !e.dataTransfer.types.includes('application/x-tabshelf')) return;
  e.preventDefault();
  $$('.node.drop').forEach((n) => n !== node && n.classList.remove('drop'));
  node.classList.add('drop');
});
$('#tree').addEventListener('dragleave', (e) => e.target.closest('.node')?.classList.remove('drop'));
$('#tree').addEventListener('drop', async (e) => {
  const node = e.target.closest('.node');
  if (!node) return;
  e.preventDefault();
  node.classList.remove('drop');
  const ids = JSON.parse(e.dataTransfer.getData('application/x-tabshelf') || '[]');
  const cat = node.dataset.cat;
  await change((d) => ids.forEach((id) => updateItem(d, id, { category: cat })), `Moved ${ids.length} to ${cat}`);
  selected.clear(); render();
});

// bulk actions
$('#bulkClear').onclick = () => { selected.clear(); renderList(); };
$('#bulkOpen').onclick = async () => {
  const ids = [...selected];
  if (ids.length > 15 && !(await ask({ title: `Open ${ids.length} tabs?`, okText: 'Open all' }))) return;
  for (const id of ids) { const it = data.items.find((i) => i.id === id); chrome.tabs.create({ url: it.url, active: false }); }
  await change((d) => ids.forEach((id) => { const it = d.items.find((i) => i.id === id); if (it?.status === 'unread') updateItem(d, id, { status: 'reading' }); }));
};
$('#bulkMove').onclick = async () => {
  const to = await ask({ title: `Move ${selected.size} item(s) to…`, message: 'Type an existing or new category path.', value: ui.category || settings.defaultCategory, okText: 'Move' });
  if (!to) return;
  const ids = [...selected];
  await change((d) => ids.forEach((id) => updateItem(d, id, { category: to })), `Moved ${ids.length} to ${normalizeCategory(to)}`);
  selected.clear(); render();
};
$('#bulkDate').onclick = () => askDateFor([...selected], '');
$('#bulkDone').onclick = async () => { const ids = [...selected]; await change((d) => ids.forEach((id) => updateItem(d, id, { status: 'done' })), `${ids.length} marked done`); };
$('#bulkUnread').onclick = async () => { const ids = [...selected]; await change((d) => ids.forEach((id) => updateItem(d, id, { status: 'unread' })), `${ids.length} marked unread`); };
$('#bulkDelete').onclick = async () => {
  const ids = [...selected];
  if (await ask({ title: `Delete ${ids.length} item(s)?`, message: 'They will still exist in older backups.', okText: 'Delete', danger: true })) {
    await change((d) => deleteItems(d, ids), `${ids.length} deleted`); selected.clear(); render();
  }
};

// toolbar
let qTimer;
$('#search').addEventListener('input', (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { ui.q = e.target.value.trim(); renderList(); }, 120); });
for (const [id, key] of [['statusFilter', 'status'], ['sortBy', 'sort'], ['groupBy', 'group']]) {
  $('#' + id).addEventListener('change', (e) => { ui[key] = e.target.value; savePrefs(); renderList(); });
}
$('#settingsBtn').onclick = openSettings;
$('#syncChip').onclick = async () => { const st = await syncCheck(); if (st.state === 'in-sync') toast('All saved to your folder'); };

document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && !document.querySelector('dialog[open]')) {
    e.preventDefault(); $('#search').focus();
  }
  if (e.key === 'Escape' && document.activeElement === $('#search')) { $('#search').value = ''; ui.q = ''; renderList(); }
});
document.addEventListener('click', (e) => { const m = $('.menu'); if (m.open && !m.contains(e.target)) m.open = false; });

// Changes made in the popup / by right-click while this page is open
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.data) { data = await loadData(); render(); }
  if (changes.settings) settings = await loadSettings();
  if (changes.syncState && changes.syncState.newValue?.dirty) scheduleSync(1200);
});

// Pick up hand-edits of the JSON file when you come back to this tab
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncCheck(); });
// Day rollover: refresh "today"/"overdue"
setInterval(() => { if (localDate() !== today) render(); }, 60000);

// ---------------- init ----------------

async function init() {
  $('#version').textContent = `v${appVersion()}`;
  const { uiPrefs } = await chrome.storage.local.get('uiPrefs');
  Object.assign(ui, uiPrefs || {});
  $('#statusFilter').value = ui.status; $('#sortBy').value = ui.sort; $('#groupBy').value = ui.group;
  [data, settings] = await Promise.all([loadData(), loadSettings()]);
  if (ui.category && !data.categories.includes(ui.category)) ui.category = null;
  $('#account').textContent = await getProfileLabel();
  render();
  await syncCheck();
  if (location.hash === '#welcome') {
    history.replaceState(null, '', location.pathname);
    toast('Welcome to TabShelf! Start by choosing a folder for your files.', 5000);
  }
}

init().catch((e) => { console.error(e); banner('bad', `Startup error: ${esc(e.message)}`); });
