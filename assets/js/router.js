// Path router (History API). Routes map a pattern (with :params) to a lazy page
// module under ./pages/. Each page module default-exports async (params) =>
// (cleanupFn|void). The router runs the previous page's cleanup before
// rendering the next. Legacy "#/x" URLs are redirected to clean "/x" paths.
import { updateMenu } from './menu.js';

const ROUTES = [
  { p: '', mod: 'home' },
  { p: 'blocks', mod: 'blocks' },
  { p: 'block/:id', mod: 'block' },
  { p: 'txs', mod: 'txs' },
  { p: 'tx/:hash', mod: 'tx' },
  { p: 'address/:addr', mod: 'address' },
  { p: 'accounts', mod: 'accounts' },
  { p: 'validators', mod: 'validators' },
  { p: 'validators/:addr', mod: 'validators' },
  { p: 'clob', mod: 'clob' },
  { p: 'clob/:market', mod: 'clob' },
  { p: 'privacy', mod: 'privacy' },
  { p: 'verify', mod: 'verify' },
  { p: 'verify/:block', mod: 'verify' },
  { p: 'tokenomics', mod: 'tokenomics' },
  { p: 'network', mod: 'network' },
  { p: 'upgrades', mod: 'upgrades' },
  { p: 'search/:q', mod: 'search' },
];

function compile(pattern) {
  const keys = [];
  const rx = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  return { rx, keys };
}
const COMPILED = ROUTES.map((r) => ({ ...r, ...compile(r.p) }));

let _cleanup = null;
let _token = 0;

// index.html carries the home page's description; the others are set per route.
let HOME_DESCRIPTION = '';
const DESCRIPTIONS = {
  blocks: 'Latest Mersennet testnet blocks, live: proposer, transactions, gas and age.',
  block: 'A Mersennet testnet block: header, proposer, transactions and state root.',
  txs: 'Latest Mersennet testnet transactions, live.',
  tx: 'A Mersennet testnet transaction: status, method, value, fee and logs.',
  address: 'A Mersennet testnet address: balance, transactions, token transfers and staking.',
  accounts: 'Top Mersennet testnet accounts by MRSN balance.',
  validators: 'Mersennet validator scorecard: every validator ranked by uptime (own turns proposed), with status, stake, missed turns and builds.',
  clob: 'The native on-chain order books of Mersennet: depth, trades and markets.',
  privacy: 'The Mersennet privacy hub: the shielded pool, shielded order book and disclosure grants of the privacy hard fork.',
  verify: 'Verify Mersennet state proofs yourself, block by block.',
  tokenomics: 'MRSN supply cap, emission schedule and halvings.',
  network: 'Mersennet network status: nodes, peers, client versions and block time.',
  upgrades: 'Mersennet protocol upgrades: upcoming heights with live estimates, completed ones against their estimates.',
  search: 'Search Mersennet blocks, transactions, addresses and tokens.',
};

function parsePath() {
  let p = location.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  return decodeURIComponent(p);
}

// Every data table scrolls sideways on narrow screens. Pages render tables
// in many places (and re-render them on live updates), so instead of wrapping
// each by hand a MutationObserver wraps any new `table.tbl` whose parent is
// not already a horizontal scroller. Rows keep full width on wide screens.
function wrapTables(root) {
  root.querySelectorAll('table.tbl').forEach((t) => {
    const parent = t.parentElement;
    if (!parent || parent.classList.contains('tbl-wrap')) return;
    const style = getComputedStyle(parent);
    if (/auto|scroll/.test(style.overflowX)) return;
    const wrap = document.createElement('div');
    wrap.className = 'tbl-wrap';
    parent.insertBefore(wrap, t);
    wrap.appendChild(t);
  });
}
let _tableObserver = null;
function observeTables() {
  if (_tableObserver) return;
  const view = document.getElementById('view');
  if (!view) return;
  _tableObserver = new MutationObserver(() => wrapTables(view));
  _tableObserver.observe(view, { childList: true, subtree: true });
}

async function dispatch() {
  observeTables();
  const path = parsePath();
  const my = ++_token;
  let matched = null, params = {};
  for (const r of COMPILED) {
    const m = path.match(r.rx);
    if (m) { matched = r; r.keys.forEach((k, i) => (params[k] = m[i + 1])); break; }
  }
  // run prior cleanup
  try { if (typeof _cleanup === 'function') _cleanup(); } catch {}
  _cleanup = null;
  // nav highlight
  updateMenu();
  window.scrollTo(0, 0);
  // Distinct tab title per route (pages may refine it, e.g. block number).
  const TITLES = { home: 'Explorer', blocks: 'Blocks', block: 'Block', txs: 'Transactions', tx: 'Transaction', address: 'Address', accounts: 'Addresses', validators: 'Validators', clob: 'Order books', privacy: 'Privacy hub', verify: 'Verifiable chain', tokenomics: 'Tokenomics', network: 'Network Specs', upgrades: 'Protocol upgrades', search: 'Search' };
  const t = matched ? TITLES[matched.mod] : 'Not found';
  const detail = matched && (params.id || params.hash || params.addr || params.market || params.block || params.q);
  document.title = `${t}${detail ? ' ' + String(detail).slice(0, 18) : ''} · Mersennet Explorer`;
  const canon = document.querySelector('link[rel="canonical"]');
  if (canon) canon.href = 'https://explorer.mersennet.com/' + (matched ? encodeURI(path) : '');
  const desc = document.querySelector('meta[name="description"]');
  if (desc) {
    if (!HOME_DESCRIPTION) HOME_DESCRIPTION = desc.content;
    desc.content = (matched && DESCRIPTIONS[matched.mod]) || HOME_DESCRIPTION;
  }
  const root = document.getElementById('view');
  if (!matched) { root.innerHTML = ''; const m = await import('./pages/notfound.js').catch(() => null);
    if (m) m.default(); else root.innerHTML = '<div class="empty">Page not found</div>'; return; }
  try {
    const mod = await import(`./pages/${matched.mod}.js`);
    if (my !== _token) return; // a newer navigation superseded this one
    const cleanup = await mod.default(params);
    if (my === _token && typeof cleanup === 'function') _cleanup = cleanup;
  } catch (e) {
    if (my !== _token) return;
    root.innerHTML = `<div class="empty"><div>Failed to load this page.</div><div style="font-size:12px;margin-top:6px;color:var(--text-3)">${(e && e.message) || e}</div></div>`;
    console.error('[router]', matched.mod, e);
  }
}

// Intercept same-origin link clicks so navigation stays client-side (no full
// page reload). External links, downloads, new-tab clicks pass through.
function onLinkClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest('a');
  if (!a || a.target === '_blank' || a.hasAttribute('download') || a.getAttribute('rel') === 'external') return;
  const href = a.getAttribute('href') || '';
  // Legacy hash links ("#/x") — normalize to a clean path.
  if (href.startsWith('#/')) {
    e.preventDefault();
    history.pushState(null, '', href.slice(1) || '/');
    dispatch();
    return;
  }
  if (!href.startsWith('/')) return; // external / protocol links
  if (a.origin && a.origin !== location.origin) return;
  e.preventDefault();
  if (a.pathname + a.search !== location.pathname + location.search) {
    history.pushState(null, '', a.pathname + a.search);
  }
  dispatch();
}

export function startRouter() {
  // Back-compat: redirect "#/block/5" style URLs to "/block/5".
  if (location.hash.startsWith('#/')) {
    history.replaceState(null, '', location.hash.slice(1) || '/');
  }
  window.addEventListener('popstate', dispatch);
  document.addEventListener('click', onLinkClick);
  dispatch();
}

export function navigate(path) {
  const clean = '/' + String(path || '').replace(/^#?\/?/, '');
  if (clean !== location.pathname + location.search) history.pushState(null, '', clean);
  dispatch();
}
