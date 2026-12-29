// The shared menu (shared/siteMenu.js) as the explorer draws it.
import { MENU, EXPLORER, HOME, localHref, currentItem, readFolds, isOpen, saveFold, openShare } from './shared/siteMenu.js';

const svg = (inner) => `<span class="sm-ico"><svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg></span>`;

function itemHtml(it) {
  if (it.sep) return '<hr class="sm-sep">';
  const label = `<span class="sm-label">${it.label}</span>`;
  if (it.action === 'share') return `<button class="sm-item" type="button" data-share title="${it.label}">${svg(it.icon)}${label}</button>`;
  return `<a class="sm-item" data-href="${it.href}" href="${localHref(it.href, EXPLORER)}" title="${it.label}${it.newTab ? ' (opens in a new tab)' : ''}"${it.newTab ? ' target="_blank" rel="noopener"' : ''}>${svg(it.icon)}${label}${it.newTab ? '<span class="sm-out" aria-hidden="true">\u2197</span>' : ''}</a>`;
}

export function menuHtml() {
  return `<aside class="sm" id="sidebar">
    <a class="sm-brand" href="${HOME}" title="mersennet.com"><img src="/assets/logo.png" width="30" height="30" alt=""><span>MERSENNET</span></a>
    <nav class="sm-nav" aria-label="Main">${MENU.map((g) => `<div class="sm-group" data-group="${g.id}">
      <button class="sm-head" type="button" aria-controls="sm-${g.id}">${svg('<path d="m9 6 6 6-6 6"/>')}<span class="sm-label">${g.label}</span></button>
      <div class="sm-items" id="sm-${g.id}">${g.items.map(itemHtml).join('')}</div></div>`).join('')}</nav>
  </aside>`;
}

// A record under a page (/validators/<address>) marks that page's item. The shared menu's
// `also` prefixes do the same for other pages; this one is the explorer's own.
const RECORDS_UNDER = ['/validators'];
const pageOf = (path) => RECORDS_UNDER.find((p) => path.startsWith(`${p}/`)) || path;

/** Mark the open page and show its group. The router calls it on every navigation. */
export function updateMenu() {
  const here = currentItem(EXPLORER, pageOf(location.pathname));
  const folds = readFolds(document.cookie);
  document.querySelectorAll('.sm-group').forEach((g) => {
    const open = isOpen(folds, g.dataset.group, here && here.group);
    g.classList.toggle('open', open);
    g.querySelector('.sm-head').setAttribute('aria-expanded', String(open));
  });
  document.querySelectorAll('.sm-item[data-href]').forEach((a) => {
    const on = !!here && a.dataset.href === here.href;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  document.querySelector('.sm-item.active')?.scrollIntoView({ block: 'nearest' }); // a long menu on a small screen
}

export function wireMenu() {
  document.getElementById('sidebar').addEventListener('click', (e) => {
    if (e.target.closest('[data-share]')) { openShare(); return; }
    const head = e.target.closest('.sm-head');
    if (!head) return;
    const g = head.closest('.sm-group');
    saveFold(g.dataset.group, !g.classList.contains('open'));
    updateMenu();
  });
}
