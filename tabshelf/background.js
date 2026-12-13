// TabShelf background service worker:
//  - remembers when each tab/page was opened (for "date opened")
//  - right-click "Save to TabShelf"
//  - badge with the number of items overdue or due today
// Data written here is marked "unsynced"; the popup/manager writes it to your folder.

import {
  loadData, mutate, upsertItems, loadSettings, localDate, addDays, dueState, nowIso, getSyncState
} from './lib/store.js';

// ---------- opened-time tracking (chrome.storage.session survives SW restarts) ----------

async function getOpened() {
  return (await chrome.storage.session.get('openedAt')).openedAt || {};
}
async function setOpened(tabId, iso) {
  const m = await getOpened();
  if (iso) m[tabId] = iso; else delete m[tabId];
  await chrome.storage.session.set({ openedAt: m });
}

chrome.tabs.onCreated.addListener((tab) => setOpened(tab.id, nowIso()));
chrome.tabs.onRemoved.addListener((tabId) => setOpened(tabId, null));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) setOpened(tabId, nowIso()); // navigated to a new page
});

// ---------- install / update ----------

chrome.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'save-page', title: 'Save this page to TabShelf', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'save-link', title: 'Save link to TabShelf', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'open-manager', title: 'Open TabShelf manager', contexts: ['action'] });
  });
  chrome.alarms.create('badge', { periodInMinutes: 30 });
  if (reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('manager/manager.html#welcome') });
  if (reason === 'update') console.log(`TabShelf updated ${previousVersion} → ${chrome.runtime.getManifest().version}`);
  updateBadge();
});
chrome.runtime.onStartup.addListener(updateBadge);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'badge') updateBadge(); });

chrome.commands.onCommand.addListener((cmd) => { if (cmd === 'open-manager') openManager(); });

function openManager() {
  chrome.tabs.create({ url: chrome.runtime.getURL('manager/manager.html') });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'open-manager') return openManager();
  const s = await loadSettings();
  const target = s.defaultTargetDays ? addDays(localDate(), s.defaultTargetDays) : '';
  let item;
  if (info.menuItemId === 'save-link') {
    item = { url: info.linkUrl, title: info.selectionText || info.linkUrl, openedAt: nowIso() };
  } else {
    const opened = (await getOpened())[tab.id];
    item = { url: tab.url, title: tab.title, openedAt: opened || (tab.lastAccessed ? new Date(tab.lastAccessed).toISOString() : nowIso()) };
  }
  await mutate((d) => upsertItems(d, [{ ...item, category: s.defaultCategory, targetDate: target }]));
  flash(tab?.id, '✓');
});

function flash(tabId, text) {
  chrome.action.setBadgeText({ text, tabId });
  chrome.action.setBadgeBackgroundColor({ color: '#16a34a', tabId });
  setTimeout(() => chrome.action.setBadgeText({ text: '', tabId }), 1500);
}

// ---------- badge ----------

async function updateBadge() {
  const [data, s, sync] = await Promise.all([loadData(), loadSettings(), getSyncState()]);
  const today = localDate();
  const due = data.items.filter((i) => ['overdue', 'today'].includes(dueState(i, today))).length;
  const overdue = data.items.filter((i) => dueState(i, today) === 'overdue').length;
  await chrome.action.setBadgeText({ text: s.showBadge && due ? String(due) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: overdue ? '#dc2626' : '#d97706' });
  await chrome.action.setTitle({
    title: `TabShelf v${chrome.runtime.getManifest().version}\n${overdue} overdue · ${due - overdue} due today` +
      (sync.dirty ? '\n• Changes not yet saved to your folder' : '')
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.data || changes.settings || changes.syncState)) updateBadge();
});

// Messages from pages
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'getOpenedAt') { getOpened().then((m) => reply(m)); return true; }
  if (msg?.type === 'openManager') { openManager(); reply(true); }
});
