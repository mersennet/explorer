// Validators: a scorecard of every registered validator, ranked by how reliably it
// proposes the blocks of its own turns. Live facts come from the node
// (`mersennet_validatorSet`: status, stake, this epoch's counters); uptime over epochs,
// 7 and 30 days comes from the explorer's indexer, which works out from the blocks whose
// turn each height was (the round-0 leader, as the node elects it) and checks its counts
// against the node's (indexer.js, "Validators: leader turns"). Builds come from the
// network's build check (the trade API asks every reachable node which build it runs).
// Without the indexer the page shows what the node reports for the current epoch.
import { CONFIG } from '../config.js';
import { getBlockNumber, rpcBatch, rpcSafe } from '../rpc.js';
import { api } from '../api.js';
import { ws } from '../ws.js';
import { render, icon, addrLink, copyBtn, emptyState, buildMarker } from '../ui.js';
import { fmtNum, fmtMrsn, fmtUtcShort, fmtEta, traderNote, compact, hexToBig, hexToNum, timeAgo, esc } from '../format.js';

const WEI = 10n ** 18n;
const SAMPLE = 120;        // recent blocks for the measured block time and the strip
const STRIP = 48;          // blocks shown in the live proposer strip
const REFRESH_MS = 30_000; // the table follows the chain at this pace
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const lower = (a) => String(a || '').toLowerCase();
const short = (a) => `${a.slice(0, 8)}…${a.slice(-4)}`;
// deterministic green to teal hue per validator, for the strip
const hueFor = (i, n) => `hsl(${140 + (i * (110 / Math.max(1, n)))} 68% 52%)`;

/** "29 Dec 2026, 18:04 UTC" (dates always carry the year here). */
function dateY(unixSecs) {
  const d = new Date(Number(unixSecs) * 1000);
  if (Number.isNaN(d.getTime())) return '-';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}
const dayY = (iso) => { const [y, m, d] = String(iso).split('-').map(Number); return y ? `${d} ${MONTHS[m - 1]} ${y}` : '-'; };

/** Share of own turns proposed, floored to 0.1 so only a perfect record reads 100%. */
const ratio = (u) => (u && u.turns > 0 ? u.own / u.turns : null);
function pct(u) {
  const r = ratio(u);
  if (r == null) return null;
  return r >= 1 ? '100%' : `${(Math.floor(r * 1000) / 10).toFixed(1)}%`;
}
const tone = (r) => (r == null ? '' : r >= 0.99 ? 'up' : r >= 0.95 ? 'warn-t' : 'down');
/** [turns, own, missed, covered, waits, blocks] from the indexer as an object. */
const unpack = (a) => (Array.isArray(a) ? { turns: a[0], own: a[1], missed: a[2], covered: a[3], waits: a[4], blocks: a[5] } : null);

export default async function validators(params = {}) {
  let alive = true;
  const focus = params.addr && /^0x[0-9a-fA-F]{40}$/.test(params.addr) ? lower(params.addr) : null;
  const ui = { sort: { key: 'rank', dir: 1 }, open: new Set(focus ? [focus] : []), details: new Map() };
  let model = null;   // the latest data, as rendered
  let timer = null;

  render(`
    <div class="page-head">
      <h1>${icon('validators', 24)} Validators</h1>
      <div class="sub">Every validator ranked by how reliably it proposes the blocks of its own turns. Numbers come from the chain and anyone can check them.</div>
    </div>
    <div class="grid cols-4" id="vkpis">${kpiSkeleton(4)}</div>
    <div class="card" style="margin-top:14px">
      <div class="card-title">
        <span>${icon('validators', 14)} Scorecard</span>
        <span class="sc-tools">
          <label for="scSort" class="sc-sort-label">Sort by</label>
          <select id="scSort" class="sc-select"></select>
        </span>
      </div>
      <div class="sc-note" id="vsetNote">Loading the validator set…</div>
      <div class="tbl-wrap"><table class="tbl sc-tbl" id="scTable">
        <caption class="sc-sr">Validator scorecard. Column headers sort the table; each row has a Details button.</caption>
        <thead><tr id="scHead"></tr></thead>
        <tbody id="scBody"><tr><td><div class="sk line"></div></td><td><div class="sk line"></div></td><td><div class="sk line short"></div></td></tr></tbody>
        <tfoot id="scFoot"></tfoot>
      </table></div>
      <div class="sc-note sc-foot" id="scCoverage"></div>
    </div>

    <div class="card" id="stripCard" style="margin-top:14px">
      <div class="card-title">
        <span><span class="live-dot idle" id="propDot"></span> Recent block proposers</span>
        <span class="badge neutral" id="stripMeta">sampling…</span>
      </div>
      <div class="pad" id="stripBody"><div class="prop-strip">${'<span class="prop-cell" style="opacity:.25">·</span>'.repeat(STRIP)}</div></div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-title"><span id="scHelpTitle">What the columns mean</span></div>
      <div class="pad"><dl class="sc-help" id="scHelp"></dl></div>
    </div>

    <div class="banner teal" style="margin-top:14px">${icon('shield', 16)}
      <span>Consensus is leader-gated BFT proof of stake: one leader per height proposes, every validator re-executes and signs, and a block is final at two-thirds of the stake.
      Each height has a first-choice leader (its turn); when it does not propose in time, the next validator in the rotation does. Missing turns gets a validator <strong>benched</strong> for the rest of the epoch and <strong>jailed</strong> after a bad epoch; it keeps its stake.
      Anyone can <a href="https://trade.mersennet.com/staking" target="_blank" rel="noopener" style="color:var(--teal)"><strong>delegate MRSN</strong></a> to a validator.</span>
    </div>`);

  const root = document.getElementById('view');
  root.addEventListener('click', onClick);
  document.getElementById('scSort').addEventListener('change', (e) => {
    const [key, dir] = e.target.value.split(':');
    ui.sort = { key, dir: Number(dir) };
    paint(true);
  });

  // Once per visit: the release schedule and the recent blocks (block time, strip).
  const [switches, recent] = await Promise.all([fetchSwitches(), recentBlocks()]);
  if (!alive) return () => {};
  await refresh();
  if (!alive) return () => {};
  renderStrip();
  if (focus) {
    const row = document.querySelector(`tr[data-addr="${focus}"]`);
    if (row) row.scrollIntoView({ block: 'center' });
  }

  const unsub = ws.subscribe('newHeads', (h) => {
    if (!alive || !h) return;
    const bn = hexToNum(h.number);
    if (!bn || bn <= recent.latest) return;
    recent.latest = bn;
    recent.list.unshift({ num: bn, proposer: lower(h.miner || h.proposer) });
    if (recent.list.length > SAMPLE) recent.list.length = SAMPLE;
    const dot = document.getElementById('propDot'); if (dot) dot.classList.remove('idle');
    renderStrip();
  });
  timer = setInterval(() => { if (alive && !document.hidden) refresh().catch(() => {}); }, REFRESH_MS);

  return () => {
    alive = false;
    clearInterval(timer);
    root.removeEventListener('click', onClick);
    try { unsub(); } catch {}
  };

  // ===== data =====
  async function refresh() {
    const [vset, turns, builds] = await Promise.all([
      rpcSafe('mersennet_validatorSet'),
      api.safe('/validators/turns'),
      fetchBuilds(),
    ]);
    if (!alive) return;
    if (!vset || !Array.isArray(vset.validators)) {
      if (!model) unavailable();
      return;
    }
    model = buildModel(vset, turns, builds, recent);
    paint();
  }

  function unavailable() {
    document.getElementById('vkpis').innerHTML = stat('coins', 'Total staked', '-') + stat('validators', 'Validators', '-')
      + stat('pulse', 'Uptime', '-') + stat('clock', 'Block time', '-');
    document.getElementById('scHead').innerHTML = '<th scope="col">Validators</th>';
    document.getElementById('scBody').innerHTML = `<tr><td>${emptyState('Validator set unavailable', 'The node did not return mersennet_validatorSet. Try again shortly.', 'validators')}</td></tr>`;
    document.getElementById('vsetNote').textContent = '';
  }

  // ===== render =====
  // `full`: redraw the table even under a focused control (the user asked for it: a sort).
  function paint(full = false) {
    if (!model) return;
    const m = model;
    const cols = columns(m);
    // Keyboard users keep their place: a refresh does not redraw under a focused control.
    const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest('#scTable');
    renderKpis(m);
    renderNote(m, switches);
    renderSortSelect(cols);
    const head = document.getElementById('scHead');
    const body = document.getElementById('scBody');
    if (!full && focused && head.childElementCount && body.querySelector('tr[data-addr]')) {
      updateNumbersInPlace(m, cols);
    } else {
      head.innerHTML = cols.map((c) => headCell(c)).join('');
      body.innerHTML = sorted(m.rows, cols).map((r) => rowHtml(r, cols, m)).join('')
        || `<tr><td colspan="${cols.length}">${emptyState('No validators registered', '', 'validators')}</td></tr>`;
      document.getElementById('scFoot').innerHTML = footHtml(m, cols);
      for (const a of ui.open) openDetail(a, false);
    }
    renderCoverage(m);
    document.getElementById('scHelp').innerHTML = helpHtml(cols, m);
  }

  function sorted(rows, cols) {
    const col = cols.find((c) => c.key === ui.sort.key) || cols[0];
    const dir = ui.sort.dir;
    return rows.slice().sort((a, b) => {
      const x = col.sortVal(a), y = col.sortVal(b);
      // Nothing to compare (no turns, not seen) goes last in either direction.
      if (x == null && y == null) return a.order - b.order;
      if (x == null) return 1;
      if (y == null) return -1;
      if (x < y) return -dir;
      if (x > y) return dir;
      return a.order - b.order;
    });
  }

  function headCell(c) {
    const on = ui.sort.key === c.key;
    const aria = on ? ` aria-sort="${ui.sort.dir === 1 ? 'ascending' : 'descending'}"` : (c.sortVal ? ' aria-sort="none"' : '');
    const cls = colClass(c);
    const inner = c.sortVal
      ? `<button type="button" class="sc-sort${on ? ' on' : ''}" data-sort="${c.key}" title="${esc(c.tip || '')}">${c.label}${on ? `<span aria-hidden="true">${ui.sort.dir === 1 ? ' ▲' : ' ▼'}</span>` : ''}</button>`
      : `<span title="${esc(c.tip || '')}">${c.label}</span>`;
    return `<th scope="col"${cls ? ` class="${cls}"` : ''}${aria}>${inner}</th>`;
  }

  function rowHtml(r, cols, m) {
    return `<tr data-addr="${r.id}"${r.inSet ? '' : ' class="sc-out"'}>${cols.map((c) => {
      const cls = colClass(c);
      return `<td${cls ? ` class="${cls}"` : ''} data-col="${c.key}">${c.cell(r, m)}</td>`;
    }).join('')}</tr>`;
  }

  function updateNumbersInPlace(m, cols) {
    for (const r of m.rows) {
      const tr = document.querySelector(`#scBody tr[data-addr="${r.id}"]`);
      if (!tr) continue;
      for (const c of cols) {
        if (c.key === 'details') continue;
        const td = tr.querySelector(`td[data-col="${c.key}"]`);
        if (td) td.innerHTML = c.cell(r, m);
      }
    }
  }

  function renderSortSelect(cols) {
    const sel = document.getElementById('scSort');
    if (document.activeElement === sel) return; // not while someone is choosing
    const opts = [];
    for (const c of cols) {
      if (!c.sortVal || c.phone) continue;
      const name = c.plain || c.label.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (c.key === 'rank') { opts.push(['rank:1', 'Rank']); continue; }
      if (c.key === 'validator') { opts.push(['validator:1', 'Address']); continue; }
      opts.push([`${c.key}:${c.better === 'low' ? 1 : -1}`, c.menu || `${name}, ${c.better === 'low' ? 'fewest first' : 'highest first'}`]);
    }
    const cur = `${ui.sort.key}:${ui.sort.dir}`;
    if (!opts.some(([v]) => v === cur)) opts.push([cur, 'Custom (column header)']);
    sel.innerHTML = opts.map(([v, t]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${esc(t)}</option>`).join('');
  }

  function onClick(e) {
    const s = e.target.closest('[data-sort]');
    if (s) {
      const key = s.dataset.sort;
      const col = columns(model).find((c) => c.key === key);
      const first = col && (col.better === 'low' || key === 'rank' || key === 'validator') ? 1 : -1;
      ui.sort = ui.sort.key === key ? { key, dir: -ui.sort.dir } : { key, dir: first };
      paint(true);
      document.querySelector(`[data-sort="${key}"]`)?.focus();
      return;
    }
    const d = e.target.closest('[data-detail]');
    if (d) {
      const a = d.dataset.detail;
      if (ui.open.has(a)) { ui.open.delete(a); closeDetail(a); } else { ui.open.add(a); openDetail(a, true); }
    }
  }

  function closeDetail(a) {
    document.getElementById(`scd-${a}`)?.remove();
    document.querySelector(`[data-detail="${a}"]`)?.setAttribute('aria-expanded', 'false');
  }

  async function openDetail(a, load) {
    const tr = document.querySelector(`#scBody tr[data-addr="${a}"]`);
    const r = model && model.rows.find((x) => x.id === a);
    if (!tr || !r) return;
    const btn = tr.querySelector(`[data-detail="${a}"]`);
    if (btn) btn.setAttribute('aria-expanded', 'true');
    let row = document.getElementById(`scd-${a}`);
    if (!row) {
      row = document.createElement('tr');
      row.id = `scd-${a}`;
      row.className = 'sc-detail';
      tr.after(row);
    }
    const cached = ui.details.get(a);
    row.innerHTML = `<td colspan="${tr.children.length}">${detailHtml(r, model, cached && cached.data)}</td>`;
    if (!load && cached) return;
    if (cached && Date.now() - cached.at < REFRESH_MS) return;
    const data = api.available ? await api.safe(`/validators/${a}/turns`) : null;
    if (!alive) return;
    ui.details.set(a, { at: Date.now(), data });
    const again = document.getElementById(`scd-${a}`);
    if (again) again.innerHTML = `<td colspan="${tr.children.length}">${detailHtml(r, model, data)}</td>`;
  }

  function renderKpis(m) {
    const net = m.network;
    document.getElementById('vkpis').innerHTML =
      stat('coins', 'Total staked', compact(Number(m.totals.voting / WEI)) + ' MRSN',
        `${fmtMrsn(m.totals.self, 0)} self, ${fmtMrsn(m.totals.delegated, 0)} delegated (active set)`)
      + stat('validators', 'Validators', `${fmtNum(m.activeCount)}<span style="color:var(--text-3);font-size:.6em"> / ${fmtNum(m.params.maxValidators)}</span>`,
        `${fmtNum(m.rows.length)} registered${m.benchedCount ? `, ${fmtNum(m.benchedCount)} benched` : ''}${m.jailedCount ? `, ${fmtNum(m.jailedCount)} jailed` : ''}`)
      + stat('pulse', 'Uptime', net.epoch != null ? pct(net.epoch) : '-',
        net.epoch == null ? 'own turns proposed (no data yet)'
          : `own turns proposed this epoch${net.d7 && net.d7.turns ? `, ${pct(net.d7)} over 7 days` : ''}${net.fromNode ? ' (node counters)' : ''}`)
      + stat('clock', 'Block time', m.blockTime != null ? m.blockTime.toFixed(2) + ' s' : `~${CONFIG.blockTimeSecs} s`,
        m.blockTime != null ? `measured over ${fmtNum(m.sampled)} blocks` : 'target');
  }

  function renderNote(m, groups) {
    const p = m.params;
    const toEpoch = Math.max(0, m.nextEpochAt - m.height);
    const minStake = Number(hexToBig(p.minSelfStake) / WEI);
    const outdated = m.rows.filter((r) => r.build && r.build.outdated).length;
    document.getElementById('vsetNote').innerHTML = `<b style="color:var(--text)">Epoch ${fmtNum(m.epoch)}</b>, block ${fmtNum(m.height)}.
      Next epoch in ${fmtNum(toEpoch)} blocks (~${Math.max(1, Math.round(toEpoch * (m.blockTime || CONFIG.blockTimeSecs) / 60))} min).
      The top ${fmtNum(p.maxValidators)} by stake produce blocks; any node can join with ${fmtNum(minStake)} MRSN of its own stake
      (<a href="https://trade.mersennet.com/staking" target="_blank" rel="noopener">register in the terminal</a>).${m.latestBuild ? ` Current release <span class="mono">${esc(m.latestBuild)}</span>${outdated ? `, <span class="badge warn">${fmtNum(outdated)} behind</span>` : ''}.` : ''}
      ${switchLine(groups)}`;
  }

  function renderCoverage(m) {
    const t = m.turns;
    const host = document.getElementById('scCoverage');
    if (!t || !t.ready) {
      host.innerHTML = `Uptime over 7 and 30 days needs the explorer's indexer, which is not reachable right now${t && !t.ready ? ' (it has no epoch recorded yet)' : ''}.
        This epoch's figures come from the node's counters: blocks it proposed against turns it missed (marked ≈).`;
      return;
    }
    const w = t.windows || {};
    const win = (x, n) => (x ? `${n}: ${fmtNum(x.epochs)} of ${fmtNum(x.epochsInWindow)} epochs` : '');
    const c = t.check;
    let check = '';
    if (c && c.agree) check = `Checked against the node's own counters at block ${fmtNum(c.height)}: all ${fmtNum(c.validators)} validators in the set agree.`;
    else if (c) check = `<span class="badge warn">check</span> At block ${fmtNum(c.height)} the node's counters differ from the explorer's for ${fmtNum((c.differ || []).length)} validator${(c.differ || []).length === 1 ? '' : 's'}${c.complete ? '' : ' (blocks missing in the index)'}${c.sameSet ? '' : ' (another validator set)'}: treat these uptime figures with care.`;
    host.innerHTML = `Turns are worked out from the blocks since block ${fmtNum(t.since.block)} (${dateY(t.since.ts)}); an epoch the indexer did not follow live has none.
      ${[win(w.d7, '7 days'), win(w.d30, '30 days')].filter(Boolean).join(', ')}. ${check}`;
  }

  function renderStrip() {
    const host = document.getElementById('stripBody');
    const meta = document.getElementById('stripMeta');
    if (meta) { meta.textContent = `${fmtNum(recent.list.length)} blocks`; meta.className = 'badge accent'; }
    if (!host) return;
    if (!recent.list.length) { host.innerHTML = '<div style="color:var(--text-3);font-size:var(--fs-sm)">No recent blocks sampled.</div>'; return; }
    const set = model ? model.rows.filter((r) => r.inSet).sort((a, b) => a.order - b.order) : [];
    const pos = new Map(set.map((r, i) => [r.id, i]));
    const n = set.length;
    const count = new Map();
    for (const b of recent.list) count.set(b.proposer, (count.get(b.proposer) || 0) + 1);
    const cells = recent.list.slice(0, STRIP).map((b) => {
      const i = pos.has(b.proposer) ? pos.get(b.proposer) : -1;
      const r = i >= 0 ? set[i] : null;
      const lbl = r && r.rank ? `#${r.rank}` : '·';
      return `<a class="prop-cell" href="/block/${b.num}" title="Block ${fmtNum(b.num)}, validator ${r ? short(r.id) : 'not in the set'}" style="--c:${r ? hueFor(i, n) : 'var(--text-3)'}">${lbl}</a>`;
    }).join('');
    const legend = set.map((r, i) =>
      `<span class="prop-leg"><span class="sw" style="background:${hueFor(i, n)}"></span>${r.rank ? `#${r.rank}` : '-'} ${addrLink(r.id, { short: true, withAvatar: false })} <span style="color:var(--text-3)">${fmtNum(count.get(r.id) || 0)}</span></span>`).join('');
    host.innerHTML = `<div class="prop-strip">${cells}</div><div class="prop-legend">${legend}</div>`;
  }
}

// ===== model =====
function buildModel(vset, turns, builds, recent) {
  const p = vset.params || {};
  const inSet = new Set((vset.activeSet || []).map(lower));
  const t = turns && turns.ready ? turns : null;
  const byAddr = new Map(((t && t.validators) || []).map((x) => [x.address, x]));
  const sameEpoch = t && Number(t.epoch.number) === Number(vset.epoch);
  const rows = vset.validators.map((v) => {
    const id = lower(v.identity);
    const x = byAddr.get(id);
    const nodeEpoch = { own: Number(v.proposedSlots || 0), turns: Number(v.proposedSlots || 0) + Number(v.missedSlots || 0) };
    const epochTurns = x && sameEpoch ? unpack(x.epoch) : null;
    const b = builds.byId.get(id);
    return {
      id,
      operator: lower(v.operator),
      status: v.status || 'unknown',
      benched: !!v.benched,
      genesis: !!v.genesis,
      exiting: !!v.exiting,
      lastEpochBad: !!v.lastEpochBad,
      timesJailed: Number(v.timesJailed || 0),
      jailedUntilEpoch: Number(v.jailedUntilEpoch || 0),
      registeredAt: Number(v.registeredAt || 0),
      totalProposed: Number(v.totalProposed || 0),
      inSet: inSet.has(id),
      self: hexToBig(v.selfStake),
      delegated: hexToBig(v.delegated),
      voting: hexToBig(v.votingStake),
      commissionBps: Number(v.commissionBps || 0),
      proposedSlots: Number(v.proposedSlots || 0),
      missedSlots: Number(v.missedSlots || 0),
      // Backup waits this epoch, worked out from the blocks by the indexer.
      waits: epochTurns ? epochTurns.waits : null,
      // This epoch from the indexer (own turns); without it, the node's counters (marked ≈).
      upE: epochTurns || (t && sameEpoch ? null : (nodeEpoch.turns ? { ...nodeEpoch, approx: true } : null)),
      upPrev: x ? unpack(x.previous) : null,
      up7: x ? unpack(x.d7) : null,
      up30: x ? unpack(x.d30) : null,
      days30: x ? x.days30 : null,
      trend: x ? x.trend : null,
      build: b ? { build: b.build, version: b.version, outdated: !!b.outdated, seenAt: b.seen_at } : null,
    };
  });
  // Rank: uptime over 7 days (this epoch when there is no 7-day record), then own turns
  // proposed, then stake. Only a validator with at least MIN_TURNS own turns in that window
  // is ranked; those with fewer follow (marked), then those without turns, by stake.
  const group = (r) => { const u = mainUptime(r); return !u ? 2 : u.turns >= MIN_TURNS ? 0 : 1; };
  rows.sort((a, b) => {
    const ga = group(a), gb = group(b);
    if (ga !== gb) return ga - gb;
    const ma = mainUptime(a), mb = mainUptime(b);
    if (ma && mb) {
      const d = ratio(mb) - ratio(ma);
      if (d) return d;
      if (mb.own !== ma.own) return mb.own - ma.own;
    }
    if (a.voting !== b.voting) return a.voting > b.voting ? -1 : 1;
    return a.id < b.id ? -1 : 1;
  });
  let ranked = 0;
  rows.forEach((r, i) => {
    r.order = i + 1;                                  // position in the default order
    r.rank = group(r) === 0 ? ++ranked : null;        // null: too few turns to rank
  });
  const active = rows.filter((r) => r.inSet);
  const sum = (list, f) => list.reduce((acc, r) => acc + f(r), 0n);
  const sumTurns = (list, f) => {
    const us = list.map(f).filter(Boolean);
    return us.length ? { own: us.reduce((a, u) => a + u.own, 0), turns: us.reduce((a, u) => a + u.turns, 0) } : null;
  };
  const netEpoch = sumTurns(rows, (r) => r.upE);
  // Block time from the recent sample.
  return {
    params: p,
    height: Number(vset.height),
    epoch: Number(vset.epoch),
    nextEpochAt: Number(vset.nextEpochAt || 0),
    epochBlocks: Number(p.epochBlocks || 1800),
    turns: turns || null,
    rows,
    activeCount: active.length,
    benchedCount: rows.filter((r) => r.benched).length,
    jailedCount: rows.filter((r) => r.status === 'jailed').length,
    totals: { voting: sum(active, (r) => r.voting), self: sum(active, (r) => r.self), delegated: sum(active, (r) => r.delegated) },
    network: {
      epoch: netEpoch && netEpoch.turns ? netEpoch : null,
      fromNode: rows.some((r) => r.upE && r.upE.approx),
      d7: sumTurns(rows, (r) => r.up7),
      d30: sumTurns(rows, (r) => r.up30),
    },
    latestBuild: builds.latest,
    blockTime: recent.blockTime,
    sampled: recent.list.length,
  };
}

// ===== columns =====
// One list drives the header, the cells, the sort menu and the explanations.
function columns(m) {
  const cols = [
    {
      key: 'rank', label: '#', plain: 'Rank', sm: true, num: false,
      tip: `Position by uptime over 7 days, then own turns proposed, then stake; at least ${MIN_TURNS} own turns to be ranked`,
      help: `Position in the scorecard: uptime over 7 days (this epoch while there is no 7-day record), then the number of own turns proposed, then stake. A validator is ranked once it has at least ${MIN_TURNS} own turns in those 7 days; with fewer it is listed after the ranked ones and marked "too few turns to rank", so a few lucky turns cannot put it on top. Validators without turns come last, by stake.`,
      sortVal: (r) => r.order,
      cell: (r) => (r.rank ? `<span class="badge ${r.rank <= 3 ? 'accent' : 'neutral'}">#${r.rank}</span>` : '<span class="sc-dim" title="Too few turns to rank">-</span>'),
    },
    {
      key: 'validator', label: 'Validator', sm: true,
      tip: 'The node key that signs blocks, and the operator wallet that registered it',
      help: 'The validator\'s address (the node key that signs its blocks) and below it the operator wallet that registered it and receives its rewards. Both open the address page.',
      sortVal: (r) => r.id,
      cell: (r) => `<span class="sc-addr">${addrLink(r.id, { short: true, withAvatar: false })}<span class="sc-roomy">${copyBtn(r.id)}</span></span>
        <div class="sc-sub">operator ${r.operator && !/^0x0{40}$/.test(r.operator) ? `<a class="hash link" href="/address/${esc(r.operator)}">${esc(short(r.operator))}</a>` : '-'}${window.__account && r.operator === window.__account ? ' <span class="badge ok">you</span>' : ''}</div>
        ${r.rank ? '' : '<div class="sc-sub">too few turns to rank</div>'}
        <div class="sc-sm-only">${statusBadge(r, m)}</div>`,
    },
    {
      // Phones show one uptime: 7 days, or this epoch while there is no 7-day record.
      key: 'upMain', label: 'Uptime', plain: 'Uptime', num: true, phone: true,
      sortVal: (r) => ratio(mainUptime(r)),
      cell: (r) => { const u = mainUptime(r); return u ? `${uptimeCell(u)}<div class="sc-sub">${u === r.up7 ? '7 days' : 'this epoch'}</div>` : '<span class="sc-dim">-</span>'; },
    },
    {
      key: 'status', label: 'Status',
      tip: 'Active, benched, jailed, pending, standby or leaving',
      help: 'Genesis marks a validator from the chain\'s genesis file. Active: in this epoch\'s set and taking turns. Benched: missed 3 turns this epoch, so it gets no more turns until the epoch ends (it still signs blocks). Jailed: left out of the set after a bad epoch, for one epoch or longer when it repeats; its stake stays. Pending: registered this epoch, joins at the next. Standby: registered but not in the set (below the minimum stake or outside the top by stake). Leaving: asked to exit at the epoch\'s end.',
      sortVal: (r) => STATUS_ORDER[statusKey(r)] ?? 9,
      better: 'low', menu: 'Status, active first',
      cell: (r) => statusBadge(r, m),
    },
    {
      key: 'stake', label: 'Stake<br><span class="sc-unit">MRSN</span>', plain: 'Stake', num: true,
      tip: 'Voting stake: its own stake plus delegations',
      help: 'Voting stake in MRSN: the validator\'s own stake plus what others delegated to it. The set is the top validators by this number, and a block is final once validators holding two-thirds of the set\'s stake signed it.',
      sortVal: (r) => Number(r.voting / WEI),
      cell: (r) => `<span class="mono">${fmtMrsn(r.voting, 0)}</span><div class="sc-sub">${fmtMrsn(r.self, 0)} own</div>`,
    },
    {
      key: 'upE', label: 'Uptime<br><span class="sc-unit">this epoch</span>', plain: 'Uptime this epoch', num: true,
      tip: 'Own turns proposed this epoch',
      help: `Uptime: the share of its own turns in which the validator proposed the block. A turn is a height where it is the first-choice leader; the leader of each height is chosen in turn from the set in address order, leaving out benched validators. A turn it missed was covered by a backup and counts against it. This epoch: the ${fmtNum(m.epochBlocks)} blocks of the current epoch so far.`,
      sortVal: (r) => ratio(r.upE),
      cell: (r) => uptimeCell(r.upE),
    },
    {
      key: 'up7', label: 'Uptime<br><span class="sc-unit">7 days</span>', plain: 'Uptime over 7 days', num: true,
      tip: 'Own turns proposed over the last 7 days',
      help: 'The same over the epochs of the last 7 days that the explorer recorded (see the note under the table). The small number is own turns proposed out of own turns.',
      sortVal: (r) => ratio(r.up7),
      cell: (r) => uptimeCell(r.up7),
    },
    {
      key: 'up30', label: 'Uptime<br><span class="sc-unit">30 days</span>', plain: 'Uptime over 30 days', num: true, mid: true,
      tip: 'Own turns proposed over the last 30 days',
      help: 'The same over the last 30 days.',
      sortVal: (r) => ratio(r.up30),
      cell: (r) => uptimeCell(r.up30),
    },
    {
      key: 'missed', label: 'Missed<br><span class="sc-unit">this epoch</span>', plain: 'Missed this epoch', num: true, better: 'low',
      tip: 'Turns missed this epoch (own and backup), as the chain counts them',
      help: 'Turns missed this epoch as the chain itself counts them (missedSlots): its own turns, and the backup turns where it did not propose before a later backup did. Three misses bench a validator for the rest of the epoch; an epoch with more than a fifth of its turns missed (and at least 5 turns) jails it.',
      sortVal: (r) => (r.inSet ? r.missedSlots : null),
      cell: (r) => (r.inSet ? `<span class="mono${r.missedSlots ? ' pct down' : ''}">${fmtNum(r.missedSlots)}</span>` : '<span class="sc-dim">-</span>'),
    },
  ];
  if (m.turns && m.turns.ready) {
    cols.push({
      key: 'waits', label: 'Backup<br><span class="sc-unit">waits</span>', plain: 'Backup waits this epoch', num: true, better: 'low', mid: true,
      tip: 'Times this epoch it was the backup for another validator\'s missed turn and a later backup proposed',
      help: 'Times this epoch the validator was a backup leader for another validator\'s missed turn and a later backup proposed the block instead. Worked out from the blocks, like uptime. On this chain they also count in Missed.',
      sortVal: (r) => (r.inSet ? r.waits : null),
      cell: (r) => (r.inSet && r.waits != null ? `<span class="mono">${fmtNum(r.waits)}</span>` : '<span class="sc-dim">-</span>'),
    });
  }
  cols.push(
    {
      key: 'days', label: 'Days with<br><span class="sc-unit">blocks</span>', plain: 'Days with blocks (30 days)', num: true, mid: true,
      tip: 'UTC days in the last 30 on which it proposed at least one block',
      help: 'UTC days in the last 30 on which the validator proposed at least one block, from the days the explorer recorded.',
      sortVal: (r) => r.days30,
      cell: (r) => (r.days30 == null ? '<span class="sc-dim">-</span>' : `<span class="mono">${fmtNum(r.days30)}</span>`),
    },
    {
      key: 'build', label: 'Build', plain: 'Build',
      tip: 'The node build the network\'s build check last saw on this validator',
      help: 'The node build this validator runs, as the network\'s build check last saw it (it asks every node it can reach every few minutes; a node behind a closed port is not seen). Behind: an older build than the current release, with the upgrade command.',
      sortVal: (r) => (r.build ? (r.build.outdated ? 1 : 0) : null),
      better: 'low', menu: 'Build, current first',
      cell: (r) => (r.build ? buildMarker(r.build.build, m.latestBuild, r.build.outdated) : '<span class="sc-dim" title="Not reachable by the build check">not seen</span>'),
    },
    {
      key: 'details', label: '<span class="sc-sr">Details</span>', sm: true,
      help: 'The arrow at the end of each row opens the validator\'s record: uptime per epoch and per day, its recent missed turns and the blocks it covered for others, stake, commission and jail history.',
      cell: (r) => `<button type="button" class="btn sc-more" data-detail="${r.id}" aria-expanded="false" aria-controls="scd-${r.id}" aria-label="Details of ${short(r.id)}" title="Details">${icon('chevron', 14)}</button>`,
    },
  );
  return cols;
}

const MIN_TURNS = 20; // own turns in the ranking window before a validator is ranked
const mainUptime = (r) => (r.up7 && r.up7.turns ? r.up7 : r.upE && r.upE.turns ? r.upE : null);
// sc-wide: hidden on phones; sc-mid: hidden on small laptops too (the details view has them).
const colClass = (c) => [c.num ? 'num' : '', c.phone ? 'sc-phone' : c.sm ? '' : 'sc-wide', c.mid ? 'sc-mid' : ''].filter(Boolean).join(' ');

const STATUS_ORDER = { active: 0, benched: 1, pending: 2, standby: 3, exiting: 4, jailed: 5 };
function statusKey(r) {
  if (r.status === 'active' && r.benched) return 'benched';
  return r.status;
}
function statusBadge(r, m) {
  return statusOnly(r, m) + (r.genesis ? '<div class="sc-sub">genesis</div>' : '');
}
function statusOnly(r, m) {
  const k = statusKey(r);
  if (k === 'benched') return '<span class="badge warn" title="Missed 3 turns this epoch: no more turns until the epoch ends (still signs blocks)">benched</span>';
  if (k === 'active') return '<span class="badge ok">active</span>';
  if (k === 'jailed') {
    const at = r.jailedUntilEpoch * m.epochBlocks;
    const secs = Math.max(0, at - m.height) * (m.blockTime || CONFIG.blockTimeSecs);
    return `<span class="badge fail">jailed</span><div class="sc-sub">until epoch ${fmtNum(r.jailedUntilEpoch)}</div>${at > m.height ? `<div class="sc-sub">in ${fmtEta(secs)}</div>` : ''}`;
  }
  if (k === 'pending') return '<span class="badge warn" title="Registered this epoch: joins at the next epoch">pending</span>';
  if (k === 'exiting') return '<span class="badge neutral">leaving</span>';
  if (k === 'standby') return '<span class="badge neutral" title="Registered, not in the set this epoch">standby</span>';
  return `<span class="badge neutral">${esc(k)}</span>`;
}
function uptimeCell(u) {
  const r = ratio(u);
  if (r == null) return '<span class="sc-dim">-</span>';
  return `<span class="mono pct ${tone(r)}">${u.approx ? '≈' : ''}${pct(u)}</span><div class="sc-sub">${fmtNum(u.own)} of ${fmtNum(u.turns)}</div>`;
}

function footHtml(m, cols) {
  const net = m.network;
  const cells = cols.map((c) => {
    const cls = colClass(c);
    let v = '';
    if (c.key === 'validator') v = `<b>All validators</b><div class="sc-sub">${fmtNum(m.activeCount)} in the set</div>`;
    else if (c.key === 'stake') v = `<b class="mono">${fmtMrsn(m.totals.voting, 0)}</b><div class="sc-sub">in the set</div>`;
    else if (c.key === 'upMain') v = uptimeCell(net.d7 && net.d7.turns ? net.d7 : net.epoch);
    else if (c.key === 'upE') v = uptimeCell(net.epoch);
    else if (c.key === 'up7') v = uptimeCell(net.d7);
    else if (c.key === 'up30') v = uptimeCell(net.d30);
    else if (c.key === 'missed') v = `<span class="mono">${fmtNum(m.rows.reduce((a, r) => a + (r.inSet ? r.missedSlots : 0), 0))}</span>`;
    else if (c.key === 'waits') v = `<span class="mono">${fmtNum(m.rows.reduce((a, r) => a + (r.inSet && r.waits ? r.waits : 0), 0))}</span>`;
    return `<td${cls ? ` class="${cls}"` : ''}>${v}</td>`;
  });
  return `<tr class="total">${cells.join('')}</tr>`;
}

function helpHtml(cols, m) {
  const items = cols.filter((c) => c.help).map((c) => `<dt>${c.key === 'details' ? 'Details' : (c.plain || c.label.replace(/<br>/g, ' ').replace(/<[^>]+>/g, '').trim())}</dt><dd>${esc(c.help)}</dd>`);
  items.push('<dt>≈</dt><dd>From the node\'s counters for this epoch (blocks proposed against turns missed), shown while the explorer has no turn record for the epoch. It counts blocks proposed as a backup too.</dd>');
  items.push(`<dt>Where the numbers come from</dt><dd>Status, stake and this epoch's counters: the node (mersennet_validatorSet), read when the page loads and every ${REFRESH_MS / 1000} seconds. Uptime: the explorer works out, block by block, whose turn each height was, exactly as the node does, and checks its counts against the node's; the result of that check is under the table. Builds: the network's build check.</dd>`);
  void m;
  return items.join('');
}

// ===== detail view =====
function detailHtml(r, m, d) {
  const stakeRows = [
    ['Voting stake', `${fmtMrsn(r.voting, 0)} MRSN`],
    ['Own stake', `${fmtMrsn(r.self, 0)} MRSN`],
    ['Delegated', `${fmtMrsn(r.delegated, 0)} MRSN`],
    ['Commission', `${(r.commissionBps / 100).toFixed(1)}%`],
    ['Registered', r.genesis || !r.registeredAt ? 'in the genesis file' : `block <a href="/block/${r.registeredAt}">${fmtNum(r.registeredAt)}</a>`],
    ['Blocks proposed (all time)', fmtNum(r.totalProposed)],
    ['Times jailed', fmtNum(r.timesJailed)],
    ['Last epoch', r.lastEpochBad ? '<span class="pct down">too many turns missed</span>' : 'good'],
  ];
  if (r.status === 'jailed') stakeRows.push(['Jailed until', `epoch ${fmtNum(r.jailedUntilEpoch)} (block ${fmtNum(r.jailedUntilEpoch * m.epochBlocks)})`]);
  if (r.build) stakeRows.push(['Build', `<span class="mono">${esc(r.build.version || r.build.build)}</span>${r.build.seenAt ? `<div class="sc-sub">seen ${esc(timeAgo(Date.parse(r.build.seenAt) / 1000))}</div>` : ''}`]);
  const kv = (rows) => `<dl class="sc-kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
  // "100%, 58 of 58": uptime and own turns proposed of own turns.
  const up = (u) => (u && u.turns ? `${u.approx ? '≈' : ''}${pct(u)}, ${fmtNum(u.own)} of ${fmtNum(u.turns)}` : '-');
  const turnRows = [
    ['This epoch', up(r.upE)],
    ['Previous epoch', up(r.upPrev)],
    ['7 days', up(r.up7)],
    ['30 days', up(r.up30)],
    ['Days with blocks', r.days30 == null ? '-' : `${fmtNum(r.days30)} of 30`],
    ['Missed this epoch', fmtNum(r.missedSlots)],
    ...(r.waits == null ? [] : [['Backup waits', fmtNum(r.waits)]]),
    ['Covered this epoch', r.upE && !r.upE.approx ? fmtNum(r.upE.covered) : '-'],
  ];
  let hist = '';
  let lists = '';
  if (!api.available) {
    hist = '<div class="sc-dim">History needs the explorer\'s indexer, which is not reachable right now.</div>';
  } else if (!d) {
    hist = '<div class="sc-dim">Loading the record…</div>';
  } else {
    const eps = (d.epochs || []).slice().reverse();
    hist = eps.length ? `<div class="sc-bars" role="img" aria-label="Uptime per epoch, oldest first: ${eps.map((e) => `epoch ${e.epoch} ${e.turns ? Math.floor(e.own / e.turns * 100) : 0}%`).join(', ')}">${eps.map((e) => {
      const rr = e.turns ? e.own / e.turns : null;
      const h = rr == null ? 4 : Math.max(4, Math.round(rr * 40));
      return `<span class="sc-bar ${tone(rr)}" style="height:${h}px" title="Epoch ${fmtNum(e.epoch)} (${dateY(e.start_ts)}): ${e.own} of ${e.turns} own turns, ${e.covered} covered, ${e.blocks} blocks"></span>`;
    }).join('')}</div><div class="sc-sub">Last ${fmtNum(eps.length)} recorded epochs, oldest first; a full bar is every own turn proposed.</div>` : '<div class="sc-dim">No epochs recorded for this validator yet.</div>';
    const days = (d.days || []).slice(0, 14);
    const dayList = days.length ? `<table class="tbl sc-mini"><caption class="sc-sr">Last days</caption><thead><tr><th scope="col">Day (UTC)</th><th scope="col" class="num">Blocks</th><th scope="col" class="num">Uptime</th></tr></thead><tbody>${days.map((x) =>
      `<tr><td>${dayY(x.day)}</td><td class="num">${fmtNum(x.blocks)}</td><td class="num">${x.turns ? `<span class="pct ${tone(x.own / x.turns)}">${pct({ own: x.own, turns: x.turns })}</span>` : '-'}</td></tr>`).join('')}</tbody></table>` : '<div class="sc-dim">No days recorded yet.</div>';
    const missed = d.missed || [];
    const missList = missed.length ? `<ul class="sc-list">${missed.map((x) => `<li><a href="/block/${x.number}">Block ${fmtNum(x.number)}</a> <span class="sc-dim">${dateY(x.ts)}, proposed by</span> ${addrLink(x.proposer, { short: true, withAvatar: false })}${x.round > 1 ? ` <span class="sc-dim">(backup ${fmtNum(x.round)})</span>` : ''}</li>`).join('')}</ul>` : '<div class="sc-dim">No missed turns in the record.</div>';
    const cov = d.covered || [];
    const covList = cov.length ? `<ul class="sc-list">${cov.map((x) => `<li><a href="/block/${x.number}">Block ${fmtNum(x.number)}</a> <span class="sc-dim">${dateY(x.ts)}, the turn of</span> ${addrLink(x.leader, { short: true, withAvatar: false })}</li>`).join('')}</ul>` : '<div class="sc-dim">None in the record.</div>';
    lists = `<div class="sc-col"><h3>By day</h3>${dayList}</div>
      <div class="sc-col"><h3>Recent missed turns</h3>${missList}<h3>Blocks covered for others</h3>${covList}</div>`;
  }
  return `<div class="sc-detail-body" role="region" aria-label="Details of ${short(r.id)}">
    <div class="sc-col">
      <h3>Validator</h3>
      <div class="sc-full"><span class="mono">${esc(r.id)}</span>${copyBtn(r.id)}</div>
      <div class="sc-sub">operator</div>
      <div class="sc-full">${r.operator ? `<a class="mono" href="/address/${esc(r.operator)}">${esc(r.operator)}</a>${copyBtn(r.operator)}` : '-'}</div>
      ${kv(stakeRows)}
      <div class="sc-links"><a href="/address/${esc(r.id)}">Address page</a> <a href="/validators/${esc(r.id)}">Link to this record</a> <a href="https://trade.mersennet.com/staking" target="_blank" rel="noopener">Delegate</a></div>
    </div>
    <div class="sc-col"><h3>Turns</h3>${kv(turnRows)}<h3>Uptime by epoch</h3>${hist}</div>
    ${lists}
  </div>`;
}

// ===== sources =====
// Builds by identity, as the trade API's build check saw them (every node that answers whoami).
async function fetchBuilds() {
  try {
    const r = await fetch('https://trade.mersennet.com/api/v1/nodes/builds', { cache: 'no-store' });
    if (!r.ok) return { latest: null, byId: new Map() };
    const j = await r.json();
    return { latest: j.latest || null, byId: new Map((j.nodes || []).map((n) => [lower(n.identity), n])) };
  } catch { return { latest: null, byId: new Map() }; }
}

// The last SAMPLE block headers: the strip and the measured block time.
async function recentBlocks() {
  const out = { list: [], latest: 0, blockTime: null };
  try {
    out.latest = hexToNum(await getBlockNumber());
    const pages = await Promise.all([api.blocks(1, SAMPLE / 2), api.blocks(2, SAMPLE / 2)]);
    let got = pages.every((pg) => pg && Array.isArray(pg.blocks))
      ? pages.flatMap((pg) => pg.blocks).map((b) => ({ miner: b.miner, num: Number(b.number), ts: Number(b.timestamp) }))
      : null;
    if (!got) {
      const n = Math.min(SAMPLE, out.latest + 1);
      const nums = Array.from({ length: n }, (_, i) => out.latest - i);
      const headers = await rpcBatch(nums.map((bn) => ({ method: 'eth_getBlockByNumber', params: ['0x' + bn.toString(16), false] })));
      got = headers.filter(Boolean).map((h) => ({ miner: h.miner || h.proposer, num: hexToNum(h.number), ts: hexToNum(h.timestamp) }));
    }
    out.list = got.map((h) => ({ num: h.num, proposer: lower(h.miner) }));
    const ts = got.map((h) => h.ts).filter(Boolean);
    if (ts.length > 1) out.blockTime = (ts[0] - ts[ts.length - 1]) / (ts.length - 1);
  } catch {}
  return out;
}

// Armed protocol switches with ETAs from the observed block time (trade API computes both
// from the chain; grouped by height for a one-line schedule).
async function fetchSwitches() {
  try {
    const r = await fetch('https://trade.mersennet.com/api/v1/protocol/switches', { cache: 'no-store' });
    if (!r.ok) return [];
    const j = await r.json();
    const byHeight = new Map();
    for (const sw of j.switches || []) {
      const g = byHeight.get(sw.height) || { height: sw.height, etaSec: sw.etaSec, etaAt: sw.etaAt, labels: [], keys: [] };
      g.labels.push(sw.label); g.keys.push(sw.key); byHeight.set(sw.height, g);
    }
    const groups = [...byHeight.values()].sort((a, b) => a.height - b.height);
    groups.blockTimeSec = j.blockTimeSec;
    return groups;
  } catch { return []; }
}
function switchLine(groups) {
  if (!groups || !groups.length) return '';
  const fmt = (g) => {
    // "Tue 29 Sep, 16:44" with the year after the date: "Tue 29 Sep 2026, 16:44 UTC".
    const [day, time] = fmtUtcShort(g.etaAt).split(', ');
    const when = time ? `${day} ${new Date(g.etaAt).getUTCFullYear()}, ${time}` : day;
    return `<span class="mono" style="color:var(--text)">block ${fmtNum(g.height)}</span> <span class="badge warn">${fmtEta(g.etaSec)}, ${when} UTC</span> <span style="color:var(--text-3)">${esc(g.labels.join(', '))}</span>`;
  };
  const spb = groups.blockTimeSec ? ` <span style="color:var(--text-3);font-weight:400">(estimated at ${groups.blockTimeSec.toFixed(2)} s per block)</span>` : '';
  return `<div style="margin-top:8px;display:flex;flex-direction:column;gap:4px" id="switchSchedule"><b style="color:var(--text)">Upcoming protocol upgrade${groups.length > 1 ? 's' : ''}${spb}</b> ${groups.map((g) => `<div>${fmt(g)}</div>`).join('')}<span style="color:var(--text-3)">Validators run the current release before each height; ${esc(traderNote(groups.flatMap((g) => g.keys)))}. <a href="/upgrades">Completed upgrades and how close the estimates were</a></span></div>`;
}

const stat = (ic, label, val, meta = '') => `<div class="stat">
  <div class="ico-bg">${icon(ic, 30)}</div>
  <div class="label">${icon(ic, 13)} ${label}</div>
  <div class="value">${val}</div>
  ${meta ? `<div class="meta">${meta}</div>` : ''}</div>`;

// Same markup as the real tiles, so the row keeps its height when the numbers arrive.
function kpiSkeleton(n) {
  return Array.from({ length: n }, () => stat('pulse', '&nbsp;', '<span style="opacity:.35">-</span>', '&nbsp;')).join('');
}
