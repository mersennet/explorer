const http = require('http');
const { Pool } = require('pg');
const contractVerify = require('./contract-verify');

// ─── Config ──────────────────────────────────────────────────────────────────
const RPC_URL = process.env.RPC_URL || 'https://rpc.mersennet.com';
const PORT = parseInt(process.env.PORT) || 3334;
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE) || 50;
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL) || 3000;
const CONCURRENCY = parseInt(process.env.CONCURRENCY) || 10;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

if (!process.env.DB_PASS) {
    console.error('[indexer] DB_PASS environment variable is required');
    process.exit(1);
}
const pool = new Pool({
    user: process.env.DB_USER || 'mersennet',
    password: process.env.DB_PASS,
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME || 'mersennet_explorer',
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
});

let indexing = false;
let rpcId = 1;
let chainHead = 0;
let indexedBlock = -1;
let startTime = Date.now();

// ─── RPC helpers ─────────────────────────────────────────────────────────────
async function rpc(method, params) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params: params || [] });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
        const res = await fetch(RPC_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: controller.signal });
        if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
        const data = await res.json();
        if (data.error) throw new Error(`RPC ${method}: ${data.error.message}`);
        return data.result;
    } finally {
        clearTimeout(timeout);
    }
}

async function rpcParallel(calls, concurrency = CONCURRENCY) {
    const results = new Array(calls.length);
    for (let i = 0; i < calls.length; i += concurrency) {
        const chunk = calls.slice(i, i + concurrency);
        const chunkResults = await Promise.all(
            chunk.map(([method, params]) => rpc(method, params).catch(err => {
                console.error(`[rpc] ${method} failed:`, err.message);
                return undefined; // not answered; null is an answer ("no such block")
            }))
        );
        for (let j = 0; j < chunkResults.length; j++) results[i + j] = chunkResults[j];
    }
    return results;
}

function hexToInt(h) { return h ? parseInt(h, 16) || 0 : 0; }
function hexToBigStr(h) { return h ? (BigInt(h) || 0n).toString() : '0'; }

// ─── DB helpers ──────────────────────────────────────────────────────────────
async function getState(key) {
    const r = await pool.query('SELECT value FROM indexer_state WHERE key = $1', [key]);
    return r.rows.length ? r.rows[0].value : null;
}

async function setState(key, value) {
    await pool.query(
        `INSERT INTO indexer_state (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
        [key, String(value)]
    );
}

// ─── One database, one chain ────────────────────────────────────────────────
// The index belongs to one chain, known by its chain id and the hash of its block 1
// (our nodes do not serve block 0). When the node behind RPC_URL serves another
// chain (a wrong address, a test node) or the same chain id with another history
// (a chain started again from block 0, a rehearsal network that shared the id), its
// blocks would read as a branch switch and the index would be taken down piece by
// piece, so nothing is read or written until the right chain answers again.
//
// A halt is logged when it starts or changes and once when it ends: the checks run
// every few seconds.
function haltLog() {
    let last = null;
    return {
        halt(reason) { if (reason !== last) console.error(`[indexer] HALT: ${reason}`); last = reason; return false; },
        clear(message) { if (last) console.warn(`[indexer] ${message}`); last = null; },
    };
}
const chainHalt = haltLog();
const short = (hash) => (hash ? `${hash.slice(0, 10)}...` : 'none');

async function onOurChain() {
    const [idHex, nodeOne] = await Promise.all([rpc('eth_chainId'), rpc('eth_getBlockByNumber', ['0x1', false])]);
    const chain = hexToInt(idHex);
    if (!chain) throw new Error('the node did not name its chain');
    const nodeHash = nodeOne ? nodeOne.hash : null;
    const untouched = 'nothing read, nothing deleted';

    let ours = await getState('chain_id');
    if (!ours) {
        // Only an empty index takes the chain that answers; one that holds blocks may be of
        // any chain, and a person says which.
        if (await pool.query('SELECT 1 FROM blocks LIMIT 1').then((r) => r.rows.length)) {
            return chainHalt.halt(`this index holds blocks but names no chain. If they are of chain ${chain} (the node's), record it by hand: `
                + `INSERT INTO indexer_state (key, value) VALUES ('chain_id', '${chain}'); ${untouched}`);
        }
        await setState('chain_id', chain);
        ours = String(chain);
        console.log(`[indexer] empty index: it belongs to chain ${chain} from now on`);
    }
    if (String(chain) !== ours) return chainHalt.halt(`the node serves chain ${chain}, this index is chain ${ours}: ${untouched}`);

    if (!nodeHash && hexToInt(await rpc('eth_blockNumber')) >= 1) {
        return chainHalt.halt(`the node (chain ${chain}) does not serve block 1, so it cannot be shown to hold this index's chain: ${untouched}`);
    }
    let one = await getState('chain_block1');
    if (!one && nodeHash) {
        // Not recorded yet (an index from before this check, or a chain adopted before it had
        // a block 1): the index's own block 1, or the node's once the node holds the lowest
        // block stored (a different history differs there too).
        one = await storedHash(1);
        if (!one) {
            const low = (await pool.query('SELECT number, hash FROM blocks ORDER BY number LIMIT 1')).rows[0];
            const there = low ? await rpc('eth_getBlockByNumber', ['0x' + Number(low.number).toString(16), false]) : null;
            if (!low || (there && there.hash === low.hash)) one = nodeHash;
            else {
                return chainHalt.halt(`the node (chain ${chain}) does not hold this index's lowest block ${low.number}, so its block 1 cannot be taken as this index's. `
                    + `If it is, record it by hand: INSERT INTO indexer_state (key, value) VALUES ('chain_block1', '${nodeHash}'); ${untouched}`);
            }
        }
        await setState('chain_block1', one);
    }
    if (one && nodeHash !== one) {
        return chainHalt.halt(`the node serves chain ${chain} with another history (its block 1 is ${short(nodeHash)}, this index's is ${short(one)}): `
            + `a chain started again or another network with the same id: ${untouched}`);
    }
    chainHalt.clear(`the node serves this index's chain ${ours} again: going on`);
    return true;
}

async function insertBlocks(blocks) {
    if (!blocks.length) return;
    const values = [];
    const params = [];
    let idx = 1;
    for (const b of blocks) {
        values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
        params.push(
            hexToInt(b.number),
            b.hash,
            b.parentHash || '',
            hexToInt(b.timestamp),
            (b.miner || '').toLowerCase(),
            hexToInt(b.gasUsed),
            hexToInt(b.gasLimit),
            Array.isArray(b.transactions) ? b.transactions.length : 0,
            hexToInt(b.size || '0x0'),
            b.extraData || ''
        );
    }
    await pool.query(
        `INSERT INTO blocks (number, hash, parent_hash, timestamp, miner, gas_used, gas_limit, tx_count, size, extra_data)
         VALUES ${values.join(',')}
         ON CONFLICT (number) DO NOTHING`,
        params
    );
}

async function insertTransactions(txs) {
    if (!txs.length) return;
    const values = [];
    const params = [];
    let idx = 1;
    for (const tx of txs) {
        values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
        const methodId = tx.input && tx.input.length >= 10 ? tx.input.slice(0, 10) : null;
        params.push(
            tx.hash,
            tx._blockNumber,
            tx._txIndex,
            tx._timestamp,
            (tx.from || '').toLowerCase(),
            tx.to ? tx.to.toLowerCase() : null,
            tx.value || '0x0',
            hexToInt(tx.gas),
            tx.gasPrice || tx.maxFeePerGas || '0x0',
            tx.input || '0x',
            hexToInt(tx.nonce || '0x0'),
            methodId,
            tx._contractAddress || null
        );
    }
    await pool.query(
        `INSERT INTO transactions (hash, block_number, tx_index, timestamp, from_addr, to_addr, value, gas, gas_price, input, nonce, method_id, contract_address)
         VALUES ${values.join(',')}
         ON CONFLICT (hash) DO NOTHING`,
        params
    );
}

async function insertTokenTransfers(transfers) {
    if (!transfers.length) return;
    const values = [];
    const params = [];
    let idx = 1;
    for (const t of transfers) {
        values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
        params.push(
            t.txHash,
            t.logIndex,
            t.blockNumber,
            t.tokenAddress,
            t.from,
            t.to,
            t.amount
        );
    }
    await pool.query(
        `INSERT INTO token_transfers (tx_hash, log_index, block_number, token_address, from_addr, to_addr, amount)
         VALUES ${values.join(',')}
         ON CONFLICT (tx_hash, log_index) DO NOTHING`,
        params
    );
}

async function updateReceiptData(receipts) {
    if (!receipts.length) return;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const r of receipts) {
            if (!r || !r.transactionHash) continue;
            await client.query(
                `UPDATE transactions SET gas_used = $1, status = $2, contract_address = $3 WHERE hash = $4`,
                [
                    hexToInt(r.gasUsed),
                    hexToInt(r.status),
                    r.contractAddress ? r.contractAddress.toLowerCase() : null,
                    r.transactionHash
                ]
            );
        }
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
    }
}

// ─── Block processing ────────────────────────────────────────────────────────
function extractTxs(block) {
    if (!block || !Array.isArray(block.transactions)) return [];
    const blockNum = hexToInt(block.number);
    const ts = hexToInt(block.timestamp);
    return block.transactions
        .filter(tx => typeof tx === 'object' && tx.hash)
        .map((tx, i) => ({
            ...tx,
            _blockNumber: blockNum,
            _txIndex: hexToInt(tx.transactionIndex || '0x0'),
            _timestamp: ts,
        }));
}

function extractTokenTransfers(logs) {
    const transfers = [];
    if (!Array.isArray(logs)) return transfers;
    for (const log of logs) {
        if (!log.topics || log.topics.length < 3 || log.topics[0] !== TRANSFER_TOPIC) continue;
        const fromTopic = log.topics[1], toTopic = log.topics[2];
        if (!fromTopic || fromTopic.length < 66 || !toTopic || toTopic.length < 66) continue;
        transfers.push({
            txHash: log.transactionHash,
            logIndex: hexToInt(log.logIndex || '0x0'),
            blockNumber: hexToInt(log.blockNumber),
            tokenAddress: (log.address || '').toLowerCase(),
            from: ('0x' + fromTopic.slice(26)).toLowerCase(),
            to: ('0x' + toTopic.slice(26)).toLowerCase(),
            amount: log.data || '0x0',
        });
    }
    return transfers;
}

// ─── Reorg safety ────────────────────────────────────────────────────────────
// After a network split heals, a node on the side that lost rolls back its
// unfinalized blocks (up to 256) and follows the other branch. Blocks indexed
// from the abandoned branch are found by hash, removed with their transactions
// and transfers, and indexing resumes where the branches part. The index never
// takes down more than the nodes can roll back: when no block within that window
// agrees, the node is behind or serves another history, and the indexer waits.
const MAX_REWIND = 256;
const depthHalt = haltLog();

async function storedHash(n) {
    const r = await pool.query('SELECT hash FROM blocks WHERE number = $1', [n]);
    return r.rows[0] ? r.rows[0].hash : null;
}

// Where the index and the node part: null when the index still matches the node
// (or the node cannot be asked right now), { fork } with the lowest indexed height
// the node no longer holds, or { deeper: top } when none of the last MAX_REWIND
// indexed blocks below `top` agrees with the node.
async function findReorgPoint(tip) {
    const top = await pool.query(
        'SELECT number, hash FROM blocks WHERE number <= $1 ORDER BY number DESC LIMIT 1', [tip]);
    if (!top.rows[0]) return null;
    const topNum = Number(top.rows[0].number);
    let nodeBlock;
    try {
        nodeBlock = await rpc('eth_getBlockByNumber', ['0x' + topNum.toString(16), false]);
    } catch (e) {
        return null;
    }
    if (nodeBlock && nodeBlock.hash === top.rows[0].hash) return null;
    // Taking down `fork`..topNum must stay within MAX_REWIND blocks.
    const floor = Math.max(0, topNum - MAX_REWIND);
    let fork = topNum;
    for (let n = topNum - 1; n >= floor; n--) {
        const mine = await storedHash(n);
        if (!mine) continue; // a gap in the index: look further down
        const b = await rpc('eth_getBlockByNumber', ['0x' + n.toString(16), false]);
        if (b && b.hash === mine) return { fork };
        fork = n;
    }
    return { deeper: topNum };
}

// Takes down the blocks from `fork` up. Refuses (false) more than MAX_REWIND of them.
async function rewindTo(fork) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const top = Number((await client.query('SELECT max(number) AS n FROM blocks')).rows[0].n ?? fork - 1);
        if (top - fork + 1 > MAX_REWIND) {
            await client.query('ROLLBACK');
            depthHalt.halt(`asked to take down blocks ${fork}-${top}, more than the ${MAX_REWIND} a node can roll back: nothing deleted`);
            return false;
        }
        await uncountAddresses(client, fork);
        await unscoreTurns(client, fork);
        const t = await client.query('DELETE FROM token_transfers WHERE block_number >= $1', [fork]);
        const x = await client.query('DELETE FROM transactions WHERE block_number >= $1', [fork]);
        const b = await client.query('DELETE FROM blocks WHERE number >= $1', [fork]);
        await client.query(
            `INSERT INTO indexer_state (key, value, updated_at) VALUES ('last_indexed_block', $1, NOW())
             ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
            [String(fork - 1)]
        );
        await client.query('COMMIT');
        console.warn(`[indexer] REORG: the node no longer holds blocks from ${fork} (it followed another branch); removed ${b.rowCount} blocks, ${x.rowCount} txs, ${t.rowCount} transfers; re-indexing from ${fork}`);
    } catch (e) {
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
    }
    indexedBlock = fork - 1;
    return true;
}

// ─── Addresses: transaction counts and balances ──────────────────────────────
// One row per address that appears in the index, for the explorer's Addresses
// page. Counts follow the index (each block range is added once, a branch switch
// takes its blocks off again in the same database transaction), so a ranking is
// an index lookup; counting all transactions on every request took 24 s at 36 M.
// Balances are the native MRSN of each address, read from the node.
const STATS_KEY = 'address_stats_block';
const STATS_CHUNK = parseInt(process.env.STATS_CHUNK) || 100000;
const STATS_INTERVAL = parseInt(process.env.STATS_INTERVAL) || 5 * 60 * 1000;
const COUNT_SQL = `SELECT addr, count(*)::bigint AS n FROM (
        SELECT from_addr AS addr FROM transactions WHERE block_number BETWEEN $1 AND $2
        UNION ALL
        SELECT to_addr AS addr FROM transactions WHERE block_number BETWEEN $1 AND $2 AND to_addr IS NOT NULL
    ) u GROUP BY addr`;

// The last counted block; locks the row so counting and a branch switch take turns.
async function lockStatsCursor(client) {
    await client.query(`INSERT INTO indexer_state (key, value) VALUES ($1, '-1') ON CONFLICT (key) DO NOTHING`, [STATS_KEY]);
    const r = await client.query('SELECT value FROM indexer_state WHERE key = $1 FOR UPDATE', [STATS_KEY]);
    return parseInt(r.rows[0].value);
}

async function setStatsCursor(client, n) {
    await client.query('UPDATE indexer_state SET value = $2, updated_at = NOW() WHERE key = $1', [STATS_KEY, String(n)]);
}

// Blocks from `fork` are about to be deleted: take their transactions off the counts.
async function uncountAddresses(client, fork) {
    const cursor = await lockStatsCursor(client);
    if (cursor < fork) return;
    await client.query(`UPDATE address_stats a SET tx_count = a.tx_count - c.n FROM (${COUNT_SQL}) c WHERE a.addr = c.addr`, [fork, cursor]);
    await setStatsCursor(client, fork - 1);
}

async function countAddresses() {
    for (;;) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const cursor = await lockStatsCursor(client);
            const top = await client.query(`SELECT value FROM indexer_state WHERE key = 'last_indexed_block'`);
            const last = top.rows[0] ? parseInt(top.rows[0].value) : -1;
            const to = Math.min(last, cursor + STATS_CHUNK);
            if (to <= cursor) { await client.query('COMMIT'); return; }
            const range = [cursor + 1, to];
            await client.query(`INSERT INTO address_stats (addr, tx_count) ${COUNT_SQL}
                ON CONFLICT (addr) DO UPDATE SET tx_count = address_stats.tx_count + EXCLUDED.tx_count`, range);
            // Addresses that never sent or received a transaction themselves: proposers, created
            // contracts, token holders.
            await client.query(`INSERT INTO address_stats (addr, tx_count) SELECT DISTINCT addr, 0 FROM (
                    SELECT miner AS addr FROM blocks WHERE number BETWEEN $1 AND $2
                    UNION ALL SELECT contract_address FROM transactions WHERE block_number BETWEEN $1 AND $2 AND contract_address IS NOT NULL
                    UNION ALL SELECT from_addr FROM token_transfers WHERE block_number BETWEEN $1 AND $2
                    UNION ALL SELECT to_addr FROM token_transfers WHERE block_number BETWEEN $1 AND $2
                ) u WHERE addr ~ '^0x[0-9a-f]{40}$' ON CONFLICT (addr) DO NOTHING`, range);
            await setStatsCursor(client, to);
            await client.query('COMMIT');
            if (to >= last) return;
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            throw e;
        } finally {
            client.release();
        }
    }
}

async function readBalances() {
    const addrs = (await pool.query('SELECT addr FROM address_stats')).rows.map((r) => r.addr);
    for (let i = 0; i < addrs.length; i += 500) {
        const part = addrs.slice(i, i + 500);
        const hex = await rpcParallel(part.map((a) => ['eth_getBalance', [a, 'latest']]));
        const ok = part.map((a, j) => [a, hex[j]]).filter(([, v]) => v != null); // a failed read keeps the last value
        if (!ok.length) continue;
        await pool.query(`UPDATE address_stats a SET balance = v.balance FROM
                (SELECT unnest($1::text[]) AS addr, unnest($2::numeric[]) AS balance) v
            WHERE a.addr = v.addr AND a.balance IS DISTINCT FROM v.balance`,
            [ok.map(([a]) => a), ok.map(([, v]) => hexToBigStr(v))]);
    }
    if (addrs.length) await setState('address_balances_at', Math.floor(Date.now() / 1000));
}

// Ordered by the columns themselves: a bare "balance" would mean the text in the output.
async function topAddresses(sort, limit, offset = 0) {
    const order = sort === 'balance' ? 'a.balance DESC, a.tx_count DESC' : 'a.tx_count DESC, a.balance DESC';
    return (await pool.query(`SELECT a.addr, a.tx_count::float8 AS tx_count, a.balance::text AS balance
        FROM address_stats a ORDER BY ${order}, a.addr LIMIT $1 OFFSET $2`, [limit, offset])).rows;
}

// Transactions of one address: counted for an ordinary one, the kept count for a busy one
// (the order book's 36 M took 12 s). The kept count lags up to five minutes and has a
// transaction from an address to itself twice.
const COUNT_EXACTLY_BELOW = 20000;
async function addressTxTotal(addr) {
    const kept = (await pool.query('SELECT tx_count::float8 AS n FROM address_stats WHERE addr = $1', [addr])).rows[0];
    if (kept && kept.n >= COUNT_EXACTLY_BELOW) return kept.n;
    return (await pool.query('SELECT count(*)::int AS n FROM transactions WHERE from_addr = $1 OR to_addr = $1', [addr])).rows[0].n;
}

let refreshingStats = false;
async function refreshAddressStats() {
    if (refreshingStats) return;
    refreshingStats = true;
    try {
        if (!await onOurChain()) return;
        await countAddresses();
        await readBalances();
    } catch (e) {
        console.error('[addresses] refresh failed:', e.message);
    } finally {
        refreshingStats = false;
    }
}

// ─── Validators: leader turns ────────────────────────────────────────────────
// Who was meant to propose each block, worked out from the blocks the way the node
// does it, so the explorer can show each validator's uptime: the share of its own
// turns in which it proposed. A block carries its proposer but not the round it was
// proposed at, so the round is found as the node finds it (node: engine.rs
// leader_rotation, leader_for_height, record_leader_slots; staking.rs is_benched):
//
//   * the leader of height h at round r is rotation[(h + r) % len], where the rotation
//     is the epoch's consensus set in address order, minus the validators benched for
//     the rest of the epoch (>= 3 missed slots and missed * 10 >= proposed), never empty;
//   * the proposer took the height at the smallest round it leads; the leaders of the
//     rounds before it did not propose. The round-0 leader is the one whose own turn it
//     was; the later ones are backup leaders that waited;
//   * the counters behind benching reset at each epoch's first block. Before
//     `primarySlotMissesHeight` every leader before the proposer is charged a missed
//     slot, from it only the round-0 leader (chains without the setting: always all).
//
// The set of an epoch is not in the blocks and the node only reports the current one
// (`mersennet_validatorSet`), so it is recorded while the node is in that epoch: an epoch
// the indexer did not see live has no turns (its blocks still count as proposed). The
// result is checked against the node's own counters for the current epoch
// (`proposedSlots`, `missedSlots`); the outcome is served with the numbers.
//
// Branch switches: turns are stored per block and taken down with the blocks; the
// per-epoch and per-day sums of the epochs and days touched are worked out again.
const BENCH_MISSES = 3;               // staking.rs BENCH_MISSES
const MAX_LEADER_ROUND_WINDOW = 32;   // engine.rs MAX_LEADER_ROUND_WINDOW
const TURNS_KEY = 'turns_block';      // the last block whose turn is stored
const TURNS_CHECK_KEY = 'turns_check';
const TURNS_CHECK_MS = parseInt(process.env.TURNS_CHECK_MS) || 60_000;
// Per-block turns are kept this many blocks (35 days at 2 s); the per-epoch and per-day
// sums are kept for good.
const TURNS_KEEP_BLOCKS = parseInt(process.env.TURNS_KEEP_BLOCKS) || 35 * 43_200;

const isBenched = (st, a) => {
    const m = st.missed.get(a) || 0;
    return m >= BENCH_MISSES && m * 10 >= (st.proposed.get(a) || 0);
};
/** Counters of one epoch so far (both start at 0 at the epoch's first block). */
function newTurnState() { return { missed: new Map(), proposed: new Map() }; }
const bump = (map, a) => map.set(a, (map.get(a) || 0) + 1);

/** The rotation the node uses for height `h` of an epoch with consensus set `set` (sorted). */
function leaderRotation(set, st, h, benchHeight) {
    if (!(benchHeight > 0) || h < benchHeight || set.length <= 1) return set;
    const kept = set.filter((a) => !isBenched(st, a));
    return kept.length ? kept : set;
}

/**
 * The turn of block `h`, proposed by `proposer`, with the epoch's counters `st` as they stood
 * after block h-1; updates `st` as the node does. Returns { leader, round, waited }: the round-0
 * leader, the round the proposer took the height at (-1 when it leads none within the window),
 * and the backup leaders of rounds 1.. before it (they waited, or the window ran out).
 */
function leaderTurn(set, st, h, proposer, { benchHeight = 0, primaryHeight = 0 } = {}) {
    const rot = leaderRotation(set, st, h, benchHeight);
    const before = [];
    let round = -1;
    for (let r = 0; r < MAX_LEADER_ROUND_WINDOW; r++) {
        const l = rot[(h + r) % rot.length];
        if (l === proposer) { round = r; break; }
        before.push(l);
    }
    countTurn(st, h, proposer, before, primaryHeight);
    return { leader: rot[h % rot.length], round, waited: before.slice(1) };
}

/** The node's counters for one block (record_slots). `before`: the leaders before the proposer. */
function countTurn(st, h, proposer, before, primaryHeight) {
    const charged = primaryHeight > 0 && h >= primaryHeight ? before.slice(0, 1) : before;
    for (const a of charged) bump(st.missed, a);
    bump(st.proposed, proposer);
}

/** Counters again from stored turns (rows ordered by number). */
function countStoredTurns(st, rows, primaryHeight) {
    for (const r of rows) {
        const before = Number(r.round) === 0 ? [] : [r.leader, ...(r.waited || [])];
        countTurn(st, Number(r.number), r.proposer, before, primaryHeight);
    }
    return st;
}

async function epochSet(epoch) {
    const r = await pool.query('SELECT * FROM validator_epoch_sets WHERE epoch = $1', [epoch]);
    return r.rows[0] || null;
}

// The node's open validator set (null without one), and the set of the epoch it is in,
// recorded once.
async function readNodeSet() {
    const v = await rpc('mersennet_validatorSet');
    return v && v.active && v.params ? v : null;
}
async function recordEpochSet(v) {
    const eb = Number(v.params.epochBlocks) || 0;
    const epoch = Number(v.epoch), height = Number(v.height);
    const set = [...new Set((v.consensusValidators || v.activeSet || []).map((a) => String(a).toLowerCase()))].sort();
    if (!eb || !set.length || Math.floor(height / eb) !== epoch) return;
    const first = Math.max(epoch * eb, Number(v.params.activationHeight) || 0);
    await pool.query(
        `INSERT INTO validator_epoch_sets (epoch, first_block, epoch_blocks, validators, bench_height, primary_height, seen_height)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (epoch) DO NOTHING`,
        [epoch, first, eb, set, Number(v.params.benchHeight) || 0, Number(v.params.primarySlotMissesHeight) || 0, height]);
}

// Sums of stored turns: one block's turn counts for its round-0 leader (a turn, proposed or
// missed), for its proposer (a block; "covered" when it was another validator's turn) and for
// each backup leader that waited.
const TURN_PARTS = `
    SELECT epoch, ts, leader AS address, 1 AS turns, (round = 0)::int AS own, (round <> 0)::int AS missed, 0 AS covered, 0 AS waits, 0 AS blocks FROM vs
    UNION ALL SELECT epoch, ts, proposer, 0, 0, 0, (round <> 0)::int, 0, 1 FROM vs
    UNION ALL SELECT epoch, ts, w, 0, 0, 0, 0, 1, 0 FROM vs, unnest(waited) AS w`;
const EPOCH_SUMS = (where) => `WITH vs AS (SELECT * FROM validator_slots WHERE ${where})
    SELECT epoch, address, sum(turns)::int AS turns, sum(own)::int AS own, sum(missed)::int AS missed,
           sum(covered)::int AS covered, sum(waits)::int AS waits, sum(blocks)::int AS blocks
      FROM (${TURN_PARTS}) u GROUP BY epoch, address`;
const DAY_SUMS = (where) => `WITH vs AS (SELECT * FROM validator_slots WHERE ${where})
    SELECT (to_timestamp(ts) AT TIME ZONE 'UTC')::date AS day, address, sum(turns)::int AS turns, sum(own)::int AS own,
           sum(blocks)::int AS blocks
      FROM (${TURN_PARTS}) u GROUP BY 1, address`;
const ADD = (cols) => cols.map((c) => `${c} = t.${c} + EXCLUDED.${c}`).join(', ');

async function addTurnSums(client, from, to) {
    const range = 'number BETWEEN $1 AND $2';
    await client.query(`INSERT INTO validator_epochs AS t (epoch, address, turns, own, missed, covered, waits, blocks) ${EPOCH_SUMS(range)}
        ON CONFLICT (epoch, address) DO UPDATE SET ${ADD(['turns', 'own', 'missed', 'covered', 'waits', 'blocks'])}`, [from, to]);
    await client.query(`INSERT INTO validator_days AS t (day, address, turns, own, blocks) ${DAY_SUMS(range)}
        ON CONFLICT (day, address) DO UPDATE SET ${ADD(['turns', 'own', 'blocks'])}`, [from, to]);
    await client.query(`UPDATE validator_epoch_sets s SET scored_to = GREATEST(COALESCE(s.scored_to, 0), x.hi),
            start_ts = COALESCE(s.start_ts, x.lo_ts), end_ts = GREATEST(COALESCE(s.end_ts, 0), x.hi_ts)
        FROM (SELECT epoch, max(number) AS hi, min(ts) AS lo_ts, max(ts) AS hi_ts FROM validator_slots
               WHERE number BETWEEN $1 AND $2 GROUP BY epoch) x WHERE s.epoch = x.epoch`, [from, to]);
}

// Blocks from `fork` are about to be deleted (same database transaction): their turns go,
// the sums of their epochs and days are worked out again from the turns left, and a set
// recorded for an epoch that starts in the abandoned blocks is forgotten (it is recorded
// again while the node is in that epoch).
async function unscoreTurns(client, fork) {
    const kept = (await client.query('SELECT value FROM indexer_state WHERE key = $1 FOR UPDATE', [TURNS_KEY])).rows[0];
    if (!kept) return; // nothing scored yet
    const cursor = parseInt(kept.value);
    const first = (await client.query('SELECT epoch, ts FROM validator_slots WHERE number >= $1 ORDER BY number LIMIT 1', [fork])).rows[0];
    if (first) {
        // The UTC day of the first block taken down, as text and as its first second.
        const { day, dayStart } = (await client.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day, extract(epoch from d)::bigint AS "dayStart"
            FROM (SELECT (to_timestamp($1::bigint) AT TIME ZONE 'UTC')::date AS d) x`, [first.ts])).rows[0];
        await client.query('DELETE FROM validator_slots WHERE number >= $1', [fork]);
        await client.query('DELETE FROM validator_epochs WHERE epoch >= $1', [first.epoch]);
        await client.query(`INSERT INTO validator_epochs (epoch, address, turns, own, missed, covered, waits, blocks) ${EPOCH_SUMS('epoch >= $1')}`, [first.epoch]);
        await client.query('DELETE FROM validator_days WHERE day >= $1::date', [day]);
        await client.query(`INSERT INTO validator_days (day, address, turns, own, blocks) ${DAY_SUMS('ts >= $1')}`, [dayStart]);
        await client.query(`UPDATE validator_epoch_sets s SET scored_to = x.hi, end_ts = x.hi_ts
            FROM (SELECT epoch, max(number) AS hi, max(ts) AS hi_ts FROM validator_slots WHERE epoch >= $1 GROUP BY epoch) x
            WHERE s.epoch = x.epoch`, [first.epoch]);
        await client.query(`UPDATE validator_epoch_sets SET scored_to = NULL, start_ts = NULL, end_ts = NULL
            WHERE epoch >= $1 AND NOT EXISTS (SELECT 1 FROM validator_slots v WHERE v.epoch = validator_epoch_sets.epoch)`, [first.epoch]);
    }
    await client.query('DELETE FROM validator_epoch_sets WHERE first_block >= $1', [fork]);
    if (cursor >= fork) await client.query('UPDATE indexer_state SET value = $2, updated_at = NOW() WHERE key = $1', [TURNS_KEY, String(fork - 1)]);
}

// Stores the turns of the indexed blocks not scored yet, an epoch at a time.
async function scoreTurns() {
    let cursor = parseInt(await getState(TURNS_KEY));
    if (!(cursor >= 0)) {
        const r = (await pool.query('SELECT min(first_block) AS b FROM validator_epoch_sets')).rows[0];
        if (r.b == null) return;
        cursor = Number(r.b) - 1;
    }
    while (cursor < indexedBlock) {
        const from = cursor + 1;
        const any = (await pool.query('SELECT epoch_blocks FROM validator_epoch_sets ORDER BY epoch DESC LIMIT 1')).rows[0];
        if (!any) return;
        const eb = Number(any.epoch_blocks);
        const epoch = Math.floor(from / eb);
        const set = await epochSet(epoch);
        if (!set || from < Number(set.first_block)) {
            // No set for this epoch (not seen live) or before the open set: skip to the next
            // epoch that has one; the newest epoch waits for its set.
            const next = (await pool.query('SELECT min(first_block) AS b FROM validator_epoch_sets WHERE first_block >= $1', [from])).rows[0].b;
            if (next == null) return;
            cursor = Math.min(Number(next), indexedBlock + 1) - 1;
            await setState(TURNS_KEY, cursor);
            continue;
        }
        const to = Math.min(indexedBlock, (epoch + 1) * eb - 1, from + 1999);
        const params = { benchHeight: Number(set.bench_height), primaryHeight: Number(set.primary_height) };
        const done = (await pool.query('SELECT number, leader, proposer, round, waited FROM validator_slots WHERE epoch = $1 AND number < $2 ORDER BY number', [epoch, from])).rows;
        const st = countStoredTurns(newTurnState(), done, params.primaryHeight);
        const blocks = new Map((await pool.query('SELECT number, miner, timestamp FROM blocks WHERE number BETWEEN $1 AND $2', [from, to]))
            .rows.map((b) => [Number(b.number), { miner: b.miner, ts: Number(b.timestamp) }]));
        const rows = [];
        for (let h = from; h <= to; h++) {
            let b = blocks.get(h);
            if (!b) { // a hole in the index: the node's block
                const nb = await rpc('eth_getBlockByNumber', ['0x' + h.toString(16), false]).catch(() => null);
                if (!nb) break;
                b = { miner: String(nb.proposer || nb.miner || '').toLowerCase(), ts: hexToInt(nb.timestamp) };
            }
            const t = leaderTurn(set.validators, st, h, String(b.miner || '').toLowerCase(), params);
            rows.push([h, epoch, b.ts, t.leader, String(b.miner || '').toLowerCase(), t.round, t.waited]);
        }
        if (!rows.length) return;
        const last = rows[rows.length - 1][0];
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query(`INSERT INTO indexer_state (key, value) VALUES ($1, '-1') ON CONFLICT (key) DO NOTHING`, [TURNS_KEY]);
            const now = (await client.query('SELECT value FROM indexer_state WHERE key = $1 FOR UPDATE', [TURNS_KEY])).rows[0].value;
            if (parseInt(now) > cursor) { await client.query('ROLLBACK'); return; } // moved meanwhile
            for (let i = 0; i < rows.length; i += 500) {
                const part = rows.slice(i, i + 500);
                const values = [], params2 = [];
                part.forEach((r, j) => {
                    values.push(`($${j * 7 + 1}, $${j * 7 + 2}, $${j * 7 + 3}, $${j * 7 + 4}, $${j * 7 + 5}, $${j * 7 + 6}, $${j * 7 + 7}::text[])`);
                    params2.push(...r);
                });
                await client.query(`INSERT INTO validator_slots (number, epoch, ts, leader, proposer, round, waited) VALUES ${values.join(',')}
                    ON CONFLICT (number) DO NOTHING`, params2);
            }
            await addTurnSums(client, from, last);
            await client.query('UPDATE indexer_state SET value = $2, updated_at = NOW() WHERE key = $1', [TURNS_KEY, String(last)]);
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            throw e;
        } finally {
            client.release();
        }
        cursor = last;
        if (last < to) return; // a block did not load: next cycle
    }
}

// The explorer's counters against the node's for the epoch the node is in (`v`: its
// mersennet_validatorSet answer). False when the turns are not stored up to the node's
// height yet (asked again next cycle).
async function checkTurns(v) {
    const H = Number(v.height), E = Number(v.epoch);
    const cursor = parseInt(await getState(TURNS_KEY));
    if (!(cursor >= H)) return false;
    const set = await epochSet(E);
    if (!set || H < Number(set.first_block)) return true;
    const first = Number(set.first_block);
    const rows = (await pool.query('SELECT number, leader, proposer, round, waited FROM validator_slots WHERE number BETWEEN $1 AND $2 ORDER BY number', [first, H])).rows;
    const st = countStoredTurns(newTurnState(), rows, Number(set.primary_height));
    const waits = new Map();
    for (const r of rows) for (const w of r.waited || []) bump(waits, w);
    const byId = new Map((v.validators || []).map((x) => [String(x.identity).toLowerCase(), x]));
    const nodeSet = [...new Set((v.consensusValidators || []).map((a) => String(a).toLowerCase()))].sort();
    const differ = [], waitsDiffer = [];
    let nodeCountsWaits = false;
    for (const a of set.validators) {
        const n = byId.get(a) || {};
        const mine = { proposed: st.proposed.get(a) || 0, missed: st.missed.get(a) || 0 };
        if (Number(n.proposedSlots) !== mine.proposed || Number(n.missedSlots) !== mine.missed) {
            differ.push({ address: a, node: { proposed: n.proposedSlots ?? null, missed: n.missedSlots ?? null }, explorer: mine });
        }
        if (n.failoverMissedSlots !== undefined) {
            nodeCountsWaits = true;
            if (Number(n.failoverMissedSlots) !== (waits.get(a) || 0)) waitsDiffer.push({ address: a, node: Number(n.failoverMissedSlots), explorer: waits.get(a) || 0 });
        }
    }
    const result = {
        height: H, epoch: E, at: new Date().toISOString(), validators: set.validators.length,
        complete: rows.length === H - first + 1,
        sameSet: nodeSet.join() === set.validators.join(),
        differ: differ.slice(0, 60),
        // The node counts backup waits from the blocks it applied since it started (not chain
        // state): fewer than ours after a restart is not an error.
        ...(nodeCountsWaits ? { backupWaitsDiffer: waitsDiffer.slice(0, 60) } : {}),
    };
    result.agree = result.complete && result.sameSet && differ.length === 0;
    await setState(TURNS_CHECK_KEY, JSON.stringify(result));
    if (!result.agree) {
        await setState('turns_check_disagreed', JSON.stringify(result));
        console.warn(`[turns] the node's slot counters at block ${H} differ from the explorer's for ${differ.length} validator(s)${result.complete ? '' : ' (turns missing)'}${result.sameSet ? '' : ' (another set)'}`);
    }
    return true;
}

let turnsCheckAt = 0;
let turnsPrunedAt = 0;
// Before an indexing cycle reads the head: the node's validator set when this round needs it
// (no epoch recorded yet, the node in a newer epoch than the last recorded, or the check due),
// asked first so that the cycle indexes at least up to the height the answer describes.
async function turnsBefore() {
    try {
        const last = (await pool.query('SELECT epoch, epoch_blocks FROM validator_epoch_sets ORDER BY epoch DESC LIMIT 1')).rows[0];
        const due = Date.now() - turnsCheckAt >= TURNS_CHECK_MS;
        if (last && !due && Math.floor(chainHead / Number(last.epoch_blocks)) <= Number(last.epoch)) return null;
        const v = await readNodeSet();
        if (v) await recordEpochSet(v);
        return v;
    } catch (e) {
        console.error('[turns]', e.message);
        return null;
    }
}
// After the cycle: the turns of the new blocks, the check when due, the pruning now and then.
// Never stops the indexer.
async function turnsAfter(v) {
    try {
        await scoreTurns();
        if (v && Date.now() - turnsCheckAt >= TURNS_CHECK_MS) {
            const done = await checkTurns(v);
            // Not stored up to the node's height: next cycle when it is a block or two ahead
            // (the head moved during the cycle), otherwise after the interval.
            if (done || Number(v.height) - indexedBlock > 5) turnsCheckAt = Date.now();
        }
        if (Date.now() - turnsPrunedAt > 3600_000) {
            turnsPrunedAt = Date.now();
            const cursor = parseInt(await getState(TURNS_KEY));
            if (cursor > TURNS_KEEP_BLOCKS) await pool.query('DELETE FROM validator_slots WHERE number < $1', [cursor - TURNS_KEEP_BLOCKS]);
        }
    } catch (e) {
        console.error('[turns]', e.message);
    }
}

// ── Turns for the API ──
const W = ['turns', 'own', 'missed', 'covered', 'waits', 'blocks'];
const sumCols = (alias, cond) => W.map((c) => `COALESCE(sum(${c}) FILTER (WHERE ${cond}), 0)::int AS ${alias}_${c}`).join(', ');
const pick = (row, alias) => W.map((c) => row[`${alias}_${c}`]);
let turnsCache = { at: 0, body: null };

async function turnsSummary() {
    if (turnsCache.body && Date.now() - turnsCache.at < 10_000) return turnsCache.body;
    const sets = (await pool.query(`SELECT epoch::float8 AS epoch, first_block::float8 AS first_block, epoch_blocks, scored_to::float8 AS scored_to,
            start_ts::float8 AS start_ts, end_ts::float8 AS end_ts FROM validator_epoch_sets WHERE scored_to IS NOT NULL ORDER BY epoch DESC LIMIT 800`)).rows;
    const check = await getState(TURNS_CHECK_KEY);
    const disagreed = await getState('turns_check_disagreed');
    if (!sets.length) return { ready: false, check: check ? JSON.parse(check) : null };
    const cur = sets[0];
    const now = cur.end_ts; // chain time of the last block with a turn
    const eb = cur.epoch_blocks;
    const windowOf = async (secs) => {
        const cut = now - secs;
        const inWindow = sets.filter((s) => s.start_ts >= cut);
        const firstBlock = (await pool.query('SELECT number::float8 AS n FROM blocks WHERE timestamp >= $1 ORDER BY timestamp LIMIT 1', [cut])).rows[0]?.n;
        const firstEpoch = Math.floor((firstBlock ?? cur.first_block) / eb);
        return { from: inWindow.length ? inWindow[inWindow.length - 1].epoch : cur.epoch, epochs: inWindow.length, epochsInWindow: cur.epoch - firstEpoch + 1 };
    };
    const [d7, d30] = [await windowOf(7 * 86400), await windowOf(30 * 86400)];
    const low = Math.min(d7.from, d30.from, cur.epoch - 1);
    const sums = (await pool.query(`SELECT address, ${sumCols('e', 'epoch = $1')}, ${sumCols('p', 'epoch = $1 - 1')},
            ${sumCols('w7', 'epoch >= $2')}, ${sumCols('w30', 'epoch >= $3')}
        FROM validator_epochs WHERE epoch >= $4 GROUP BY address`, [cur.epoch, d7.from, d30.from, low])).rows;
    const days = (await pool.query(`SELECT address, count(*) FILTER (WHERE blocks > 0)::int AS with_blocks
        FROM validator_days WHERE day > (to_timestamp($1) AT TIME ZONE 'UTC')::date - 30 GROUP BY address`, [now])).rows;
    const trendEpochs = sets.slice(0, 24).map((s) => s.epoch).reverse();
    const trend = (await pool.query('SELECT epoch::float8 AS epoch, address, turns, own FROM validator_epochs WHERE epoch >= $1',
        [trendEpochs[0]])).rows;
    const out = new Map();
    const entry = (a) => { if (!out.has(a)) out.set(a, { address: a, trend: trendEpochs.map(() => null), days30: 0 }); return out.get(a); };
    for (const r of sums) Object.assign(entry(r.address), { epoch: pick(r, 'e'), previous: pick(r, 'p'), d7: pick(r, 'w7'), d30: pick(r, 'w30') });
    for (const r of days) entry(r.address).days30 = r.with_blocks;
    const at = new Map(trendEpochs.map((e, i) => [e, i]));
    for (const r of trend) if (at.has(r.epoch)) entry(r.address).trend[at.get(r.epoch)] = [r.own, r.turns];
    const body = {
        ready: true,
        fields: W,
        epochBlocks: eb,
        scoredTo: cur.scored_to,
        scoredAt: now,
        epoch: { number: cur.epoch, firstBlock: cur.first_block, startTs: cur.start_ts },
        since: { epoch: sets[sets.length - 1].epoch, block: sets[sets.length - 1].first_block, ts: sets[sets.length - 1].start_ts },
        windows: { d7, d30 },
        trendEpochs,
        check: check ? JSON.parse(check) : null,
        lastDisagreement: disagreed ? JSON.parse(disagreed) : null,
        validators: [...out.values()],
    };
    turnsCache = { at: Date.now(), body };
    return body;
}

async function turnsOf(addr) {
    const [epochs, days, missed, covered] = await Promise.all([
        pool.query(`SELECT e.epoch::float8 AS epoch, e.turns, e.own, e.missed, e.covered, e.waits, e.blocks,
                s.first_block::float8 AS first_block, s.scored_to::float8 AS last_block, s.start_ts::float8 AS start_ts
            FROM validator_epochs e JOIN validator_epoch_sets s USING (epoch) WHERE e.address = $1 ORDER BY e.epoch DESC LIMIT 48`, [addr]),
        pool.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, turns, own, blocks FROM validator_days WHERE address = $1 ORDER BY day DESC LIMIT 30`, [addr]),
        pool.query(`SELECT number::float8 AS number, ts::float8 AS ts, round, proposer FROM validator_slots
            WHERE leader = $1 AND round <> 0 ORDER BY number DESC LIMIT 20`, [addr]),
        pool.query(`SELECT number::float8 AS number, ts::float8 AS ts, round, leader FROM validator_slots
            WHERE proposer = $1 AND round <> 0 ORDER BY number DESC LIMIT 10`, [addr]),
    ]);
    return { address: addr, epochs: epochs.rows, days: days.rows, missed: missed.rows, covered: covered.rows };
}

// ─── One range of blocks ─────────────────────────────────────────────────────
// Blocks with their transactions, receipts and token transfers. Throws when the node
// did not answer for any part of it; a block the node says it does not have (pruned,
// or block 0) is left out.
async function fetchRange(start, end) {
    const calls = [];
    for (let b = start; b <= end; b++) calls.push(['eth_getBlockByNumber', ['0x' + b.toString(16), true]]);
    const answers = await rpcParallel(calls);
    const failed = answers.filter((b) => b === undefined).length;
    if (failed) throw new Error(`${failed} of ${calls.length} blocks did not load`);
    const blocks = answers.filter(Boolean);
    const txs = blocks.flatMap(extractTxs);
    const receipts = txs.length ? await rpcParallel(txs.map((tx) => ['eth_getTransactionReceipt', [tx.hash]])) : [];
    if (receipts.some((r) => r === undefined)) throw new Error('receipts did not load');
    receipts.forEach((r, i) => { if (r && r.contractAddress) txs[i]._contractAddress = r.contractAddress.toLowerCase(); });
    const logs = await rpc('eth_getLogs', [{ fromBlock: '0x' + start.toString(16), toBlock: '0x' + end.toString(16), topics: [TRANSFER_TOPIC] }]);
    return { blocks, txs, receipts, transfers: extractTokenTransfers(logs) };
}

async function storeRange(client, { blocks, txs, receipts, transfers }) {
    if (blocks.length) await insertBlocksWithClient(client, blocks);
    if (txs.length) await insertTxsWithClient(client, txs);
    if (receipts.some(Boolean)) await updateReceiptsWithClient(client, receipts);
    if (transfers.length) await insertTokenTransfersWithClient(client, transfers);
}

// Blocks missing inside the index (from before fetchRange insisted on complete answers):
// read and stored one by one, when they fit between their neighbours by hash.
async function fillGaps(limit = 1000) {
    if (!await onOurChain()) return 0;
    const gaps = await pool.query(`SELECT number + 1 AS lo, nx - 1 AS hi FROM
        (SELECT number, lead(number) OVER (ORDER BY number) AS nx FROM blocks) b WHERE nx - number > 1 ORDER BY 1`);
    const missing = gaps.rows.flatMap((g) => Array.from({ length: Number(g.hi) - Number(g.lo) + 1 }, (_, i) => Number(g.lo) + i)).slice(0, limit);
    let filled = 0;
    for (const n of missing) {
        const range = await fetchRange(n, n);
        const block = range.blocks[0];
        if (!block || block.parentHash !== await storedHash(n - 1)) continue;
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const cursor = await lockStatsCursor(client);
            await storeRange(client, range);
            if (n <= cursor) {
                await client.query(`INSERT INTO address_stats (addr, tx_count) ${COUNT_SQL}
                    ON CONFLICT (addr) DO UPDATE SET tx_count = address_stats.tx_count + EXCLUDED.tx_count`, [n, n]);
            }
            await client.query('COMMIT');
            noteInserted(range.txs.length, 1, range.transfers.length);
            filled++;
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            throw e;
        } finally {
            client.release();
        }
    }
    if (missing.length) console.log(`[indexer] ${missing.length} blocks were missing inside the index, ${filled} filled`);
    return filled;
}

// ─── Main indexer loop ───────────────────────────────────────────────────────
async function indexChain() {
    if (indexing) return;
    indexing = true;

    try {
        if (!await onOurChain()) { indexing = false; return; }
        const nodeSet = await turnsBefore();
        const latestHex = await rpc('eth_blockNumber');
        const latest = hexToInt(latestHex);
        chainHead = latest;

        const savedBlock = parseInt(await getState('last_indexed_block')) || -1;
        if (indexedBlock < savedBlock) indexedBlock = savedBlock;

        // Before anything else: is what we indexed still the node's chain?
        if (indexedBlock >= 0) {
            const split = await findReorgPoint(indexedBlock);
            if (split && split.deeper !== undefined) {
                depthHalt.halt(`none of the ${MAX_REWIND} indexed blocks below ${split.deeper} agrees with the node, more than a node can roll back: `
                    + 'the node is behind, or serves another history. Nothing deleted; checking again every cycle');
                indexing = false;
                return;
            }
            if (split) {
                // The node behind RPC_URL may have changed since the start of the cycle: its chain
                // is asked again right before anything is deleted.
                if (!await onOurChain() || !await rewindTo(split.fork)) { indexing = false; return; }
            }
            depthHalt.clear('the index agrees with the node again: going on');
        }

        if (latest <= indexedBlock) { await turnsAfter(nodeSet); indexing = false; return; }

        const startBlock = indexedBlock + 1;
        const total = latest - startBlock + 1;
        console.log(`[indexer] Syncing blocks ${startBlock}→${latest} (${total} blocks)`);
        const t0 = Date.now();
        let cycleTxs = 0, cycleTransfers = 0;

        for (let start = startBlock; start <= latest; start += BATCH_SIZE) {
            const end = Math.min(start + BATCH_SIZE - 1, latest);
            const count = end - start + 1;

            // Whatever did not load is asked for again next cycle: storing the rest used
            // to leave holes nobody came back for (44 blocks by Dec 2026, see fillGaps).
            let range;
            try { range = await fetchRange(start, end); } catch (e) {
                console.warn(`[indexer] blocks ${start}-${end} not complete (${e.message}); trying again next cycle`);
                break;
            }
            const { blocks: validBlocks, txs: allTxs, receipts, transfers: tokenTransfers } = range;

            // Skip batch if all block fetches failed
            if (validBlocks.length === 0 && count > 0) {
                console.error(`[indexer] All ${count} block fetches failed for ${start}-${end}, not advancing`);
                break;
            }

            // The batch must continue what is stored (parent hashes link): a
            // branch switch on the node between two requests is caught here and
            // settled by the reorg check of the next cycle.
            let prevHash = start > 0 ? await storedHash(start - 1) : null;
            let prevNum = start - 1;
            let linked = true;
            for (const block of validBlocks) {
                const n = hexToInt(block.number);
                if (prevHash && n === prevNum + 1 && block.parentHash !== prevHash) { linked = false; break; }
                prevHash = block.hash;
                prevNum = n;
            }
            if (!linked) {
                console.warn(`[indexer] blocks ${start}-${end} do not continue the indexed chain (the node switched branch); checking again next cycle`);
                break;
            }

            // Persist to DB in a single transaction
            const client = await pool.connect();
            try {
                await client.query('BEGIN');

                await storeRange(client, range);

                await client.query(
                    `INSERT INTO indexer_state (key, value, updated_at) VALUES ('last_indexed_block', $1, NOW())
                     ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
                    [String(end)]
                );

                await client.query('COMMIT');
            } catch (e) {
                await client.query('ROLLBACK');
                console.error(`[indexer] DB error at block ${start}-${end}:`, e.message);
                break;
            } finally {
                client.release();
            }

            indexedBlock = end;
            cycleTxs += allTxs.length;
            cycleTransfers += tokenTransfers.length;
            noteInserted(allTxs.length, validBlocks.length, tokenTransfers.length);

            if ((end - startBlock) % 2000 < BATCH_SIZE || end === latest) {
                const pct = ((end - startBlock + 1) / total * 100).toFixed(1);
                const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
                const bps = ((end - startBlock + 1) / ((Date.now() - t0) / 1000)).toFixed(0);
                console.log(`  ${pct}% block ${end} | ${allTxs.length} txs, ${tokenTransfers.length} transfers | ${bps} blocks/s (${elapsed}s)`);
            }
        }

        // The cycle's own numbers: counting both tables here scanned 6.7M rows every
        // ~3 s, and that Postgres also serves the trade API.
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`[indexer] Sync done in ${elapsed}s — +${cycleTxs} txs, +${cycleTransfers} transfers (to block ${indexedBlock})`);
        await turnsAfter(nodeSet);

    } catch (e) {
        console.error('[indexer] Error:', e.message);
    }
    indexing = false;
}

// DB helpers using a provided client (for transaction context)
async function insertBlocksWithClient(client, blocks) {
    const CHUNK = 50;
    for (let i = 0; i < blocks.length; i += CHUNK) {
        const chunk = blocks.slice(i, i + CHUNK);
        const values = [];
        const params = [];
        let idx = 1;
        for (const b of chunk) {
            values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
            params.push(
                hexToInt(b.number), b.hash, b.parentHash || '', hexToInt(b.timestamp),
                (b.miner || '').toLowerCase(), hexToInt(b.gasUsed), hexToInt(b.gasLimit),
                Array.isArray(b.transactions) ? b.transactions.length : 0,
                hexToInt(b.size || '0x0'), b.extraData || ''
            );
        }
        await client.query(
            `INSERT INTO blocks (number, hash, parent_hash, timestamp, miner, gas_used, gas_limit, tx_count, size, extra_data)
             VALUES ${values.join(',')} ON CONFLICT (number) DO NOTHING`, params
        );
    }
}

async function insertTxsWithClient(client, txs) {
    const CHUNK = 50;
    for (let i = 0; i < txs.length; i += CHUNK) {
        const chunk = txs.slice(i, i + CHUNK);
        const values = [];
        const params = [];
        let idx = 1;
        for (const tx of chunk) {
            values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
            const methodId = tx.input && tx.input.length >= 10 ? tx.input.slice(0, 10) : null;
            params.push(
                tx.hash, tx._blockNumber, tx._txIndex, tx._timestamp,
                (tx.from || '').toLowerCase(), tx.to ? tx.to.toLowerCase() : null,
                tx.value || '0x0', hexToInt(tx.gas), tx.gasPrice || tx.maxFeePerGas || '0x0',
                tx.input || '0x', hexToInt(tx.nonce || '0x0'), methodId, tx._contractAddress || null
            );
        }
        await client.query(
            `INSERT INTO transactions (hash, block_number, tx_index, timestamp, from_addr, to_addr, value, gas, gas_price, input, nonce, method_id, contract_address)
             VALUES ${values.join(',')} ON CONFLICT (hash) DO NOTHING`, params
        );
    }
}

async function updateReceiptsWithClient(client, receipts) {
    const valid = receipts.filter(r => r && r.transactionHash);
    if (!valid.length) return;
    const CHUNK = 100;
    for (let i = 0; i < valid.length; i += CHUNK) {
        const batch = valid.slice(i, i + CHUNK);
        const hashes = [], gasUsed = [], statuses = [], contracts = [];
        for (const r of batch) {
            hashes.push(r.transactionHash);
            gasUsed.push(hexToInt(r.gasUsed));
            statuses.push(hexToInt(r.status));
            contracts.push(r.contractAddress ? r.contractAddress.toLowerCase() : null);
        }
        await client.query(`
            UPDATE transactions AS t SET
                gas_used = u.gas_used,
                status = u.status,
                contract_address = COALESCE(u.contract_address, t.contract_address)
            FROM (SELECT unnest($1::text[]) AS hash, unnest($2::bigint[]) AS gas_used,
                         unnest($3::bigint[]) AS status, unnest($4::text[]) AS contract_address) AS u
            WHERE t.hash = u.hash
        `, [hashes, gasUsed, statuses, contracts]);
    }
}

async function insertTokenTransfersWithClient(client, transfers) {
    const CHUNK = 100;
    for (let i = 0; i < transfers.length; i += CHUNK) {
        const chunk = transfers.slice(i, i + CHUNK);
        const values = [];
        const params = [];
        let idx = 1;
        for (const t of chunk) {
            values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
            params.push(t.txHash, t.logIndex, t.blockNumber, t.tokenAddress, t.from, t.to, t.amount);
        }
        await client.query(
            `INSERT INTO token_transfers (tx_hash, log_index, block_number, token_address, from_addr, to_addr, amount)
             VALUES ${values.join(',')} ON CONFLICT (tx_hash, log_index) DO NOTHING`, params
        );
    }
}

// ─── HTTP API ────────────────────────────────────────────────────────────────
// Exact totals without a table scan on every refresh: count(*) over transactions reads
// 6.7M rows (distinct addresses, both address columns) on the Postgres the trade API
// also uses. The counts run every 10 minutes; in between the indexer adds what it
// inserts, so the numbers stay exact and keep moving.
const TOTALS_TTL_MS = 10 * 60_000;
const totals = { at: 0, base: null, since: { txs: 0, blocks: 0, transfers: 0 }, inflight: null };
function noteInserted(txs, blocks, transfers) {
    totals.since.txs += txs;
    totals.since.blocks += blocks;
    totals.since.transfers += transfers;
}
async function refreshTotals() {
    const mark = { ...totals.since };
    const [tx, bl, addr, tt] = await Promise.all([
        pool.query('SELECT count(*)::int as c FROM transactions'),
        pool.query('SELECT count(*)::int as c FROM blocks'),
        pool.query('SELECT count(*)::int as c FROM address_stats'),
        pool.query('SELECT count(*)::int as c FROM token_transfers'),
    ]);
    totals.base = { txs: tx.rows[0].c, blocks: bl.rows[0].c, addresses: addr.rows[0].c, transfers: tt.rows[0].c };
    // Rows inserted while the counts ran are not in them: keep those.
    totals.since = { txs: totals.since.txs - mark.txs, blocks: totals.since.blocks - mark.blocks, transfers: totals.since.transfers - mark.transfers };
    totals.at = Date.now();
}
async function currentTotals() {
    if ((!totals.base || Date.now() - totals.at > TOTALS_TTL_MS) && !totals.inflight) {
        totals.inflight = refreshTotals()
            .catch((e) => console.error('[api] totals refresh failed:', e.message))
            .finally(() => { totals.inflight = null; });
    }
    if (!totals.base) await totals.inflight;
    if (!totals.base) return null;
    const b = totals.base, s = totals.since;
    return { txs: b.txs + s.txs, blocks: b.blocks + s.blocks, transfers: b.transfers + s.transfers, addresses: b.addresses };
}

const STATS_TTL_MS = 30_000;
let statsCache = { at: 0, body: null, inflight: null };
async function computeStats() {
    const [t, day] = await Promise.all([
        currentTotals(),
        // Executed vs reverted over the last day. A chain can look busy
        // while nothing works: 20–25 Sep, 91% of all transactions were
        // one bot's reverting orders and every dashboard stayed green.
        pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 1)::int AS ok
                      FROM transactions
                     WHERE "timestamp" >= extract(epoch from now() - interval '24 hours')::bigint`),
    ]);
    if (!t) throw new Error('totals unavailable');
    const d = day.rows[0];
    return {
        totalBlocks: t.blocks,
        totalTransactions: t.txs,
        totalAddresses: t.addresses,
        totalTokenTransfers: t.transfers,
        transactions24h: d.total,
        successRate24h: d.total ? d.ok / d.total : null,
        chainHead,
        lastIndexedBlock: indexedBlock,
    };
}

function sendJSON(res, code, data) {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(data));
}

function parsePagination(url) {
    const page = Math.max(1, parseInt(url.searchParams.get('page')) || 1);
    const limit = Math.min(Math.max(1, parseInt(url.searchParams.get('limit')) || 25), 100);
    const offset = (page - 1) * limit;
    return { page, limit, offset };
}

// Read a JSON POST body with a hard size cap (the verify endpoint accepts source).
function readJsonBody(req, maxBytes = 600 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > maxBytes) { reject(new Error('request body too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
            catch (e) { reject(new Error('invalid JSON body')); }
        });
        req.on('error', reject);
    });
}

function isAddress(s) {
    return typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s.trim());
}

const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
        });
        return res.end();
    }

    const url = new URL(req.url, `http://localhost:${PORT}`);
    const path = url.pathname;
    try {
        // ── Contract source verification (POST) ───────
        if (req.method === 'POST' && path === '/api/verify-contract') {
            let body;
            try { body = await readJsonBody(req); }
            catch (e) { return sendJSON(res, 400, { error: e.message }); }

            const address = (body.address || '').trim().toLowerCase();
            if (!isAddress(address)) return sendJSON(res, 400, { error: 'valid address is required' });

            let code;
            try { code = await rpc('eth_getCode', [address, 'latest']); }
            catch (e) { return sendJSON(res, 502, { error: `could not fetch on-chain code: ${e.message}` }); }
            if (!code || code === '0x') return sendJSON(res, 400, { error: 'address has no deployed bytecode (not a contract)' });

            const result = contractVerify.verify({
                source: body.source,
                contractName: body.contractName,
                settings: {
                    optimizer: body.optimizer,
                    runs: body.runs,
                    viaIR: body.viaIR,
                    evmVersion: body.evmVersion,
                },
            }, code);

            if (!result.ok) {
                return sendJSON(res, 400, { verified: false, error: result.error, details: result.details, triedContracts: result.triedContracts });
            }
            await pool.query(
                `INSERT INTO verified_contracts
                   (address, contract_name, compiler_version, optimizer, runs, evm_version, via_ir, match_type, source, abi, verified_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
                 ON CONFLICT (address) DO UPDATE SET
                   contract_name=EXCLUDED.contract_name, compiler_version=EXCLUDED.compiler_version,
                   optimizer=EXCLUDED.optimizer, runs=EXCLUDED.runs, evm_version=EXCLUDED.evm_version,
                   via_ir=EXCLUDED.via_ir, match_type=EXCLUDED.match_type, source=EXCLUDED.source,
                   abi=EXCLUDED.abi, verified_at=now()`,
                [address, result.contractName, result.compilerVersion,
                 body.optimizer !== false, body.runs || 200, body.evmVersion || 'shanghai', body.viaIR === true,
                 result.matchType, body.source, JSON.stringify(result.abi)]
            );
            return sendJSON(res, 200, { verified: true, matchType: result.matchType, contractName: result.contractName, compilerVersion: result.compilerVersion });
        }

        // ── Verified-contract lookup ──────────────────
        if (path === '/api/contract') {
            const address = (url.searchParams.get('address') || '').trim().toLowerCase();
            if (!isAddress(address)) return sendJSON(res, 400, { error: 'valid address query param is required' });
            const r = await pool.query('SELECT * FROM verified_contracts WHERE address = $1', [address]);
            if (!r.rows.length) return sendJSON(res, 200, { verified: false });
            const row = r.rows[0];
            return sendJSON(res, 200, {
                verified: true,
                address: row.address,
                contractName: row.contract_name,
                compilerVersion: row.compiler_version,
                optimizer: row.optimizer,
                runs: row.runs,
                evmVersion: row.evm_version,
                viaIR: row.via_ir,
                matchType: row.match_type,
                source: row.source,
                abi: row.abi,
                verifiedAt: row.verified_at,
            });
        }

        // ── Status ────────────────────────────────────
        if (path === '/api/status') {
            const t = await currentTotals().catch(() => null);
            return sendJSON(res, 200, {
                ready: indexedBlock >= 0,
                chainHead,
                lastIndexedBlock: indexedBlock,
                blocks: t ? t.blocks : null,
                transactions: t ? t.txs : null,
                tokenTransfers: t ? t.transfers : null,
                uptime: Math.floor((Date.now() - startTime) / 1000),
            });
        }

        // ── Chain stats (for home page) ───────────────
        // The whole-table counts take ~6 s on 5M transactions; the answer is
        // computed at most once per STATS_TTL_MS and shared by every caller
        // (stale copy served while a refresh is in flight).
        if (path === '/api/stats') {
            const fresh = statsCache.body && Date.now() - statsCache.at < STATS_TTL_MS;
            if (!fresh && !statsCache.inflight) {
                statsCache.inflight = computeStats()
                    .then((body) => { statsCache = { at: Date.now(), body, inflight: null }; })
                    .catch((e) => { statsCache.inflight = null; console.error('[api] stats refresh failed:', e.message); });
            }
            if (!statsCache.body) await statsCache.inflight;
            if (!statsCache.body) return sendJSON(res, 503, { error: 'stats unavailable' });
            // Head and indexed height are live; only the heavy counts are cached.
            return sendJSON(res, 200, { ...statsCache.body, chainHead, lastIndexedBlock: indexedBlock });
        }

        // ── Latest blocks ─────────────────────────────
        if (path === '/api/blocks') {
            const { page, limit, offset } = parsePagination(url);
            // The page total comes from the shared totals, not a count(*) per request.
            const [data, t] = await Promise.all([
                pool.query('SELECT * FROM blocks ORDER BY number DESC LIMIT $1 OFFSET $2', [limit, offset]),
                currentTotals(),
            ]);
            return sendJSON(res, 200, { total: t ? t.blocks : null, page, limit, blocks: data.rows });
        }

        // ── Single block ──────────────────────────────
        const blockMatch = path.match(/^\/api\/block\/(\d+)$/);
        if (blockMatch) {
            const num = parseInt(blockMatch[1]);
            const [block, txs] = await Promise.all([
                pool.query('SELECT * FROM blocks WHERE number = $1', [num]),
                pool.query('SELECT * FROM transactions WHERE block_number = $1 ORDER BY tx_index', [num]),
            ]);
            if (!block.rows.length) return sendJSON(res, 404, { error: 'Block not found' });
            return sendJSON(res, 200, { block: block.rows[0], transactions: txs.rows });
        }

        // ── Latest transactions ───────────────────────
        if (path === '/api/txs') {
            const { page, limit, offset } = parsePagination(url);
            const block = url.searchParams.get('block');
            let data, total;
            if (block !== null && block !== undefined && block !== '') {
                const blockNum = parseInt(block, 10);
                if (isNaN(blockNum) || blockNum < 0) { sendJSON(res, 400, { error: 'Invalid block number' }); return; }
                [data, total] = await Promise.all([
                    pool.query('SELECT * FROM transactions WHERE block_number = $1 ORDER BY tx_index LIMIT $2 OFFSET $3', [blockNum, limit, offset]),
                    pool.query('SELECT count(*)::int as c FROM transactions WHERE block_number = $1', [blockNum]),
                ]);
            } else {
                let t;
                [data, t] = await Promise.all([
                    pool.query('SELECT * FROM transactions ORDER BY block_number DESC, tx_index DESC LIMIT $1 OFFSET $2', [limit, offset]),
                    currentTotals(),
                ]);
                total = { rows: [{ c: t ? t.txs : null }] };
            }
            return sendJSON(res, 200, { total: total.rows[0].c, page, limit, transactions: data.rows });
        }

        // ── Single transaction ────────────────────────
        const txMatch = path.match(/^\/api\/tx\/(0x[a-fA-F0-9]{64})$/);
        if (txMatch) {
            const tx = await pool.query('SELECT * FROM transactions WHERE hash = $1', [txMatch[1].toLowerCase()]);
            if (!tx.rows.length) return sendJSON(res, 404, { error: 'Transaction not found' });
            const transfers = await pool.query('SELECT * FROM token_transfers WHERE tx_hash = $1 ORDER BY log_index', [txMatch[1].toLowerCase()]);
            return sendJSON(res, 200, { transaction: tx.rows[0], tokenTransfers: transfers.rows });
        }

        // ── Address transactions ──────────────────────
        const addrTxMatch = path.match(/^\/api\/address\/(0x[a-fA-F0-9]{40})\/txs$/);
        if (addrTxMatch) {
            const addr = addrTxMatch[1].toLowerCase();
            const { page, limit, offset } = parsePagination(url);
            const [data, total] = await Promise.all([
                pool.query(
                    `SELECT * FROM transactions WHERE from_addr = $1 OR to_addr = $1
                     ORDER BY block_number DESC, tx_index DESC LIMIT $2 OFFSET $3`,
                    [addr, limit, offset]
                ),
                addressTxTotal(addr),
            ]);
            return sendJSON(res, 200, { total, page, limit, txs: data.rows });
        }

        // ── Address token transfers ───────────────────
        const addrTokenMatch = path.match(/^\/api\/address\/(0x[a-fA-F0-9]{40})\/token-txs$/);
        if (addrTokenMatch) {
            const addr = addrTokenMatch[1].toLowerCase();
            const { page, limit, offset } = parsePagination(url);
            const token = url.searchParams.get('token');
            let data, total;
            if (token) {
                [data, total] = await Promise.all([
                    pool.query(
                        `SELECT * FROM token_transfers WHERE (from_addr = $1 OR to_addr = $1) AND token_address = $2
                         ORDER BY block_number DESC LIMIT $3 OFFSET $4`,
                        [addr, token.toLowerCase(), limit, offset]
                    ),
                    pool.query(
                        'SELECT count(*)::int as c FROM token_transfers WHERE (from_addr = $1 OR to_addr = $1) AND token_address = $2',
                        [addr, token.toLowerCase()]
                    ),
                ]);
            } else {
                [data, total] = await Promise.all([
                    pool.query(
                        `SELECT * FROM token_transfers WHERE from_addr = $1 OR to_addr = $1
                         ORDER BY block_number DESC LIMIT $2 OFFSET $3`,
                        [addr, limit, offset]
                    ),
                    pool.query(
                        'SELECT count(*)::int as c FROM token_transfers WHERE from_addr = $1 OR to_addr = $1',
                        [addr]
                    ),
                ]);
            }
            return sendJSON(res, 200, { total: total.rows[0].c, page, limit, transfers: data.rows });
        }

        // ── Address token holdings (distinct tokens touched) ──
        // Returns the set of tokens this address has sent/received, with counts and
        // last-seen block. Live balances are resolved client-side via RPC balanceOf.
        const addrTokensMatch = path.match(/^\/api\/address\/(0x[a-fA-F0-9]{40})\/tokens$/);
        if (addrTokensMatch) {
            const addr = addrTokensMatch[1].toLowerCase();
            const data = await pool.query(`
                SELECT token_address,
                       count(*)::int AS transfers,
                       count(*) FILTER (WHERE to_addr = $1)::int AS in_count,
                       count(*) FILTER (WHERE from_addr = $1)::int AS out_count,
                       max(block_number) AS last_block
                FROM token_transfers
                WHERE from_addr = $1 OR to_addr = $1
                GROUP BY token_address
                ORDER BY transfers DESC
                LIMIT 200
            `, [addr]);
            return sendJSON(res, 200, { address: addr, tokens: data.rows });
        }

        // ── Address summary ───────────────────────────
        const addrSummaryMatch = path.match(/^\/api\/address\/(0x[a-fA-F0-9]{40})$/);
        if (addrSummaryMatch) {
            const addr = addrSummaryMatch[1].toLowerCase();
            const [txSummary, tokenCount] = await Promise.all([
                pool.query(`
                    SELECT count(*)::int AS total,
                           count(*) FILTER (WHERE to_addr = $1)::int AS in_count,
                           count(*) FILTER (WHERE from_addr = $1)::int AS out_count,
                           min(block_number) AS first_block,
                           max(block_number) AS last_block
                    FROM transactions WHERE from_addr = $1 OR to_addr = $1
                `, [addr]),
                pool.query('SELECT count(DISTINCT token_address)::int as c FROM token_transfers WHERE from_addr = $1 OR to_addr = $1', [addr]),
            ]);
            const s = txSummary.rows[0];
            return sendJSON(res, 200, {
                address: addr,
                txCount: s.total,
                inTxCount: s.in_count,
                outTxCount: s.out_count,
                firstBlock: s.first_block,
                lastBlock: s.last_block,
                tokenInteractions: tokenCount.rows[0].c,
            });
        }

        // ── Token holders / transfers ─────────────────
        const tokenInfoMatch = path.match(/^\/api\/token\/(0x[a-fA-F0-9]{40})\/transfers$/);
        if (tokenInfoMatch) {
            const token = tokenInfoMatch[1].toLowerCase();
            const { page, limit, offset } = parsePagination(url);
            const [data, total] = await Promise.all([
                pool.query(
                    'SELECT * FROM token_transfers WHERE token_address = $1 ORDER BY block_number DESC LIMIT $2 OFFSET $3',
                    [token, limit, offset]
                ),
                pool.query('SELECT count(*)::int as c FROM token_transfers WHERE token_address = $1', [token]),
            ]);
            return sendJSON(res, 200, { total: total.rows[0].c, page, limit, transfers: data.rows });
        }

        // ── Search ────────────────────────────────────
        if (path === '/api/search') {
            const q = (url.searchParams.get('q') || '').trim().toLowerCase();
            if (!q) return sendJSON(res, 400, { error: 'Missing query' });

            if (/^0x[a-f0-9]{64}$/.test(q)) {
                const tx = await pool.query('SELECT hash FROM transactions WHERE hash = $1', [q]);
                if (tx.rows.length) return sendJSON(res, 200, { type: 'tx', hash: tx.rows[0].hash });
                const block = await pool.query('SELECT number FROM blocks WHERE hash = $1', [q]);
                if (block.rows.length) return sendJSON(res, 200, { type: 'block', number: block.rows[0].number });
            }
            if (/^0x[a-f0-9]{40}$/.test(q)) {
                return sendJSON(res, 200, { type: 'address', address: q });
            }
            if (/^\d+$/.test(q)) {
                const block = await pool.query('SELECT number FROM blocks WHERE number = $1', [parseInt(q)]);
                if (block.rows.length) return sendJSON(res, 200, { type: 'block', number: block.rows[0].number });
            }
            return sendJSON(res, 200, { type: 'none' });
        }

        // ── Top accounts by tx count ──────────────────
        if (path === '/api/top-accounts') {
            const { page, limit, offset } = parsePagination(url);
            const sort = url.searchParams.get('sort') === 'balance' ? 'balance' : 'activity';
            const at = await getState('address_balances_at');
            if (!at) return sendJSON(res, 503, { error: 'the address ranking is being prepared' });
            const [accounts, count] = await Promise.all([
                topAddresses(sort, limit, offset),
                pool.query('SELECT count(*)::int AS n FROM address_stats'),
            ]);
            return sendJSON(res, 200, { accounts, total: count.rows[0].n, page, limit, sort, balancesAt: Number(at) });
        }

        // ── Daily stats for charts ────────────────────
        if (path === '/api/daily-stats') {
            const days = Math.max(1, Math.min(parseInt(url.searchParams.get('days')) || 30, 365));
            const data = await pool.query(`
                SELECT
                    date_trunc('day', to_timestamp(timestamp))::date as day,
                    count(*)::int as tx_count,
                    count(DISTINCT from_addr)::int as unique_senders
                FROM transactions
                WHERE timestamp >= extract(epoch from now() - make_interval(days => $1))::bigint
                GROUP BY day ORDER BY day
            `, [days]);
            return sendJSON(res, 200, { stats: data.rows });
        }

        // ── Validators: leader turns (uptime) ─────────
        if (path === '/api/validators/turns') {
            return sendJSON(res, 200, await turnsSummary());
        }
        const turnsMatch = path.match(/^\/api\/validators\/(0x[a-fA-F0-9]{40})\/turns$/);
        if (turnsMatch) {
            return sendJSON(res, 200, await turnsOf(turnsMatch[1].toLowerCase()));
        }

        // ── Miner / Validator stats ───────────────────
        if (path === '/api/miner-stats') {
            const data = await pool.query(`
                SELECT miner, count(*)::int as blocks_mined,
                       sum(gas_used)::bigint as total_gas_used
                FROM blocks GROUP BY miner ORDER BY blocks_mined DESC LIMIT 50
            `);
            return sendJSON(res, 200, { miners: data.rows });
        }

        sendJSON(res, 404, { error: 'Not found' });

    } catch (e) {
        console.error('[api] Error:', e.message);
        sendJSON(res, 500, { error: 'Internal server error' });
    }
});

// ─── Schema bootstrap ────────────────────────────────────────────────────────
// Idempotent: safe to run on every start. Makes a fresh deploy turnkey — no
// separate migration step. CREATE ... IF NOT EXISTS never touches existing data.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS indexer_state (
    key         text PRIMARY KEY,
    value       text,
    updated_at  timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS blocks (
    number      bigint PRIMARY KEY,
    hash        text,
    parent_hash text,
    timestamp   bigint,
    miner       text,
    gas_used    bigint,
    gas_limit   bigint,
    tx_count    int,
    size        bigint,
    extra_data  text
);
CREATE TABLE IF NOT EXISTS transactions (
    hash             text PRIMARY KEY,
    block_number     bigint,
    tx_index         int,
    timestamp        bigint,
    from_addr        text,
    to_addr          text,
    value            text,
    gas              bigint,
    gas_used         bigint,
    gas_price        text,
    input            text,
    nonce            bigint,
    method_id        text,
    status           int,
    contract_address text
);
CREATE TABLE IF NOT EXISTS token_transfers (
    tx_hash       text,
    log_index     int,
    block_number  bigint,
    token_address text,
    from_addr     text,
    to_addr       text,
    amount        text,
    PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_blocks_miner       ON blocks (miner);
CREATE INDEX IF NOT EXISTS idx_blocks_timestamp   ON blocks (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_tx_block           ON transactions (block_number DESC, tx_index DESC);
CREATE INDEX IF NOT EXISTS idx_tx_from            ON transactions (from_addr);
CREATE INDEX IF NOT EXISTS idx_tx_to              ON transactions (to_addr);
CREATE INDEX IF NOT EXISTS idx_tx_timestamp       ON transactions (timestamp);
CREATE INDEX IF NOT EXISTS idx_tx_method          ON transactions (method_id);
-- Collateral deposits/withdrawals and reward claims of one wallet (the trade terminal's account
-- summary): 13 s for a wallet with 1.5M transactions without it, 0.1 s with it (10 Dec 2026).
CREATE INDEX IF NOT EXISTS idx_tx_flows           ON transactions (from_addr, method_id) WHERE method_id IN ('0xbad4a01f','0x6112fe2e','0xef5cfb8c');
CREATE TABLE IF NOT EXISTS address_stats (
    addr      text PRIMARY KEY,
    tx_count  bigint NOT NULL DEFAULT 0,
    balance   numeric NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_as_activity        ON address_stats (tx_count DESC);
CREATE INDEX IF NOT EXISTS idx_as_balance         ON address_stats (balance DESC);
CREATE TABLE IF NOT EXISTS verified_contracts (
    address          text PRIMARY KEY,
    contract_name    text NOT NULL,
    compiler_version text,
    optimizer        boolean,
    runs             int,
    evm_version      text,
    via_ir           boolean,
    match_type       text,
    source           text NOT NULL,
    abi              jsonb,
    verified_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tt_token           ON token_transfers (token_address);
CREATE INDEX IF NOT EXISTS idx_tt_from            ON token_transfers (from_addr);
CREATE INDEX IF NOT EXISTS idx_tt_to              ON token_transfers (to_addr);
CREATE INDEX IF NOT EXISTS idx_tt_block           ON token_transfers (block_number DESC);
-- Validators' leader turns (see "Validators: leader turns"): the consensus set of each epoch
-- seen live, the turn of each block, and sums per epoch and per UTC day.
CREATE TABLE IF NOT EXISTS validator_epoch_sets (
    epoch          bigint PRIMARY KEY,
    first_block    bigint NOT NULL,
    epoch_blocks   int    NOT NULL,
    validators     text[] NOT NULL,
    bench_height   bigint NOT NULL DEFAULT 0,
    primary_height bigint NOT NULL DEFAULT 0,
    seen_height    bigint NOT NULL,
    seen_at        timestamptz DEFAULT now(),
    scored_to      bigint,
    start_ts       bigint,
    end_ts         bigint
);
CREATE TABLE IF NOT EXISTS validator_slots (
    number    bigint PRIMARY KEY,
    epoch     bigint NOT NULL,
    ts        bigint NOT NULL,
    leader    text   NOT NULL,
    proposer  text   NOT NULL,
    round     int    NOT NULL,
    waited    text[] NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_vslots_epoch       ON validator_slots (epoch);
CREATE INDEX IF NOT EXISTS idx_vslots_ts          ON validator_slots (ts);
CREATE INDEX IF NOT EXISTS idx_vslots_missed      ON validator_slots (leader, number DESC) WHERE round <> 0;
CREATE INDEX IF NOT EXISTS idx_vslots_covered     ON validator_slots (proposer, number DESC) WHERE round <> 0;
CREATE TABLE IF NOT EXISTS validator_epochs (
    epoch    bigint NOT NULL,
    address  text   NOT NULL,
    turns    int    NOT NULL DEFAULT 0,
    own      int    NOT NULL DEFAULT 0,
    missed   int    NOT NULL DEFAULT 0,
    covered  int    NOT NULL DEFAULT 0,
    waits    int    NOT NULL DEFAULT 0,
    blocks   int    NOT NULL DEFAULT 0,
    PRIMARY KEY (epoch, address)
);
CREATE TABLE IF NOT EXISTS validator_days (
    day      date   NOT NULL,
    address  text   NOT NULL,
    turns    int    NOT NULL DEFAULT 0,
    own      int    NOT NULL DEFAULT 0,
    blocks   int    NOT NULL DEFAULT 0,
    PRIMARY KEY (day, address)
);
`;

async function initSchema() {
    await pool.query(SCHEMA);
    console.log('[db] Schema ready (tables + indexes verified)');
}

// ─── Startup ─────────────────────────────────────────────────────────────────
async function start() {
    try {
        await pool.query('SELECT 1');
        console.log('[db] PostgreSQL connected');
    } catch (e) {
        console.error('[db] Failed to connect:', e.message);
        process.exit(1);
    }

    try {
        await initSchema();
    } catch (e) {
        console.error('[db] Schema bootstrap failed:', e.message);
        process.exit(1);
    }

    const saved = await getState('last_indexed_block');
    indexedBlock = parseInt(saved) || -1;
    console.log(`[indexer] Resuming from block ${indexedBlock}`);

    server.listen(PORT, '127.0.0.1', () => {
        console.log(`[api] Listening on 127.0.0.1:${PORT}`);
        indexChain();
        setInterval(indexChain, POLL_INTERVAL);
        setTimeout(() => fillGaps().catch((e) => console.error('[indexer] filling gaps:', e.message)), 30000);
        setTimeout(refreshAddressStats, 10000);
        setInterval(refreshAddressStats, STATS_INTERVAL);
    });
}

async function shutdown(signal) {
    console.log(`[indexer] ${signal} received, shutting down...`);
    server.close();
    try { await pool.end(); } catch (e) { console.error('[indexer] Pool close error:', e.message); }
    process.exit(0);
}
if (require.main === module) {
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    start();
} else {
    // Tests (test/reorg.test.js) drive one indexing cycle at a time.
    module.exports = { initSchema, indexChain, refreshAddressStats, topAddresses, fillGaps, pool, getState, leaderTurn, newTurnState, countStoredTurns, turnsSummary, turnsOf };
}
