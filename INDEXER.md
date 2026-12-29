# Mersennet Explorer Indexer

The explorer works fully on pure RPC. The indexer is an **optional** backend that
unlocks the data the node cannot serve directly: complete per-address transaction
history (paginated), token-transfer history, token holdings, top accounts,
full-text search, and chart stats. When it is reachable at `/api` the frontend
lights those features up automatically; when it is not, every page degrades
gracefully with an "indexer offline" note.

`indexer.js` is one self-contained Node service (only dependency: `pg`). It:

1. ingests blocks, transactions, receipts, and ERC-20 `Transfer` logs into Postgres
   (resumable — it records the last indexed block and catches up on restart), and
2. serves a small read-only REST API the explorer's `assets/js/api.js` consumes.

It **bootstraps its own schema** (`CREATE TABLE IF NOT EXISTS` + indexes) on first
run, so there is no separate migration step.

**Branch switches.** A node can give up unfinalized blocks: after a network split
heals, the side that lost rolls back (up to 256 blocks) and follows the other
branch. Every cycle the indexer compares the hash of its last indexed block with
the node's; on a difference it walks back to where they agree, deletes the blocks,
transactions and token transfers above that point in one transaction, and indexes
the node's branch from there (log line `REORG: ...`). A batch that does not link by
parent hash to what is stored is not committed. It never takes down more than 256
blocks (what a node can roll back): when none of the last 256 indexed blocks agrees
with the node, the node is behind or serves another history, and the indexer logs
`HALT: ...`, deletes nothing and checks again every cycle.

**One database, one chain.** The index records the chain it belongs to in
`indexer_state`: `chain_id` and `chain_block1` (the hash of block 1; our nodes do not
serve block 0). When the node serves another chain id, or the same id with another
block 1 (a chain started again, a rehearsal network that shared the id), or does not
serve block 1, the indexer logs `HALT: ...` and reads and deletes nothing until the
right chain answers again; the chain is asked again right before any branch switch
deletes blocks. An empty database takes the chain that answers. A database that holds
blocks but names no chain halts until a person records it, as the log line says:
`INSERT INTO indexer_state (key, value) VALUES ('chain_id', '<id>');` (block 1's hash
is then taken from the index's own block 1). A new chain needs a new database.

**Validators: leader turns.** For the validator scorecard (`/validators`) the indexer
works out whose turn each block was: the round-0 leader, elected as the node does it
(rotation over the epoch's consensus set in address order, minus benched validators), and
the round the proposer took the height at. A block does not carry the epoch's set, and the
node only reports the current one (`mersennet_validatorSet`), so the set is recorded while
the node is in that epoch (`validator_epoch_sets`); an epoch the indexer did not follow
live has no turns. Turns per block (`validator_slots`, kept 35 days, `TURNS_KEEP_BLOCKS`)
add up into `validator_epochs` and `validator_days` (kept); a branch switch takes the turns
down with the blocks and works the sums of the epochs and days it touched out again. Every
minute (`TURNS_CHECK_MS`) the counts are compared with the node's own counters
(`proposedSlots`, `missedSlots`) for the current epoch; the outcome is stored as
`turns_check` (and the last disagreement as `turns_check_disagreed`) and served with the
numbers. Endpoints: `GET /api/validators/turns` (per validator: this epoch, the previous
epoch, 7 and 30 days, days with blocks, the last 24 epochs) and
`GET /api/validators/<address>/turns` (epochs, days, recent missed turns, blocks covered
for others). The first run after an upgrade starts with the epoch the node is in.

Test: `deploy/test-reorg.sh` (a fake node switching branch and chain, against a
throwaway Postgres in Docker).

## Deploy (separate from the static site)

Keep the indexer in its own directory so the static-site `rsync --delete` can
never wipe its `node_modules` / `.env`.

```bash
# 1. Postgres: database + role
sudo -u postgres psql <<'SQL'
CREATE ROLE mersennet LOGIN PASSWORD 'change-me-to-a-strong-password';
CREATE DATABASE mersennet_explorer OWNER mersennet;
SQL

# 2. Indexer files -> /opt/mersennet-indexer
sudo mkdir -p /opt/mersennet-indexer
sudo cp indexer.js package.json /opt/mersennet-indexer/
sudo cp .env.example /opt/mersennet-indexer/.env      # then edit .env (set DB_PASS)
cd /opt/mersennet-indexer && sudo npm install --omit=dev

# 3. systemd service
sudo useradd --system --no-create-home mersennet 2>/dev/null || true
sudo chown -R mersennet:mersennet /opt/mersennet-indexer
sudo cp /path/to/repo/deploy/mersennet-indexer.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mersennet-indexer
journalctl -u mersennet-indexer -f          # watch it sync
```

The first run backfills the whole chain (fast on this testnet), then tails the
head every `POLL_INTERVAL` ms.

## Wire `/api` in Caddy

The `Caddyfile` already has the block (it is a no-op until the indexer is up):

```
handle /api/* {
    reverse_proxy 127.0.0.1:3334
}
```

Caddy forwards the full `/api/...` path; the indexer matches on that prefix, so
nothing needs stripping. Reload Caddy after the service is running:

```bash
sudo systemctl reload caddy
curl -s https://explorer.mersennet.com/api/status | jq    # {ready, chainHead, ...}
```

## Static-site deploy excludes

When syncing the static explorer, exclude the indexer's files:

```bash
rsync -a --delete ./ root@server:/var/www/explorer/ \
  --exclude .git --exclude node_modules --exclude indexer.js \
  --exclude package.json --exclude package-lock.json \
  --exclude '.env*' --exclude deploy --exclude '*.bak' \
  --exclude .build-spec.md --exclude INDEXER.md \
  --exclude contract-verify.js --exclude seed-verified.js --exclude known-contracts
```

## REST API (consumed by `assets/js/api.js`)

| Endpoint | Purpose |
| --- | --- |
| `GET /api/status` | readiness, chain head, last-indexed block, row counts |
| `GET /api/stats` | totals for the dashboard |
| `GET /api/blocks?page&limit` | paginated blocks (exact total) |
| `GET /api/txs?page&limit[&block]` | paginated transactions |
| `GET /api/tx/:hash` | one tx + its token transfers |
| `GET /api/address/:a` | summary (tx counts, first/last block, token count) |
| `GET /api/address/:a/txs?page&limit` | paginated address tx history |
| `GET /api/address/:a/token-txs?page&limit[&token]` | paginated token transfers |
| `GET /api/address/:a/tokens` | distinct tokens held/touched (balances via RPC) |
| `GET /api/token/:a/transfers?page&limit` | transfers for one token |
| `GET /api/top-accounts?sort&page&limit` | addresses by `activity` (default) or `balance` (native MRSN, refreshed every 5 minutes) |
| `GET /api/daily-stats?days` | per-day tx counts / unique senders |
| `GET /api/miner-stats` | blocks produced per validator |
| `GET /api/search?q` | resolve a hash / block / address |
| `GET /api/contract?address` | verified-source record (name, compiler, ABI, source) or `{verified:false}` |
| `POST /api/verify-contract` | compile submitted Solidity and match its runtime bytecode against the on-chain code |

## Contract source verification

`POST /api/verify-contract` accepts `{ address, source, contractName?, optimizer?,
runs?, viaIR?, evmVersion? }`, compiles the source with `solc` (the bundled
0.8.x; the contracts repo uses 0.8.20 + optimizer/200 + via-IR + shanghai), and
compares the compiled runtime bytecode to `eth_getCode(address)`. Immutable byte
ranges reported by the compiler are masked before comparing; a match including
metadata is a `full` match, a match after trimming the trailing CBOR metadata is
a `partial` (bytecode) match. Verified records land in the `verified_contracts`
table and drive the **Contract** tab on the address page. Requires the `solc`
dependency (`npm install`), which now bundles a Solidity compiler.

Seed the canonical contracts (from `known-contracts/manifest.json`, verified
against the chain) so they show verified out of the box:

```bash
DB_PASS=… node seed-verified.js   # idempotent; re-run after a redeploy
```

## Configuration

All via env (see `.env.example`): `RPC_URL`, `PORT`, `DB_*`, and ingestion
tuning `BATCH_SIZE` / `POLL_INTERVAL` / `CONCURRENCY`. How far back one cycle looks
for where the branches part is fixed at 256 blocks, the nodes' own rollback window
(`REORG_SEARCH_DEPTH` is no longer read).
