// JSON-RPC client. Handles batching, the privacy-gate error (-32605) and
// method-not-found (-32601) gracefully so pages can degrade instead of crash.
import { CONFIG, MARKETS } from './config.js';

let _id = 1;

export class RpcError extends Error {
  constructor(code, message, data) { super(message); this.code = code; this.data = data; }
  get privacyGated() { return this.code === -32605; }
  get notFound() { return this.code === -32601; }
}

// The public node allows 100 requests a second per IP and answers more with 429 (seen by the
// browser as a failed fetch). Pages that fan out (validators, blocks) then lost data: a refused
// or failed call is retried twice after a short, jittered pause. JSON-RPC errors are not retried,
// except "rate limit exceeded" (-32005).
export async function rpc(method, params = [], { timeout = 12000, retries = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rpcOnce(method, params, timeout);
    } catch (e) {
      const retryable = e instanceof RpcError ? e.code === -32005 : e?.name !== 'AbortError';
      if (!retryable || attempt >= retries) throw e;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1) + Math.random() * 400));
    }
  }
}

async function rpcOnce(method, params, timeout) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(CONFIG.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: _id++, method, params }),
      signal: ctrl.signal,
    });
    if (res.status === 429) throw new RpcError(-32005, 'rate limit exceeded');
    const json = await res.json();
    if (json.error) throw new RpcError(json.error.code, json.error.message || 'rpc error', json.error.data);
    return json.result;
  } finally { clearTimeout(t); }
}

// rpc that returns null instead of throwing on privacy-gate / not-found / any error.
export async function rpcSafe(method, params = [], opts) {
  try { return await rpc(method, params, opts); }
  catch (e) { return null; }
}

// Multi-call helper. The node does NOT support JSON-RPC batch (array payload →
// parse error), so we issue parallel individual requests with a bounded
// concurrency pool. Returns an array aligned to `calls`; any failure → null.
export async function rpcBatch(calls, { timeout = 12000, concurrency = 12 } = {}) {
  if (!calls.length) return [];
  const out = new Array(calls.length).fill(null);
  let i = 0;
  async function worker() {
    while (i < calls.length) {
      const idx = i++;
      const c = calls[idx];
      out[idx] = await rpcSafe(c.method, c.params || [], { timeout });
    }
  }
  const pool = Array.from({ length: Math.min(concurrency, calls.length) }, worker);
  await Promise.all(pool);
  return out;
}

// --- typed convenience reads ---
export const getChainId = () => rpcSafe('eth_chainId');
export const getBlockNumber = () => rpc('eth_blockNumber');
export const getGasPrice = () => rpcSafe('eth_gasPrice');
export const getBlock = (numOrTag, full = false) => rpc('eth_getBlockByNumber', [numOrTag, full]);
export const getBlockByHash = (h, full = false) => rpc('eth_getBlockByHash', [h, full]);
export const getTx = (h) => rpc('eth_getTransactionByHash', [h]);
export const getReceipt = (h) => rpcSafe('eth_getTransactionReceipt', [h]);
export const getBalance = (a) => rpcSafe('eth_getBalance', [a, 'latest']);
export const getCode = (a) => rpcSafe('eth_getCode', [a, 'latest']);
export const getNonce = (a) => rpcSafe('eth_getTransactionCount', [a, 'latest']);
export const getValidators = () => rpcSafe('mersennet_validators');
export const getCodeAttestation = (a) => rpcSafe('mersennet_getCodeAttestation', [a]);
export const getLogs = (filter) => rpcSafe('eth_getLogs', [filter]);
export const getDomainEvents = (filter) => rpcSafe('mersennet_getDomainEvents', [filter]);
// CLOB
export const getOrderBook = (mkt) => rpcSafe('mersennet_orders_getOrderBook', [mkt]);
export const getOpenOrders = (owner) => rpcSafe('mersennet_orders_getOpenOrders', [owner]);
export const getCollateralAssets = () => rpcSafe('mersennet_orders_getCollateralAssets');
export const getOrdersAccount = (owner) => rpcSafe('mersennet_orders_getAccount', [owner]);
// Protocol switches and parameters (margin bps, wei per collateral unit, armed
// heights). Cached briefly: consumers read it on every page paint.
let _protocol = null; let _protocolAt = 0;
export async function getProtocol() {
  if (_protocol && Date.now() - _protocolAt < 15_000) return _protocol;
  const p = await rpcSafe('mersennet_orders_getProtocol');
  if (p) { _protocol = p; _protocolAt = Date.now(); }
  return _protocol;
}
/** Collateral units → wei for display (1 unit = 1 wei before the settlement switch, 1 MRSN after). */
export async function collateralUnitsToWei(units) {
  const p = await getProtocol();
  let per = 1n; try { per = BigInt((p && p.weiPerCollateralUnit) || 1); } catch {}
  let u = 0n; try { u = BigInt(units || 0); } catch {}
  return u * (per > 0n ? per : 1n);
}
// staking (delegated PoS)
export const getStakingValidators = () => rpcSafe('mersennet_staking_getValidators');
export const getStakingDelegation = (delegator, validator) => rpcSafe('mersennet_staking_getDelegation', [delegator, validator]);
export const getStakingUnbonding = (delegator) => rpcSafe('mersennet_staking_getUnbonding', [delegator]);

// Live market list (markets are permissionless — created via the CLOB
// precompile). Falls back to the static config list on older nodes.
// Cached for the session; call getMarkets(true) to force a refetch.
let _markets = null;
const LISTED = new Set(MARKETS.map((m) => m.id));
export async function getMarkets(force = false) {
  if (_markets && !force) return _markets;
  const live = await rpcSafe('mersennet_orders_getMarkets');
  if (Array.isArray(live) && live.length) {
    _markets = live.map((m) => {
      const raw = String(m.symbol || `MKT-${m.id}`);
      return {
        id: Number(m.id),
        // chain symbols are bare base names; markets are USD-quoted
        symbol: raw.includes('/') ? raw : raw + '/USD',
        base: raw.split('/')[0],
        tickSize: m.tickSize, lotSize: m.lotSize, lastPrice: m.lastPrice,
        // on-chain price = human × priceScale (1 = integer prices)
        priceScale: (() => { try { return Math.max(1, Number(BigInt(m.priceScale ?? 1))); } catch { return 1; } })(),
        status: m.status || 'active',
        // Anyone can create a market on the chain, under any name. Those are real markets
        // but not ours: kept addressable by id, left out of tab lists and counts (same
        // rule as the trade API's LISTED_MARKET_IDS).
        hidden: !LISTED.has(Number(m.id)),
      };
    });
  } else {
    _markets = MARKETS.map((m) => ({ ...m, status: 'active' }));
  }
  return _markets;
}
// privacy / ZK
export const getShieldedRoot = () => rpcSafe('mersennet_getShieldedRoot');
export const getShieldedBalance = () => rpcSafe('mersennet_getShieldedBalance');
export const getShieldedMarketAggregates = () => rpcSafe('mersennet_getShieldedMarketAggregates');
export const getStateProof = (tag) => rpcSafe('mersennet_getStateProof', [tag ?? 'latest']);
export const getLatestStateProof = () => rpcSafe('mersennet_getLatestStateProof');
export const verifyStateProof = (proofHex) => rpc('mersennet_verifyStateProof', [{ proofBincodeHex: proofHex }]);
export const numToTag = (n) => '0x' + BigInt(n).toString(16);
