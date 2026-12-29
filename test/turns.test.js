// Validators' leader turns: the round-0 leader of each block worked out as the node does
// (rotation over the epoch's set in address order, benching, which leaders are charged), the
// sums per epoch and day, the check against the node's own counters, and a branch switch.
//
// Needs a scratch Postgres: deploy/test-reorg.sh starts one in Docker and runs the tests
// (`node --test test/*.test.js`). Never point it at a real database (it drops tables).
const test = require('node:test');
const assert = require('node:assert');
const { fakeNode } = require('./fake-node');

const A = '0x' + 'aa'.repeat(20), B = '0x' + 'bb'.repeat(20), C = '0x' + 'cc'.repeat(20), D = '0x' + 'dd'.repeat(20);
const SET = [A, B, C, D];
const node = fakeNode();
node.hidden.add(0); // as our nodes: no block 0

process.env.BATCH_SIZE = '8';
process.env.TURNS_CHECK_MS = '1'; // the check (and so the set) on every cycle
let ix;
const lib = () => ix || (ix = require('../indexer'));
// The node first: the indexer reads RPC_URL when it is loaded.
test.before(async () => { process.env.RPC_URL = await node.listen(); });
test.after(async () => { node.close(); if (ix) await ix.pool.end(); });

test('rounds and charges follow the node: every earlier leader charged, or only the round-0 leader from a height', () => {
    const { leaderTurn, newTurnState } = lib();
    const st = newTurnState();
    const prm = { benchHeight: 0, ownOnlyFrom: 10 };
    const leaders = (h) => [0, 1, 2, 3].map((r) => SET[(h + r) % 4]);
    for (const h of [5, 12]) assert.deepStrictEqual(leaderTurn(SET, st, h, leaders(h)[0], prm), { leader: leaders(h)[0], round: 0, waited: [] });
    assert.strictEqual(st.missed.size, 0, 'round 0: nobody charged');
    // Block 9, before that height: the round-2 leader proposed, rounds 0 and 1 are charged.
    assert.deepStrictEqual(leaderTurn(SET, st, 9, leaders(9)[2], prm), { leader: leaders(9)[0], round: 2, waited: [leaders(9)[1]] });
    assert.deepStrictEqual([st.missed.get(leaders(9)[0]), st.missed.get(leaders(9)[1])], [1, 1]);
    // Block 10, from that height: only the round-0 leader; the round-1 leader waited (not charged).
    const before = new Map(st.missed);
    const t10 = leaderTurn(SET, st, 10, leaders(10)[2], prm);
    assert.deepStrictEqual(t10, { leader: leaders(10)[0], round: 2, waited: [leaders(10)[1]] });
    const charged = SET.filter((a) => (st.missed.get(a) || 0) > (before.get(a) || 0));
    assert.deepStrictEqual(charged, [leaders(10)[0]]);
    // Block 11, round 3: still one charge, two waits.
    assert.deepStrictEqual(leaderTurn(SET, st, 11, leaders(11)[3], prm).waited, [leaders(11)[1], leaders(11)[2]]);
    assert.strictEqual(st.proposed.get(leaders(10)[2]) >= 1, true);
});

test('a validator that misses three turns leaves the rotation for the rest of the epoch', () => {
    const { leaderTurn, newTurnState } = lib();
    const st = newTurnState();
    const prm = { benchHeight: 1, ownOnlyFrom: 1 };
    const out = [];
    for (let h = 20; h < 40; h++) {
        // D never proposes: the next leader in the rotation does.
        const rot = SET.filter((a) => !((st.missed.get(a) || 0) >= 3 && (st.missed.get(a) || 0) * 10 >= (st.proposed.get(a) || 0)));
        let p = rot[h % rot.length];
        if (p === D) p = rot[(h + 1) % rot.length];
        out.push([h, leaderTurn(SET, st, h, p, prm)]);
    }
    const dTurns = out.filter(([, t]) => t.leader === D).map(([h]) => h);
    assert.deepStrictEqual(dTurns, [23, 27, 31], 'benched after its third miss');
    assert.strictEqual(st.missed.get(D), 3);
    // From block 32 the rotation is A, B, C.
    assert.deepStrictEqual(out.filter(([h]) => h >= 32).map(([h, t]) => t.leader), [32, 33, 34, 35, 36, 37, 38, 39].map((h) => [A, B, C][h % 3]));
    assert.ok(out.every(([, t]) => t.round === 0 || t.leader === D));
});

test('turns are stored, summed, checked against the node and follow a branch switch', async () => {
    const ix = lib();
    await ix.pool.query('DROP TABLE IF EXISTS indexer_state, blocks, transactions, token_transfers, verified_contracts, address_stats, validator_epoch_sets, validator_slots, validator_epochs, validator_days');
    await ix.initSchema();
    const q = async (sql, p) => (await ix.pool.query(sql, p)).rows;

    // Epochs of 10 blocks, open set and benching from block 1; every leader before the proposer is charged.
    let counters = {}; // what the node reports for the epoch it is in
    node.validatorSet = () => {
        const height = node.chain.length - 1;
        return {
            active: true, height, epoch: Math.floor(height / 10),
            params: { activationHeight: 1, epochBlocks: 10, benchHeight: 1 },
            activeSet: SET, consensusValidators: [D, C, B, A], // any order: the rotation sorts
            validators: SET.map((a) => ({ identity: a, proposedSlots: (counters[a] || [0, 0])[0], missedSlots: (counters[a] || [0, 0])[1] })),
        };
    };
    // Branch A: D never proposes; the round-1 leader (A) takes its heights, except block 7,
    // where A waits too and the round-2 leader (B) proposes.
    node.minerOf = (n, branch) => {
        const l = SET[n % 4];
        return branch === 'A' && l === D ? (n === 7 ? B : A) : l;
    };
    node.build(0, 9, 'A', () => []);
    counters = { [A]: [3, 1], [B]: [4, 0], [C]: [2, 0], [D]: [0, 2] }; // A charged for block 7 too
    await ix.indexChain();
    const sums = async (epoch) => Object.fromEntries((await q('SELECT address, turns, own, missed, covered, waits, blocks FROM validator_epochs WHERE epoch = $1', [epoch]))
        .map((r) => [r.address.slice(2, 4), [r.turns, r.own, r.missed, r.covered, r.waits, r.blocks]]));
    assert.deepStrictEqual(await sums(0), { aa: [2, 2, 0, 1, 1, 3], bb: [3, 3, 0, 1, 0, 4], cc: [2, 2, 0, 0, 0, 2], dd: [2, 0, 2, 0, 0, 0] });
    const missedOfD = await q('SELECT number::int AS n, round, proposer, waited FROM validator_slots WHERE leader = $1 AND round <> 0 ORDER BY number', [D]);
    assert.deepStrictEqual(missedOfD, [{ n: 3, round: 1, proposer: A, waited: [] }, { n: 7, round: 2, proposer: B, waited: [A] }]);
    let check = JSON.parse(await ix.getState('turns_check'));
    assert.deepStrictEqual([check.height, check.agree, check.differ], [9, true, []], 'the node counts the same');
    const days = await q('SELECT address, turns, own, blocks FROM validator_days ORDER BY address');
    assert.deepStrictEqual(days.map((r) => [r.address.slice(2, 4), r.turns, r.own, r.blocks]), [['aa', 2, 2, 3], ['bb', 3, 3, 4], ['cc', 2, 2, 2], ['dd', 2, 0, 0]]);

    // A wrong count on the node side is reported.
    counters[D] = [0, 3];
    await ix.indexChain();
    check = JSON.parse(await ix.getState('turns_check'));
    assert.strictEqual(check.agree, false);
    assert.deepStrictEqual(check.differ, [{ address: D, node: { proposed: 0, missed: 3 }, explorer: { proposed: 0, missed: 2 } }]);

    // The node follows branch B from block 6, where D proposes its own turns, into epoch 1
    // (block 7's backup wait goes with branch A).
    node.build(6, 12, 'B', () => []);
    counters = { [C]: [1, 0], [D]: [1, 0], [A]: [1, 0], [B]: [0, 0] };
    await ix.indexChain();
    await ix.indexChain(); // the set of epoch 1 is recorded again after the switch
    assert.deepStrictEqual(await sums(0), { aa: [2, 2, 0, 1, 0, 3], bb: [3, 3, 0, 0, 0, 3], cc: [2, 2, 0, 0, 0, 2], dd: [2, 1, 1, 0, 0, 1] });
    assert.deepStrictEqual(await sums(1), { aa: [1, 1, 0, 0, 0, 1], cc: [1, 1, 0, 0, 0, 1], dd: [1, 1, 0, 0, 0, 1] });
    assert.strictEqual((await q('SELECT count(*)::int AS c FROM validator_slots'))[0].c, 12);
    const d2 = await q('SELECT address, turns, own, blocks FROM validator_days ORDER BY address');
    assert.deepStrictEqual(d2.map((r) => [r.address.slice(2, 4), r.turns, r.own, r.blocks]), [['aa', 3, 3, 4], ['bb', 3, 3, 3], ['cc', 3, 3, 3], ['dd', 3, 2, 2]]);
    check = JSON.parse(await ix.getState('turns_check'));
    assert.deepStrictEqual([check.height, check.epoch, check.agree], [12, 1, true]);

    // What the explorer serves.
    const s = await ix.turnsSummary();
    assert.strictEqual(s.ready, true);
    assert.deepStrictEqual(s.epoch, { number: 1, firstBlock: 10, startTs: 1_700_000_020 });
    const dd = s.validators.find((v) => v.address === D);
    assert.deepStrictEqual([dd.epoch, dd.previous, dd.d7], [[1, 1, 0, 0, 0, 1], [2, 1, 1, 0, 0, 1], [3, 2, 1, 0, 0, 2]]);
    assert.deepStrictEqual(dd.trend, [[1, 2], [1, 1]]);
    assert.strictEqual(dd.days30, 1);
    const detail = await ix.turnsOf(D);
    assert.deepStrictEqual(detail.missed.map((m) => m.number), [3]);
    assert.deepStrictEqual(detail.epochs.map((e) => [e.epoch, e.turns, e.own]), [[1, 1, 1], [0, 2, 1]]);
    assert.deepStrictEqual(detail.days.map((d) => [d.day, d.turns, d.own, d.blocks]), [['2023-11-14', 3, 2, 2]]);

    // An epoch the indexer did not see live gets no turns; the next one it sees does.
    node.validatorSet = null;
    node.build(13, 33, 'B', () => []);
    await ix.indexChain();
    node.validatorSet = () => ({ active: true, height: node.chain.length - 1, epoch: Math.floor((node.chain.length - 1) / 10), params: { activationHeight: 1, epochBlocks: 10, benchHeight: 1 }, consensusValidators: SET, validators: [] });
    await ix.indexChain();
    assert.deepStrictEqual((await q('SELECT epoch::int AS e FROM validator_epoch_sets ORDER BY epoch')).map((r) => r.e), [0, 1, 3]);
    assert.deepStrictEqual((await q('SELECT DISTINCT epoch::int AS e FROM validator_slots ORDER BY 1')).map((r) => r.e), [0, 1, 3]);
    assert.strictEqual(await ix.getState('turns_block'), '33');
});
