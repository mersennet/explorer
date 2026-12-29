// Reorg safety of the indexer: a node that switches branch (after a network
// split heals, the losing side rolls back its unfinalized blocks) must leave
// no block, transaction or transfer of the abandoned branch in the index.
//
// Needs a scratch Postgres: deploy/test-reorg.sh starts one in Docker and runs the tests
// (`node --test test/*.test.js`). Never point it at a real database (it drops tables).
const test = require('node:test');
const assert = require('node:assert');
const { fakeNode, h } = require('./fake-node');

const node = fakeNode();
const build = node.build;

test('a branch switch on the node is undone in the index', async (t) => {
    process.env.RPC_URL = await node.listen();
    t.after(() => node.close()); // first: a failed require must not leave it open
    process.env.BATCH_SIZE = '8';
    process.env.STATS_CHUNK = '7';
    const ix = require('../indexer');
    t.after(() => ix.pool.end());
    await ix.pool.query('DROP TABLE IF EXISTS indexer_state, blocks, transactions, token_transfers, verified_contracts, address_stats, validator_epoch_sets, validator_slots, validator_epochs, validator_days');
    await ix.initSchema();
    const q = async (sql, p) => (await ix.pool.query(sql, p)).rows;

    // Branch A: blocks 0-30, one transaction each.
    build(0, 30, 'A', (n) => [h(`tx A ${n}`)]);
    await ix.indexChain();
    assert.strictEqual(await ix.getState('last_indexed_block'), '30');
    assert.deepStrictEqual([await ix.getState('chain_id'), await ix.getState('chain_block1')], ['131071', node.chain[1].hash], 'an empty index takes the chain that answers');
    assert.strictEqual((await q('SELECT count(*)::int AS c FROM transactions'))[0].c, 31);

    // Addresses: counts follow the index, across a branch switch too.
    const stats = async () => Object.fromEntries((await q('SELECT addr, tx_count::int AS n, balance::text AS b FROM address_stats')).map((r) => [r.addr.slice(2, 4), [r.n, r.b]]));
    await ix.refreshAddressStats();
    assert.deepStrictEqual(await stats(), { 22: [31, '5000000000000000000'], 33: [31, '1000000000000000000000000'], 11: [0, '1000000000000000000000000'] });

    // Ranked as numbers (as text "5..." would come before "1...").
    assert.deepStrictEqual((await ix.topAddresses('balance', 3)).map((r) => r.addr.slice(2, 4)), ['33', '11', '22']);
    assert.strictEqual((await ix.topAddresses('activity', 1))[0].addr.slice(2, 4), '33');

    // The node follows branch B from block 21 (longer, to 35). Block 27 of B
    // re-includes the transaction of A's block 25 (resubmitted from the mempool).
    build(21, 35, 'B', (n) => (n === 27 ? [h('tx A 25'), h(`tx B ${n}`)] : [h(`tx B ${n}`)]));
    await ix.indexChain();
    assert.strictEqual(await ix.getState('last_indexed_block'), '35');
    const blocks = await q('SELECT number::int AS n, hash FROM blocks ORDER BY number');
    assert.strictEqual(blocks.length, 36);
    for (const b of blocks) assert.strictEqual(b.hash, node.chain[b.n].hash, `block ${b.n}`);
    const aLeft = await q("SELECT hash FROM transactions WHERE block_number >= 21 AND hash = ANY($1)",
        [[...Array(10).keys()].map((i) => h(`tx A ${21 + i}`))]);
    assert.deepStrictEqual(aLeft.map((r) => r.hash), [h('tx A 25')], 'only the re-included A transaction');
    const moved = await q('SELECT block_number::int AS n FROM transactions WHERE hash = $1', [h('tx A 25')]);
    assert.deepStrictEqual(moved, [{ n: 27 }]);
    assert.strictEqual((await q('SELECT count(*)::int AS c FROM transactions'))[0].c, 21 + 15 + 1);

    assert.strictEqual((await stats())[22][0], 21, 'the abandoned blocks are off the counts');
    await ix.refreshAddressStats();
    await ix.refreshAddressStats();
    assert.strictEqual((await stats())[22][0], 37);

    // A shorter switch, deeper than one batch, while nothing new arrives.
    build(5, 35, 'C', (n) => [h(`tx C ${n}`)]);
    await ix.indexChain();
    const top = await q('SELECT number::int AS n, hash FROM blocks ORDER BY number DESC LIMIT 1');
    assert.deepStrictEqual(top, [{ n: 35, hash: node.chain[35].hash }]);
    assert.strictEqual((await q("SELECT count(*)::int AS c FROM transactions WHERE hash LIKE '0x%' AND block_number >= 5"))[0].c, 31);

    await ix.refreshAddressStats();
    assert.deepStrictEqual([(await stats())[22][0], (await stats())[33][0]], [36, 36]);

    // No switch: nothing removed, nothing re-indexed.
    const before = (await q('SELECT count(*)::int AS c FROM blocks'))[0].c;
    await ix.indexChain();
    assert.strictEqual((await q('SELECT count(*)::int AS c FROM blocks'))[0].c, before);

    // A block, a receipt or the logs that do not load: nothing of the batch is stored, and
    // the next cycle reads it whole.
    const tip = async () => Number(await ix.getState('last_indexed_block'));
    build(36, 40, 'C', (n) => [h(`tx C ${n}`)]);
    for (const what of [{ method: 'eth_getBlockByNumber', block: 38 }, { method: 'eth_getTransactionReceipt' }, { method: 'eth_getLogs' }]) {
        node.refuse = what;
        await ix.indexChain();
        assert.strictEqual(await tip(), 35, what.method);
    }
    node.refuse = null;
    await ix.indexChain();
    assert.strictEqual(await tip(), 40);
    assert.strictEqual((await q('SELECT count(*)::int AS c FROM transactions WHERE block_number > 35 AND status = 1'))[0].c, 5);

    // Holes from before: filled from the node, and counted once.
    await ix.refreshAddressStats();
    const counted = (await stats())[22][0];
    await q('DELETE FROM transactions WHERE block_number IN (10, 11, 20)');
    await q('DELETE FROM blocks WHERE number IN (10, 11, 20)');
    await q("UPDATE address_stats SET tx_count = tx_count - 3 WHERE tx_count > 0");
    assert.strictEqual(await ix.fillGaps(), 3);
    assert.strictEqual(await ix.fillGaps(), 0);
    await ix.refreshAddressStats();
    assert.strictEqual((await stats())[22][0], counted);
    assert.strictEqual((await q('SELECT count(*)::int AS c FROM blocks'))[0].c, 41);

    // The node starts to serve another chain: a young one, then one that is longer. The index
    // stays as it is (blocks, balances, cursor), and goes on when the first chain answers again.
    const everything = async () => JSON.stringify([await q('SELECT * FROM blocks ORDER BY number'), await q('SELECT * FROM address_stats ORDER BY addr'), await tip()]);
    const kept = await everything();
    const first = node.chain.slice();
    node.chainId = 31337;
    for (const top of [3, 60]) {
        node.chain = [];
        build(0, top, 'other chain', (n) => [h(`tx other ${n}`)]);
        await ix.indexChain();
        await ix.indexChain();
        await ix.refreshAddressStats();
        assert.strictEqual(await ix.fillGaps(), 0);
        assert.strictEqual(await everything(), kept, `other chain at ${top}`);
    }
    node.chain = first;
    node.chainId = 131071;
    build(41, 43, 'C', (n) => [h(`tx C ${n}`)]);
    await ix.indexChain();
    assert.strictEqual(await tip(), 43);
});
