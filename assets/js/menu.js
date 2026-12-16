// ONE MENU ON EVERY SITE (Dec 2026, a community admin: "two different menus is
// very confusing"). The explorer and the trading terminal show the same groups,
// links, icons, order and width: Trade, Earn, Explorer, More. The terminal's
// copy is trade/web/src/components/layout/Sidebar.tsx: change both together.
// The other site's groups are folded to one line; unfolding one is remembered
// on both sites in a cookie for .mersennet.com (terminal: lib/menuFold.ts).
import { CONFIG } from './config.js';
import { icon } from './ui.js';

const T = CONFIG.links.trade;
const svg = (inner) => `<svg class="ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;

const MENU = [
  { id: 'trade', label: 'Trade', home: `${T}/trade`, icon: '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM17.5 14v7M14 17.5h7"/>', items: [
    { label: 'Trade', href: `${T}/trade`, icon: '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM17.5 14v7M14 17.5h7"/>' },
    { label: 'Markets', href: `${T}/markets`, icon: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>' },
    { label: 'Portfolio', href: `${T}/portfolio`, icon: '<path d="M21 12V7H5a2 2 0 0 1 0-4h14v4"/><path d="M3 5v14a2 2 0 0 0 2 2h16v-5"/><path d="M18 12a2 2 0 0 0 0 4h4v-4Z"/>' },
    { label: 'Account', href: `${T}/account`, icon: '<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/>' },
    { label: 'Analytics', href: `${T}/analytics`, icon: '<path d="M21 12a9 9 0 1 1-9-9"/><path d="M21 3v6h-6"/><path d="M12 7v5l3 2"/>' },
  ] },
  { id: 'earn', label: 'Earn', home: `${T}/staking`, icon: '<path d="M12 2 2 7l10 5 10-5-10-5Z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>', items: [
    { label: 'Maker Vault', href: `${T}/vault`, icon: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="12" cy="12" r="4"/><path d="M12 8v8M8 12h8"/>' },
    { label: 'Staking', href: `${T}/staking`, icon: '<path d="M12 2 2 7l10 5 10-5-10-5Z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>' },
    { label: 'Points', href: `${T}/points`, icon: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>' },
    { label: 'Referrals', href: `${T}/referrals`, icon: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>' },
    { label: 'Leaderboard', href: `${T}/leaderboard`, icon: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5C7 4 6 9 6 9ZM18 9h1.5a2.5 2.5 0 0 0 0-5C17 4 18 9 18 9Z"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>' },
    { label: 'Competitions', href: `${T}/competitions`, icon: '<circle cx="12" cy="8" r="6"/><path d="M15.5 13 17 22l-5-3-5 3 1.5-9"/>' },
  ] },
  { id: 'explorer', label: 'Explorer', items: [
    { label: 'Overview', mod: 'home', href: '/', icon: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>' },
    { label: 'Blocks', mod: 'blocks', href: '/blocks', icon: '<path d="M12 2 3 7l9 5 9-5-9-5Z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>' },
    { label: 'Transactions', mod: 'txs', href: '/txs', icon: '<path d="M7 7h11l-3-3"/><path d="M17 17H6l3 3"/>' },
    { label: 'Accounts', mod: 'accounts', href: '/accounts', icon: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.5 3-6 7-6s7 2.5 7 6"/>' },
    { label: 'Validators', mod: 'validators', href: '/validators', icon: '<path d="M12 2 4 6v6c0 5 3.5 8 8 10 4.5-2 8-5 8-10V6l-8-4Z"/><path d="m9 12 2 2 4-4"/>' },
    { label: 'Order books', mod: 'clob', href: '/clob', icon: '<path d="M3 3v18h18"/><rect x="6" y="10" width="3" height="8"/><rect x="11" y="6" width="3" height="12"/><rect x="16" y="13" width="3" height="5"/>' },
    { label: 'Network', mod: 'network', href: '/network', icon: '<circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="19" r="2.5"/><circle cx="19" cy="19" r="2.5"/><path d="M12 7.5 6 16.5M12 7.5l6 9"/>' },
    { label: 'Tokenomics', mod: 'tokenomics', href: '/tokenomics', icon: '<ellipse cx="9" cy="6" rx="6" ry="3"/><path d="M3 6v6c0 1.7 2.7 3 6 3s6-1.3 6-3"/><path d="M15 12v6c0 1.7-2.7 3-6 3s-6-1.3-6-3"/>' },
    { label: 'Upgrades', mod: 'upgrades', href: '/upgrades', icon: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/>' },
    { label: 'Privacy hub', mod: 'privacy', href: '/privacy', icon: '<path d="M12 2 4 6v6c0 5 3.5 8 8 10 4.5-2 8-5 8-10V6l-8-4Z"/><circle cx="12" cy="11" r="2.4"/><path d="M12 13.4V17"/>' },
    { label: 'Verifiable chain', mod: 'verify', href: '/verify', icon: '<path d="M9 3h6l4 4v14H5V3Z"/><path d="m9 14 2 2 4-4"/>' },
  ] },
  { id: 'more', label: 'More', last: true, items: [
    { label: 'Stats', href: `${T}/stats`, icon: '<path d="M3 20h18M6 16V10M11 16V4M16 16v-7M21 16v-3"/>' },
    { label: 'Large trades', href: `${T}/whales`, icon: '<path d="M3 17h4l3-9 4 13 3-8h4"/>' },
    { label: 'Feedback', href: `${T}/feedback`, icon: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>' },
    { label: 'API', href: `${T}/api`, icon: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>' },
    { label: 'Faucet', href: CONFIG.links.faucet, newTab: true, icon: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11Z"/>' },
    { label: 'Docs', href: CONFIG.links.docs, newTab: true, icon: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2V5Z"/><path d="M19 19v2H6"/>' },
    { label: 'Status', href: 'https://status.mersennet.com', newTab: true, icon: '<path d="M3 12h4l2-6 4 12 2-6h6"/>' },
  ] },
];

const COOKIE = 'mersennet_menu';
const openGroups = () => {
  const m = document.cookie.match(/(?:^|;\s*)mersennet_menu=([a-z.]*)/);
  return m && m[1] ? m[1].split('.').filter(Boolean) : [];
};
function saveOpen(open) {
  const h = location.hostname;
  const shared = h === 'mersennet.com' || h.endsWith('.mersennet.com');
  document.cookie = `${COOKIE}=${open.join('.')}; path=/; max-age=31536000; samesite=lax${shared ? '; domain=.mersennet.com; secure' : ''}`;
}

const link = (n) => `<a class="nav-item"${n.mod ? ` data-route="${n.mod}"` : ''} href="${n.href}" title="${n.label}${n.newTab ? ' (opens in a new tab)' : ''}"${n.newTab ? ' target="_blank" rel="noopener"' : ''}>${svg(n.icon)}<span class="nav-label">${n.label}</span></a>`;

/** The menu's HTML. Links to the explorer's own pages carry data-route (the router marks the open one). */
export function menuHtml() {
  const open = openGroups();
  return `<nav class="menu" aria-label="Main">${MENU.map((g) => {
    if (!g.home) return `<div class="nav-group${g.last ? ' last' : ''}" role="group" aria-label="${g.label}">
      <div class="nav-section-label">${g.label}</div>${g.items.map(link).join('')}</div>`;
    const on = open.includes(g.id);
    return `<div class="nav-group fold${on ? ' open' : ''}" role="group" aria-label="${g.label}" data-group="${g.id}">
      <div class="nav-fold">${link({ label: g.label, href: g.home, icon: g.icon })}
        <button class="nav-toggle" type="button" aria-expanded="${on}" aria-label="Show or fold the ${g.label} links">${icon('chevron', 14)}</button></div>
      <div class="nav-fold-items">${g.items.map(link).join('')}</div></div>`;
  }).join('')}</nav>`;
}

/** Folding and unfolding, remembered for both sites. */
export function wireMenu(root) {
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-toggle');
    if (!btn) return;
    const g = btn.closest('.nav-group');
    const on = g.classList.toggle('open');
    btn.setAttribute('aria-expanded', String(on));
    saveOpen(on ? [...new Set([...openGroups(), g.dataset.group])] : openGroups().filter((x) => x !== g.dataset.group));
  });
}
