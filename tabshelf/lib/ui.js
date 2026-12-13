// Small DOM helpers shared by popup and manager.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function faviconUrl(pageUrl, size = 32) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl);
  u.searchParams.set('size', String(size));
  return u.toString();
}

export function domain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

let toastTimer;
export function toast(msg, ms = 2600) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

const fmtDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const fmtShort = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });

export function prettyDate(isoOrDate, short = false) {
  if (!isoOrDate) return '';
  const d = isoOrDate.length === 10 ? new Date(isoOrDate + 'T00:00:00') : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return '';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return (short || sameYear ? fmtShort : fmtDate).format(d);
}

export function relDue(targetDate, today) {
  if (!targetDate) return '';
  const a = new Date(today + 'T00:00:00'), b = new Date(targetDate + 'T00:00:00');
  const days = Math.round((b - a) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  return days < 0 ? `${-days}d overdue` : `in ${days}d`;
}

export function isSavableUrl(url) {
  return /^(https?|file|ftp):/i.test(url || '');
}
