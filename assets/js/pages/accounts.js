// Addresses: every address in the index, by number of transactions or by MRSN
// balance (?sort=balance). When the indexer is offline the page degrades to a "notable addresses" view (known contracts +
// validators from RPC) so it is never blank. RPC-first / progressive.
import { CONFIG, KNOWN_CONTRACTS } from '../config.js';
import { getValidators } from '../rpc.js';
import { api } from '../api.js';
import { render, icon, addrLink, skeletonRows, emptyState } from '../ui.js';
import { compact, fmtMrsn, fmtNum, hexToBig, timeAgo, esc } from '../format.js';

const PAGE = 50;

export default async function accounts() {
  let sort = new URLSearchParams(location.search).get('sort') === 'balance' ? 'balance' : 'activity';
  let page = 1;
  render(`
    <div class="crumbs"><a href="/">Home</a> <span>/</span> <span>Addresses</span></div>
    <div class="page-head">
      <h1>Addresses</h1>
      <div class="sub">Every address seen on ${esc(CONFIG.chainName)}, by number of transactions or by MRSN balance. Staked MRSN and trading collateral are held by the staking and order-book contracts, so they count there, not in the owner's balance.</div>
    </div>
    <div id="notice"></div>
    <div class="card">
      <div class="card-title">
        <span class="sorts" role="group" aria-label="Sort by">
          <button class="btn" data-sort="activity">Most active</button>
          <button class="btn" data-sort="balance">Largest balance</button>
        </span>
        <span class="badge neutral" id="countBadge"></span>
      </div>
      <div style="overflow-x:auto"><table class="tbl">
        <thead><tr><th style="width:64px">Rank</th><th>Address</th><th class="num">Transactions</th><th class="num">Balance</th></tr></thead>
        <tbody id="rows">${skeletonRows(12, 4)}</tbody>
      </table></div>
      <div class="pager" id="pager" style="display:none"></div>
    </div>`);

  let alive = true;
  let turn = 0;
  await api.probe();
  if (!alive) return;

  if (api.available) {
    const load = async () => {
      const mine = ++turn;
      document.querySelectorAll('[data-sort]').forEach((b) => {
        b.classList.toggle('primary', b.dataset.sort === sort);
        b.setAttribute('aria-pressed', String(b.dataset.sort === sort));
      });
      const data = await api.topAccounts(PAGE, sort, page);
      if (!alive || mine !== turn) return;
      const rowsEl = document.getElementById('rows');
      const badge = document.getElementById('countBadge');
      if (!rowsEl) return;
      const list = data && Array.isArray(data.accounts) ? data.accounts : [];
      if (!list.length) {
        rowsEl.innerHTML = `<tr><td colspan="4">${emptyState('The ranking is not ready', 'The indexer is still preparing it. Please try again in a few minutes.', 'account')}</td></tr>`;
        return;
      }
      if (badge) badge.textContent = `${fmtNum(data.total)} addresses · balances ${timeAgo(data.balancesAt)}`;
      const first = (page - 1) * PAGE;
      rowsEl.innerHTML = list.map((a, i) => {
        const known = KNOWN_CONTRACTS[(a.addr || '').toLowerCase()];
        return `<tr>
          <td><span class="rank-medal ${first + i < 3 ? 'top' : ''}">${first + i + 1}</span></td>
          <td><div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">${addrLink(a.addr, { short: false })}${known ? `<span class="badge ${known.kind === 'privacy' ? 'teal' : 'accent'}">${esc(known.name)}</span>` : ''}</div></td>
          <td class="num">${fmtNum(a.tx_count)}</td>
          <td class="num">${fmtMrsn(a.balance, 2)} <span style="color:var(--text-3)">MRSN</span></td>
        </tr>`;
      }).join('');
      const pages = Math.max(1, Math.ceil(data.total / PAGE));
      const p = document.getElementById('pager');
      if (p) {
        p.style.display = pages > 1 ? 'flex' : 'none';
        p.innerHTML = `
          <button class="btn sq" id="prevBtn" ${page > 1 ? '' : 'disabled'} aria-label="Previous">${icon('arrow', 14, 'flip')}</button>
          <span style="color:var(--text-2);font-size:var(--fs-sm)">Page ${page} / ${fmtNum(pages)}</span>
          <button class="btn sq" id="nextBtn" ${page < pages ? '' : 'disabled'} aria-label="Next">${icon('arrow', 14)}</button>`;
        document.getElementById('prevBtn').onclick = () => { page--; load(); };
        document.getElementById('nextBtn').onclick = () => { page++; load(); };
      }
    };
    document.querySelectorAll('[data-sort]').forEach((b) => {
      b.onclick = () => {
        if (sort === b.dataset.sort) return;
        sort = b.dataset.sort; page = 1;
        history.replaceState(history.state, '', sort === 'balance' ? '/accounts?sort=balance' : '/accounts');
        load();
      };
    });
    await load();
    return cleanup;
  }

  // --- indexer offline: notable addresses fallback (never blank) ---
  const notice = document.getElementById('notice');
  if (notice) notice.innerHTML = `<div class="banner info" style="margin-bottom:14px">${icon('network', 16)} Indexer offline: the activity ranking needs the indexer. Showing notable on-chain addresses instead.</div>`;

  const known = Object.entries(KNOWN_CONTRACTS);
  const vals = await getValidators();
  if (!alive) return;
  const validators = Array.isArray(vals) ? vals.slice().sort((a, b) => (hexToBig(b.stake) > hexToBig(a.stake) ? 1 : -1)) : [];

  const card = document.getElementById('rows')?.closest('.card');
  if (card) card.outerHTML = `
    <div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>${icon('blocks', 16)} Native contracts</span><span class="badge accent">${known.length}</span></div>
      <table class="tbl"><tbody>${
        known.map(([addr, k]) => `<tr>
          <td>${addrLink(addr, { short: false })}</td>
          <td><span class="badge ${k.kind === 'privacy' ? 'teal' : 'accent'}">${esc(k.name)}</span></td>
          <td style="color:var(--text-3);font-size:var(--fs-sm)">${esc(k.note || '')}</td>
        </tr>`).join('')
      }</tbody></table>
    </div>
    <div class="card">
      <div class="card-title"><span>${icon('validators', 16)} Validators</span><span class="badge neutral">${validators.length}${validators.length ? '' : ' · n/a'}</span></div>
      <table class="tbl">
        <thead><tr><th style="width:64px">Rank</th><th>Validator</th><th class="num">Stake (MRSN)</th></tr></thead>
        <tbody>${
          validators.length
            ? validators.map((v, i) => `<tr>
                <td><span class="rank-medal ${i < 3 ? 'top' : ''}">${i + 1}</span></td>
                <td>${addrLink(v.address, { short: false })}</td>
                <td class="num">${compact(Number(hexToBig(v.stake) / (10n ** BigInt(CONFIG.decimals))))}</td>
              </tr>`).join('')
            : `<tr><td colspan="3">${emptyState('Validator set unavailable', 'The node did not return a validator set.', 'validators')}</td></tr>`
        }</tbody>
      </table>
    </div>`;

  function cleanup() { alive = false; }
  return cleanup;
}
