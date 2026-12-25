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
// The index belongs to the chain it was started on. When the node behind RPC_URL
// serves another chain (a wrong address, a test node), its blocks would read
// as a branch switch and the index would be taken down piece by piece, so nothing
// is read or written until the right chain answers again.
let otherChain = null; // the last chain refused, to log a change once
async function onOurChain() {
    const chain = hexToInt(await rpc('eth_chainId'));
    if (!chain) throw new Error('the node did not name its chain');
    let ours = await getState('chain_id');
    if (!ours) { await setState('chain_id', chain); ours = String(chain); }
    if (String(chain) === ours) {
        if (otherChain) { console.warn(`[indexer] the node serves chain ${ours} again: going on`); otherChain = null; }
        return true;
    }
    if (otherChain !== chain) console.error(`[indexer] HALT: the node serves chain ${chain}, this index is chain ${ours}: nothing read, nothing deleted`);
    otherChain = chain;
    return false;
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
// and transfers, and indexing resumes where the branches part.
const REORG_SEARCH_DEPTH = parseInt(process.env.REORG_SEARCH_DEPTH) || 1024;

async function storedHash(n) {
    const r = await pool.query('SELECT hash FROM blocks WHERE number = $1', [n]);
    return r.rows[0] ? r.rows[0].hash : null;
}

// The lowest indexed height the node no longer holds, or null when the index
// still matches the node (or the node cannot be asked right now).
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
    const floor = Math.max(0, topNum - REORG_SEARCH_DEPTH);
    let fork = topNum;
    for (let n = topNum - 1; n >= floor; n--) {
        const mine = await storedHash(n);
        if (!mine) continue; // a gap in the index: look further down
        const b = await rpc('eth_getBlockByNumber', ['0x' + n.toString(16), false]);
        if (b && b.hash === mine) return fork;
        fork = n;
    }
    // Deeper than we look: rewind that far; the next cycle checks again below.
    return fork;
}

async function rewindTo(fork) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await uncountAddresses(client, fork);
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
        const latestHex = await rpc('eth_blockNumber');
        const latest = hexToInt(latestHex);
        chainHead = latest;

        const savedBlock = parseInt(await getState('last_indexed_block')) || -1;
        if (indexedBlock < savedBlock) indexedBlock = savedBlock;

        // Before anything else: is what we indexed still the node's chain?
        if (indexedBlock >= 0) {
            const fork = await findReorgPoint(indexedBlock);
            if (fork !== null) await rewindTo(fork);
        }

        if (latest <= indexedBlock) { indexing = false; return; }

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
    module.exports = { initSchema, indexChain, refreshAddressStats, topAddresses, fillGaps, pool, getState };
}
