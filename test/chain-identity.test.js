// One database, one chain: the index is tied to its chain by the chain id and the hash
// of block 1, takes a chain only when it is empty, and never takes down more blocks than
// a node can roll back (256).
//
// Needs a scratch Postgres: deploy/test-reorg.sh starts one in Docker and runs the tests
// (`node --test test/*.test.js`). Never point it at a real database (it drops tables).
const test = require('node:test');
const assert = require('node:assert');
const { fakeNode } = require('./fake-node');

const node = fakeNode();
node.hidden.add(0); // as our nodes: no block 0

test('the index stays with its chain', async (t) => {
    process.env.RPC_URL = await node.listen();
    t.after(() => node.close()); // first: a failed require must not leave it open
    process.env.BATCH_SIZE = '50';
    process.env.STATS_CHUNK = '1000';
    const ix = require('../indexer');
    t.after(() => ix.pool.end());
    await ix.pool.query('DROP TABLE IF EXISTS indexer_state, blocks, transactions, token_transfers, verified_contracts, address_stats, validator_epoch_sets, validator_slots, validator_epochs, validator_days');
    await ix.initSchema();
    const q = async (sql, p) => (await ix.pool.query(sql, p)).rows;
    const tip = async () => Number(await ix.getState('last_indexed_block'));
    const state = async (key) => ix.getState(key);
    // Everything the indexer writes, but the time of the last balance read.
    const everything = async () => JSON.stringify([
        await q('SELECT number, hash FROM blocks ORDER BY number'),
        await q('SELECT hash, block_number FROM transactions ORDER BY hash'),
        await q('SELECT * FROM address_stats ORDER BY addr'),
        await q("SELECT key, value FROM indexer_state WHERE key <> 'address_balances_at' ORDER BY key"),
    ]);
    const cycles = async () => {
        for (let i = 0; i < 2; i++) {
            await ix.indexChain();
            await ix.refreshAddressStats();
            await ix.fillGaps();
        }
    };
    // Counting what is already indexed is not a change (a halt of the chain stops it too).
    const unchanged = async (what) => {
        await ix.refreshAddressStats();
        const kept = await everything();
        await cycles();
        assert.strictEqual(await everything(), kept, what);
    };

    // An empty database takes the chain that answers: its id and its block 1.
    node.build(0, 40, 'A');
    await ix.indexChain();
    await ix.refreshAddressStats();
    assert.strictEqual(await tip(), 40);
    assert.strictEqual(await state('chain_id'), '131071');
    assert.strictEqual(await state('chain_block1'), node.chain[1].hash);

    // A database that holds blocks but names no chain halts until a person records the chain.
    await q("DELETE FROM indexer_state WHERE key IN ('chain_id', 'chain_block1')");
    node.build(41, 45, 'A');
    await unchanged('blocks but no chain');
    assert.strictEqual(await state('chain_id'), null);
    await q("INSERT INTO indexer_state (key, value) VALUES ('chain_id', '131071')");
    await ix.indexChain();
    assert.strictEqual(await tip(), 45);
    assert.strictEqual(await state('chain_block1'), node.chain[1].hash, "block 1 from the index's own");

    // The same chain id with another history (a chain started again from block 0, another
    // network that used the id): young, shorter, longer. Nothing read, nothing deleted.
    const ours = node.chain.slice();
    for (const top of [0, 20, 60]) {
        node.chain = [];
        node.build(0, top, `restart ${top}`);
        await unchanged(`another history at ${top}`);
    }
    // A node that does not serve block 1 cannot show it holds this chain.
    node.chain = ours;
    node.hidden.add(1);
    await unchanged('block 1 not served');
    node.hidden.delete(1);

    // An index from before block 1 was recorded, without block 1 itself: the node's block 1 is
    // taken once the node holds the lowest block stored, and only then.
    await q("DELETE FROM indexer_state WHERE key = 'chain_block1'");
    await q('DELETE FROM transactions WHERE block_number = 1');
    await q('DELETE FROM blocks WHERE number = 1');
    node.chain = [];
    node.build(0, 60, 'restart again');
    await unchanged('another history, no block 1 recorded');
    assert.strictEqual(await state('chain_block1'), null);
    node.chain = ours;
    node.build(46, 50, 'A');
    await ix.indexChain();
    assert.strictEqual(await state('chain_block1'), node.chain[1].hash);
    assert.strictEqual(await tip(), 50);

    // The chain is asked again right before a branch switch deletes anything: here the node
    // turns to another chain between the first question and the deletion.
    node.build(48, 53, 'B');
    let asked = 0;
    node.onCall = (method) => { if (method === 'eth_chainId' && ++asked === 2) node.chainId = 31337; };
    const beforeSwitch = await everything();
    await ix.indexChain();
    assert.strictEqual(asked, 2, 'asked twice in the cycle');
    assert.strictEqual(await everything(), beforeSwitch, 'nothing deleted on the other chain');
    node.onCall = null;
    node.chainId = 131071;
    await ix.indexChain();
    assert.strictEqual(await tip(), 53);
    assert.strictEqual((await q('SELECT hash FROM blocks WHERE number = 48'))[0].hash, node.chain[48].hash, 'branch B followed');

    // Never more than 256 blocks taken down: a switch 257 blocks deep halts, 256 deep is followed.
    node.build(54, 320, 'B');
    await ix.indexChain();
    assert.strictEqual(await tip(), 320);
    const longB = node.chain.slice();
    node.build(320 - 256, 330, 'C'); // blocks 64-320 differ: 257 of them
    await unchanged('a switch 257 blocks deep');
    assert.strictEqual(await tip(), 320);
    node.chain = longB.slice();
    node.build(320 - 255, 330, 'D'); // blocks 65-320 differ: 256 of them
    await ix.indexChain();
    assert.strictEqual(await tip(), 330);
    assert.strictEqual((await q('SELECT hash FROM blocks WHERE number = 65'))[0].hash, node.chain[65].hash, 'branch D followed');
    assert.strictEqual((await q('SELECT hash FROM blocks WHERE number = 64'))[0].hash, longB[64].hash, 'block 64 kept');

    // A node far behind the index (restored from an old snapshot) is waited for, not followed down.
    const full = node.chain.slice();
    node.chain = full.slice(0, 51);
    await unchanged('a node 280 blocks behind');
    node.chain = full;
    node.build(331, 335, 'D');
    await ix.indexChain();
    assert.strictEqual(await tip(), 335);
    assert.strictEqual((await q('SELECT count(*)::int AS c FROM blocks'))[0].c, 334, 'blocks 2-335 (block 1 was taken out above), none lost');
});
