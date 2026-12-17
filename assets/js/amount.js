// What a transaction moved or ordered, for the "Amount" column and the
// transaction page. The transaction's own value field is only the MRSN sent
// along with it: an order, a collateral deposit or a delegation carries its
// amount in the call data and has value 0, so the lists read "0 MRSN" for
// almost everything (a community admin asked, Dec 2026).
import { CONFIG, KNOWN_CONTRACTS } from './config.js';
import { getMarkets } from './rpc.js';
import { fmtMrsn, fmtUnits, fmtNum, fmtPx, hexToBig, hexToNum, esc } from './format.js';

const ORDERS = '0x0000000000000000000000000000000000000100';
const STAKING = '0x0000000000000000000000000000000000000400';
// Collateral amounts are whole MRSN; on chain 131071 they were wei before this block.
const COLLATERAL_WHOLE_FROM = CONFIG.chainId === 131071 ? 1605600 : 0;

let markets = [];
/** Load the market names and price scales once; call before rendering a list. */
export async function loadAmounts() {
  try { markets = (await getMarkets()) || []; } catch { /* orders then name the market by number */ }
}

const word = (input, i) => { try { return BigInt('0x' + (input.slice(10 + i * 64, 74 + i * 64) || '0')); } catch { return 0n; } };
const dim = (s) => `<span style="color:var(--text-3)">${s}</span>`;
const mrsn = (wei) => `${fmtMrsn(wei)} ${dim('MRSN')}`;

/** { side, size, base, price, tif } of a placeOrder / placeOrderExt call, or null. */
export function decodeOrder(tx) {
  const input = tx.input || '';
  const sel = input.slice(0, 10).toLowerCase();
  if ((tx.to || '').toLowerCase() !== ORDERS || !['0x4c570d73', '0x2c700c15'].includes(sel)) return null;
  const id = Number(word(input, 0));
  const m = markets.find((x) => x.id === id) || { base: `market ${id}`, priceScale: 1 };
  return {
    marketId: id, buy: word(input, 1) !== 0n, base: m.base, size: fmtNum(word(input, 3)),
    price: fmtPx(word(input, 2), m.priceScale || 1),
    tif: ['stays on the book (GTC)', 'fill now or cancel (IOC)', 'all or nothing (FOK)'][Number(word(input, 4))] || '',
  };
}

/** Short HTML for the Amount column: what was sent, ordered, deposited or staked. "-" when the call names no amount. */
export function amountCell(tx) {
  const input = tx.input && tx.input.length >= 10 ? tx.input : '';
  const sel = input.slice(0, 10).toLowerCase();
  const to = (tx.to || '').toLowerCase();
  const value = hexToBig(tx.value || '0x0');
  const order = decodeOrder(tx);
  if (order) {
    return `<span title="${order.buy ? 'Buy' : 'Sell'} order, limit price ${esc(order.price)} USD, ${esc(order.tif)}"><span style="color:var(--${order.buy ? 'up' : 'down'})">${order.buy ? 'Buy' : 'Sell'}</span> ${esc(order.size)} ${esc(order.base)} ${dim('@ ' + esc(order.price))}</span>`;
  }
  if (value > 0n) return mrsn(tx.value);
  if (!input) return mrsn('0x0');
  if (to === ORDERS) {
    if (sel === '0x514fcac7') return dim(`order #${fmtNum(word(input, 0))}`);
    if (sel === '0xbad4a01f' || sel === '0x6112fe2e') {
      const whole = hexToNum(tx.blockNumber ?? tx.block ?? 0) >= COLLATERAL_WHOLE_FROM;
      return whole ? `${fmtNum(word(input, 0))} ${dim('MRSN')}` : mrsn(word(input, 0));
    }
    if (sel === '0x31e087b1' || sel === '0xc4708bdd') return token('0x' + input.slice(34, 74), word(input, 1));
  }
  if (to === STAKING && ['0x026e402b', '0x4d99dd16', '0x2713c8f8', '0x79a2fbcf'].includes(sel)) return mrsn(word(input, 1));
  const c = KNOWN_CONTRACTS[to];
  if (c && c.kind === 'token') {
    if (sel === '0xa9059cbb' || sel === '0x40c10f19' || sel === '0x095ea7b3') return token(to, word(input, 1));
    if (sel === '0x23b872dd') return token(to, word(input, 2));
    if (sel === '0x2e1a7d4d') return token(to, word(input, 0));
  }
  if (c && c.tag === 'vault' && sel === '0x2e1a7d4d') return `${fmtMrsn(word(input, 0))} ${dim('mvMRSN')}`;
  return dim('-');
}

function token(addr, raw) {
  const t = KNOWN_CONTRACTS[(addr || '').toLowerCase()];
  return t && t.kind === 'token' ? `${fmtUnits(raw, t.decimals)} ${dim(esc(t.symbol))}` : `${fmtNum(raw)} ${dim('units')}`;
}
