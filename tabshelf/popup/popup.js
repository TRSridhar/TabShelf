import {
  loadData, mutate, upsertItems, findByUrl, loadSettings, saveSettings, localDate, addDays,
  dueState, nowIso, normalizeCategory, appVersion, getProfileLabel
} from '../lib/store.js';
import { autoSync } from '../lib/sync.js';
import { $, esc, faviconUrl, toast, isSavableUrl, prettyDate } from '../lib/ui.js';

let tab, settings, windowTabs = [];

const SYNC_TEXT = {
  'in-sync': ['ok', 'Saved to your folder'],
  'app-newer': ['warn', 'Not yet written to folder'],
  missing: ['warn', 'Data file will be created'],
  'no-folder': ['warn', 'No folder chosen yet — open shelf → Settings'],
  'no-permission': ['warn', 'Folder needs permission — open shelf'],
  'no-support': ['bad', 'Folder sync not supported here'],
  'file-newer': ['warn', 'File changed outside — open shelf'],
  conflict: ['bad', 'Conflict with file — open shelf'],
  corrupt: ['bad', 'Data file is damaged — open shelf'],
  error: ['bad', 'Sync error — open shelf']
};

function showSync(state) {
  const [cls, text] = SYNC_TEXT[state] || ['', state];
  $('#syncDot').className = `dot ${cls}`;
  $('#syncText').textContent = text;
}

async function openedAtFor(t) {
  try {
    const m = (await chrome.storage.session.get('openedAt')).openedAt || {};
    if (m[t.id]) return m[t.id];
  } catch { /* ignore */ }
  return t.lastAccessed ? new Date(t.lastAccessed).toISOString() : nowIso();
}

function setTarget(days) {
  $('#target').value = days === '' || days == null ? '' : addDays(localDate(), Number(days));
}

async function render() {
  const data = await loadData();
  const today = localDate();

  $('#categories').innerHTML = data.categories.map((c) => `<option value="${esc(c)}">`).join('');

  const existing = tab && findByUrl(data, tab.url);
  if (existing) {
    $('#exists').hidden = false;
    $('#exists').textContent = `Already on your shelf in “${existing.category}” · saved ${prettyDate(existing.savedAt)}. Saving will update it.`;
    $('#title').value = existing.title;
    $('#category').value = existing.category;
    $('#target').value = existing.targetDate;
    $('#tags').value = existing.tags.join(', ');
    $('#notes').value = existing.notes;
    $('#saveOne').textContent = 'Update';
  }

  const counts = { unread: 0, overdue: 0, today: 0, week: 0 };
  for (const it of data.items) {
    if (it.status !== 'done') counts.unread++;
    const d = dueState(it, today);
    if (d in counts) counts[d]++;
  }
  $('#stats').innerHTML =
    `<span class="chip">${counts.unread} to read</span>` +
    (counts.overdue ? `<span class="chip overdue">${counts.overdue} overdue</span>` : '') +
    (counts.today ? `<span class="chip today">${counts.today} due today</span>` : '') +
    (counts.week ? `<span class="chip week">${counts.week} this week</span>` : '');
}

async function init() {
  $('#version').textContent = `v${appVersion()}`;
  settings = await loadSettings();
  $('#account').textContent = await getProfileLabel();

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  windowTabs = (await chrome.tabs.query({ currentWindow: true })).filter((t) => isSavableUrl(t.url));
  $('#tabCount').textContent = `(${windowTabs.length})`;

  const { lastCategory } = await chrome.storage.local.get('lastCategory');
  $('#category').value = lastCategory || settings.defaultCategory;
  setTarget(settings.defaultTargetDays || '');
  $('#closeAfter').checked = settings.closeTabAfterSave;

  if (tab && isSavableUrl(tab.url)) {
    $('#title').value = tab.title || tab.url;
    $('#url').textContent = tab.url;
    $('#fav').src = faviconUrl(tab.url);
  } else {
    $('#title').value = 'This page can’t be saved';
    $('#title').disabled = true;
    $('#saveOne').disabled = true;
    $('#url').textContent = tab?.url || '';
  }

  await render();
  showSync('…');
  const st = await autoSync();
  showSync(st.state);
  if (st.pulled) await render();
}

function formValues() {
  return {
    category: normalizeCategory($('#category').value || settings.defaultCategory),
    targetDate: $('#target').value || '',
    tags: $('#tags').value,
    notes: $('#notes').value
  };
}

async function afterSave(msg, tabIdsToClose) {
  const v = formValues();
  await chrome.storage.local.set({ lastCategory: v.category });
  if ($('#closeAfter').checked !== settings.closeTabAfterSave) {
    settings = await saveSettings({ closeTabAfterSave: $('#closeAfter').checked });
  }
  const st = await autoSync();
  showSync(st.state);
  toast(msg);
  await render();
  if ($('#closeAfter').checked && tabIdsToClose.length) {
    const all = await chrome.tabs.query({ currentWindow: true });
    if (all.length <= tabIdsToClose.length) await chrome.tabs.create({});
    await chrome.tabs.remove(tabIdsToClose);
  }
  setTimeout(() => window.close(), 900);
}

$('#quick').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-days]');
  if (b) setTarget(b.dataset.days);
});

$('#saveOne').addEventListener('click', async () => {
  const v = formValues();
  const item = { ...v, url: tab.url, title: $('#title').value.trim() || tab.title, openedAt: await openedAtFor(tab) };
  const data = await loadData();
  if (findByUrl(data, tab.url)) delete item.openedAt; // keep the original opened date
  const r = await mutate((d) => upsertItems(d, [item]));
  await afterSave(r.added ? `Saved to ${v.category}` : 'Updated', [tab.id]);
});

$('#saveAll').addEventListener('click', async () => {
  const v = formValues();
  const data = await loadData();
  const fresh = windowTabs.filter((t) => !findByUrl(data, t.url));
  const items = [];
  for (const t of fresh) {
    items.push({ url: t.url, title: t.title, category: v.category, targetDate: v.targetDate, tags: v.tags, openedAt: await openedAtFor(t) });
  }
  const r = await mutate((d) => upsertItems(d, items));
  const skipped = windowTabs.length - fresh.length;
  await afterSave(`Saved ${r.added} tab${r.added === 1 ? '' : 's'} to ${v.category}` + (skipped ? ` · ${skipped} already saved` : ''),
    windowTabs.map((t) => t.id));
});

$('#openManager').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('manager/manager.html') });
  window.close();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#saveOne').click();
});

init();
