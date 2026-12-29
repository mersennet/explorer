// A fake node for the indexer tests: one chain of blocks, replaceable from any height.
const http = require('node:http');
const crypto = require('node:crypto');

const h = (s) => '0x' + crypto.createHash('sha256').update(s).digest('hex');
const hex = (n) => '0x' + n.toString(16);

function block(n, branch, parentHash, txHashes, miner = '0x' + '11'.repeat(20)) {
    const hash = h(`block ${n} ${branch}`);
    return {
        number: hex(n), hash, parentHash, timestamp: hex(1_700_000_000 + 2 * n),
        miner, proposer: miner, gasUsed: '0x5208', gasLimit: hex(30_000_000),
        size: '0x200', extraData: '0x',
        transactions: txHashes.map((t, i) => ({
            hash: t, from: '0x' + '22'.repeat(20), to: '0x' + '33'.repeat(20), value: '0x1',
            gas: '0x5208', gasPrice: '0x1', input: '0x', nonce: hex(n), transactionIndex: hex(i),
            blockNumber: hex(n),
        })),
    };
}

function fakeNode() {
    const node = {
        chain: [],
        chainId: 131071,
        refuse: null, // { method, block }: the node does not answer these
        hidden: new Set(), // heights the node says it does not have (null)
        onCall: null, // (method, params): runs before each answer
        minerOf: null, // (n, branch): the proposer of a block built from now on
        validatorSet: null, // (): the answer to mersennet_validatorSet (none: null)
    };
    // Blocks `from`..`to` of `branch` on top of what is below `from`; the chain ends at `to`.
    node.build = (from, to, branch, txOf = (n) => [h(`tx ${branch} ${n}`)]) => {
        for (let n = from; n <= to; n++) {
            const parent = n === 0 ? '0x' + '00'.repeat(32) : node.chain[n - 1].hash;
            node.chain[n] = block(n, branch, parent, txOf(n), node.minerOf ? node.minerOf(n, branch) : undefined);
        }
        node.chain.length = to + 1;
    };
    node.server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            const { id, method, params } = JSON.parse(body);
            if (node.onCall) node.onCall(method, params);
            const refuse = node.refuse;
            if (refuse && method === refuse.method && (!refuse.block || parseInt(params[0], 16) === refuse.block)) { res.statusCode = 500; return res.end(); }
            let result = null;
            if (method === 'eth_chainId') result = hex(node.chainId);
            else if (method === 'eth_blockNumber') result = hex(node.chain.length - 1);
            else if (method === 'eth_getBlockByNumber') {
                const n = parseInt(params[0], 16);
                const b = node.hidden.has(n) ? null : node.chain[n];
                result = b ? (params[1] ? b : { ...b, transactions: b.transactions.map((t) => t.hash) }) : null;
            } else if (method === 'eth_getTransactionReceipt') {
                result = { transactionHash: params[0], status: '0x1', gasUsed: '0x5208', contractAddress: null };
            } else if (method === 'eth_getLogs') result = [];
            else if (method === 'mersennet_validatorSet') result = node.validatorSet ? node.validatorSet() : null;
            else if (method === 'eth_getBalance') result = hex(params[0].startsWith('0x22') ? 5n * 10n ** 18n : 10n ** 24n);
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
        });
    });
    node.listen = async () => {
        await new Promise((r) => node.server.listen(0, '127.0.0.1', r));
        return `http://127.0.0.1:${node.server.address().port}`;
    };
    node.close = () => node.server.close();
    return node;
}

module.exports = { fakeNode, h, hex };
