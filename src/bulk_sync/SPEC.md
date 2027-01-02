# Bulk-sync intermediate file format

Binary formats for the 3 streams emitted by `parse-worker` and consumed by `merger`.
All intermediate files are ephemeral; they are discarded after `loader` + `validate-db` succeed.

**Endianness is hybrid.** Header fields are little-endian for byte-level compatibility
with `dump.js` headers (first 20 bytes are identical layout across all pipeline files).
Record fields are big-endian so that lexicographic byte-sort coincides with numeric sort,
as required by the merger's external sort for fields like `height`, `vout`, `value`.
All hashes and scripts are raw bytes (never hex-encoded on disk).

## Naming

```
{stream}-h{FIRST}-h{LAST}.dat

outputs-h00100000-h00199999.dat
spends-h00100000-h00199999.dat
meta-h00100000-h00199999.dat
```

`FIRST`/`LAST` = inclusive block-height range (8 hex digits, zero-padded).
Ranges are globally unique because each dump covers a unique block range
and each parse-worker processes exactly one dump, so no worker-id suffix is
needed. 8 hex digits support heights up to ~99,999,999 (~1,900 years at
~52k blocks/year).

## Shared header (64 bytes)

Every `.dat` file starts with this 64-byte header. The first 20 bytes are identical in
layout to `XCHNDMP1` from `dump.js`, so any tool that reads the common prefix (magic,
chain, net, version, heights) works across dump and intermediate files.

```
Shared prefix (0..20), same layout as dump.js
  [0..8]    8   magic          "XCHNOUT2" | "XCHNSPD2" | "XCHNMTA2"
  [8]       1   chain_code     uint8: 1=bitcoin, 2=litecoin, 3=dogecoin
  [9]       1   net_code       uint8: 1=mainnet, 2=testnet, 3=regtest
  [10..12]  2   version        uint16 LE = 2
  [12..16]  4   first_height   uint32 LE
  [16..20]  4   last_height    uint32 LE

Stream-specific tail (20..64)
  [20..28]  8   record_count   uint64 LE  (back-filled on close; 0 while writing)
  [28..32]  4   record_size    uint32 LE  (fixed-record streams; 0 for variable)
  [32..64]  32  reserved       zeroed
```

`record_count` is written last, via a pwrite at offset 20 after all records are flushed.
A file whose count is still 0 at open time signals a crashed/partial worker; re-run
that range. `record_size` documents the fixed record size inline (0 for variable-length
streams like `meta-*.dat`).

## outputs-*.dat  (magic `XCHNOUT2`, record_size = 113)

One record per TxOut in the block range. Coinbases included. Unsorted, append-only.
A provably unspendable output (an OP_RETURN script, or one longer than the 10000-byte
script cap; `src/common/script.js`) gets no record, so it seeds no O/H/S/Z/W row,
matching the live sync path; later outputs keep their real vout.

```
offset    size  field
[0..32]    32   txid            full 32B txid, display order
[32..36]    4   vout            uint32 BE
[36..44]    8   value           uint64 BE (satoshis)
[44..48]    4   height          int32 BE  (always ≥0 in bulk-sync; -1 reserved for mempool)
[48..80]   32   scriptPubKey    32B sha256(script)  (matches LevelUpDb O-key format)
[80..112]  32   blockHash       containing block hash
[112]       1   coinbase        uint8 (1 = coinbase output, 0 = normal)
```

`blockHash` is included so the merger can emit Z/S records directly from a re-sort of this stream without cross-referencing `meta-*.dat`.

**Format version.** Format 2 (magics ending in `2`, header version 2) carries the whole
txid wherever format 1 carried its first 8 bytes, because the live store keys every txid
field on the whole txid (store layout 2) and two transactions that share an 8-byte prefix
must never meet on a join or a key. The merge refuses a format-1 stream
(`assertCurrentParseFormat` in `orchestrator/file_ops.js`, and `deriveKeys` refuses any
outputs width but 113), and `api.js` clears a work dir whose `parsed/` holds format-1
files instead of resuming it with `--skip-parse`. Resume requires an atomic completion
marker: a complete dump resumes with `--skip-dump`, while a complete parse resumes with
`--skip-parse`. An unmarked work directory is cleared, so a partial dump or parse cannot
be reused. The parse marker records the chain and merkle verification applied to its
input; dump-free resume refuses a marker weaker than the current verification settings.
The `.xdmp` dumps are unchanged, so a dump re-parsed by a current worker yields format 2.
The coinbase fact is re-derived from the block bytes at parse time (the generation tx's
single 0xFFFFFFFF-index input).

## Store layout 2 compatibility

The loader stamps the completed LevelDB with `LAYOUT_VERSION=2` in the same
final batch as `LAST_BLOCK_HEIGHT` and `LAST_BLOCK_HASH`. Every transaction
field in a layout 2 key is 32 bytes:

| Prefix | Key after the prefix byte | Total bytes |
|---|---|---:|
| T | `txid(32)` | 33 |
| I | `prevTxid(32) + vout(4)` | 37 |
| O | `scriptHash(32) + txid(32) + vout(4)` | 69 |
| H | `txid(32) + vout(4)` | 37 |
| J | `spenderTxid(32) + prevTxid(32) + vout(4)` | 69 |
| K | `blockHash(32) + scriptHash(32) + txid(32) + vout(4)` | 101 |
| M | `blockHash(32) + txid(32) + vout(4)` | 69 |
| W | `blockHash(32) + txid(32) + vout(4)` | 69 |
| X | `txid(32)` | 33 |
| Y | `blockHash(32) + txid(32)` | 65 |

Layout 1 stores have 8-byte transaction prefixes and cannot be converted in
place because those keys do not retain the missing txid bytes. Tracker startup
leaves an incompatible store unchanged and refuses it before reading chain
state. Rebuild with bulk sync into a fresh empty store, or reset the store for a
full rescan. A partial bulk load with data but no final layout stamp is refused
the same way and must be rebuilt.

## spends-*.dat  (magic `XCHNSPD2`, record_size = 68)

One record per non-coinbase input. Coinbases produce no record.
Bulk sync records a spend for each non-coinbase input whose `standard_input` field is
absent or truthy, and skips inputs where it is present and falsy.

```
offset   size  field
[0..32]   32   prevTxid        txid of the output being spent, display order
[32..36]   4   prevVout        uint32 BE
[36..68]  32   spenderTxid     txid of the spending tx, display order
```

Merger derives both `I` and `J` LevelUpDb keys from this record, and uses
`(prevTxid, prevVout)` as the join key against `outputs-*.dat`.

## meta-*.dat  (magic `XCHNMTA2`, record_size = 0, variable length)

Blocks emitted in ascending height order. Each block header is followed immediately
by the txs contained in that block. `blockHash` is implicit context for the tx list
(no redundant per-tx blockHash).

```
Block record (variable: 76 + 32*tx_count bytes):
  [0..4]    height        uint32 BE
  [4..8]    timestamp     uint32 BE
  [8..40]   blockHash     32B
  [40..72]  previousHash  32B
  [72..76]  tx_count      uint32 BE
  [76..]    tx_count × txid   (32B each, display order)
```

Reader pattern: read 76 bytes, read `tx_count`, consume `32 * tx_count` more bytes, repeat.
When emitting to merger, the reader carries the current block's `blockHash` as context
and pairs it with each txid to produce `T`-key records.

## Parse-worker invariants

- **Stateless append-only.** No in-memory dedup, no hashmap, no cancellation. Every
  output → one record in outputs-*.dat. Every non-coinbase input → one record in
  spends-*.dat. Every block/tx → one record/entry in meta-*.dat.
- **No DB lookups.** Workers never read LevelUpDb. They only read `.xdmp` files
  produced by `dump.js`.
- **Reproducible.** Re-running a worker over the same height range produces
  byte-identical output (same record order, same counts).
- **Idempotent per range.** Workers write to `.tmp` files and atomically rename on
  successful close. A crashed worker leaves `.tmp` artifacts that the next run
  overwrites.
- **Embarrassingly parallel.** N workers over disjoint ranges have zero coordination.

## Merger operations (for context)

The merger is where all the sorting and joining happens. Summary of the required
sort orders; each is an external sort over the concatenation of all workers' files
for that stream:

| Target LevelUpDb keys | Sort key                             | Source stream   |
|----------------------|--------------------------------------|-----------------|
| O join cancellation  | `(txid, vout)`                       | outputs         |
| spend cancellation   | `(prevTxid, prevVout)`               | spends          |
| O (final key order)  | `(scriptPubKey, txid, vout)`         | live-utxos      |
| H                    | `(txid, vout)`                       | live-utxos      |
| I                    | `(prevTxid, prevVout)`               | spends          |
| J                    | `(spenderTxid, prevTxid, v)`         | spends          |
| S                    | `scriptPubKey` then `height`         | outputs (all)   |
| Z                    | `scriptPubKey` then `height`         | outputs (all), first-seen blocks in the last undoBlocks only |
| W                    | `(blockHash, txid, vout)`            | outputs (pre-cancel), last undoBlocks blocks only |
| T                    | `txid`                               | meta (tx list)  |
| B / N                | `blockHash`                          | meta (blocks)   |
| LAST_BLOCK_{HEIGHT,HASH} | max height                       | meta (blocks)   |
| Q (0x51) undo-window watermark | seeded N window depth, decimal string, same batch as LAST_* | meta (blocks) |
| M (0x4D) zero-block seed marker | 32 zero bytes -> last block hash, same batch as LAST_* | meta (blocks) |
| LAYOUT_VERSION | store layout version, decimal string, same batch as LAST_* | constant |

`Q` is seeded so a fresh seed carries the watermark a live tracker at the same tip holds;
without it the first boot cannot tell a refilling window from an interrupted rollback. The
live-only `P` (0x50) pending-cleanup key is a transient crash-recovery marker a store at
rest never carries, so it is never seeded. The live-only `R` (0x52) halt marker
(`setHaltMarker` in `src/store/level_up_db.js`) is written only on a store declared
unrecoverable, so a healthy store never carries it and it is never seeded either; a
`validate_db` run against a halted truth DB therefore reports one expected `missing` key
under 0x52, which is not a seeding defect.

The `K` and `M` reorg-recovery reverse-index rows are not seeded. The loader writes one
zero-block M marker naming the seeded N-window tip for the live reorg-depth check;
`validate_db` treats that exact candidate-only key as expected only when its value names
the candidate's last block hash. The `W` creation-block reverse index IS seeded (one
record per pre-cancellation output created
in the last `resolveUndoBlocks(network)` seeded blocks, i.e. height >= lastHeight -
undoBlocks + 1, the same block set as the seeded `N` window, matching where the live
path calls `insertOutputBlock`; outputs in older blocks get no W record; see the W.dat
layout in `merger/derive_keys.js` and `validateWRecord` in `loader.js`). `Z` is windowed
the same way (only scripts first seen inside that window get a Z record), while `S` has
no window because it backs the live first-seen query. The window gives byte parity with
a live tracker at the same tip: the reorg unwind cannot reach deeper, and the live
tracker prunes W and Z as blocks age out (`removeCreatedOutputsBlockIndexOnly`,
`removeOutputScriptsBlockIndexOnly`). A seeded DB's W and Z counts are therefore far
smaller than the number of outputs ever created; that is expected, not a bug. The design
relies on bulk-sync stopping at least `UNDO_BLOCKS` before the tip so the regular
incremental worker builds W/K/M for every block inside the reorg window. The
orchestrator enforces this: it clamps `--tip-safety` up to `resolveUndoBlocks(network)`
(the same per-chain value that sizes the seeded `N` window), so no bulk-seeded block can
fall inside the active reorg window. If this invariant is broken (tip-safety below
`UNDO_BLOCKS`), a reorg into the bulk range finds no K/M and leaves missing (spent,
never-restored) UTXOs until a full re-index.

**Native history (A, V, U).** The seed writes none of these, and never will: the
tracker keeps native history only for addresses a wallet asks about (the U watch list),
writing their A rows live and rebuilding each one's past from the coin node in a
per-address backfill job. Nothing here is chain-wide, so a bulk load has nothing to seed.

**T value shape.** The live confirmed path writes, per tx, a `T` record whose value is
`[blockHash(32)][fullTxid(32)]` (64 B) plus an exact-txid `X` (0x58) and a per-block
recovery `Y` (0x59) record (`insertTransaction`); like W and Z, a block's `Y` records are
pruned once it ages out of the undo window (`removeTxBlockRecoveryIndexOnly`), while `T`
and `X` are kept.

The non-Bitcoin seed writes the live T/X/Y shape by default; Bitcoin retains the
legacy default with no T/X/Y. `deriveKeys` also accepts an explicit `txIndex`
override and records its decision as `txIndex` in `L.json`; `loadKeys` defaults to that
recorded value and detects X/Y files only for an `L.json` without the field. `deriveKeys`
first removes every prefix file and `L.json` an earlier run left in the keys dir, so a
reused `--out` never loads another run's T/X/Y or I/J.
The full txids and their blocks come from the meta tx list, which names every
transaction, including one whose provably unspendable outputs have no outputs-stream
record. The raw index records are captured before `meta-done`, so the meta stream is
fully consumed before it becomes eligible for disk-pressure cleanup. The tx-index pass emits:

- `T.dat`, 101 B: `'T'+txid(32)`, then `heightBE(4)+blockHash(32)+fullTxid(32)`. The
  height only orders the sort so that, when two blocks carry the same txid (a duplicate
  coinbase), the higher block is loaded last and owns the slot as the later live write
  would; the loader drops those 4 bytes, leaving the live 64 B value.
- `X.dat`, 65 B: `0x58+fullTxid` then `blockHash(32)`, one per transaction.
- `Y.dat`, 97 B: `0x59+blockHash+txid(32)` then `fullTxid(32)`, only for the last
  `undoBlocks` seeded blocks (the same window as W and Z; the live tracker prunes Y
  past it).

`txIndex` replaces the legacy 32 B `T` even when `removeSpent` is false. With a `Y` present, `deleteTxBlockRecord` clears `T`
and `X` only while their block hash is the block being rolled back. Without `txIndex`, `removeSpent: false`
still writes the legacy 32 B `T` (every T reader decodes only the first 32 bytes, and
a rollback with no `Y` takes the blind T-delete fallback pinned in
`test/unit/tx_block_index.test.js`). The parity of all three prefixes with
`insertTransaction` is pinned in
`test/regression/bulk_sync/bulk_sync_tx_index_parity.test.js`.

An explicit `--to` is the one endpoint that clamp cannot cover: the orchestrator has not
resolved a tip, so it has nothing to compare against. `dump.js` enforces the same
invariant against the tip it does resolve, rejecting an explicit `--to` above
`tip - resolveUndoBlocks(network)`. `--allow-undo-window` is the named override for a
deliberate partial or backfill seed; it still logs the unsafe choice. Before that guard
existed, the endpoint rode through on a warning alone, which meant the unsafe choice could
go unnoticed instead of being an explicit, auditable opt-in.

## Resume manifests (stale-artifact gates)

A merge dir can be reused across runs, so every resume path must prove an
existing artifact belongs to THIS run (same chain, net, and height range)
before reusing it. Two gates, matched to what each artifact can prove about
itself (implementation: `merger/resume-manifest.js`):

- **Concat artifacts (`all-outputs.dat`, `all-spends.dat`, `all-meta.dat`)
  are self-describing.** Their 64-byte header (layout above) carries
  magic/chain/net/firstHeight/lastHeight/recordCount/recordSize.
  `validateConcatArtifact` re-derives identity from the header and checks it
  against the run's requested `{chain, net, from, to}`, the magic of the
  stream that belongs at that path, the current format version, and internal
  consistency. For the fixed-record streams that is
  `fileSize - 64 == recordCount * recordSize`, and a `recordSize` of 0 is
  treated as a legacy/foreign artifact and rejected. `all-meta.dat` holds
  variable-length block records, so its `recordSize` must be 0 and the
  records are walked by `tx_count`: one per height from firstHeight to
  lastHeight, `recordCount` in all, ending exactly at end of file.
  In tip mode `to` is resolved dynamically, so only the start height is
  checked. The orchestrator additionally cross-checks that the three concat
  files agree on the range with each other, since a partial crash can leave
  one file from an older run. No per-file sidecar is needed.
  A header cannot tell which parse produced a file, so reuse also requires
  the completed-concat record `merge/.complete`: the parse phase marks it
  stale before any worker writes, and the concat rewrites it after all three
  files are in place. Artifacts without that record are rebuilt.
- **Sorted intermediates (`*-sorted.dat`) are headerless** (the external
  sort strips the 64-byte header), so each gets a JSON sidecar
  `<artifact>.manifest.json` written tmp -> fsync -> rename only AFTER the
  sort completes; a crash mid-write can never leave a manifest that blesses
  a partial artifact. The manifest binds the artifact to the source header
  fields (magic, chain, net, firstHeight, lastHeight, recordCount,
  recordSize) plus the artifact's own `sortedSize`. `checkSortedManifest`
  permits reuse only when the manifest exists, is parseable, every bound
  field matches the CURRENT source header, and the on-disk size equals the
  recorded `sortedSize`.

Reuse denial is advisory: the orchestrator logs the specific staleness
reason and rebuilds the artifact. If the parsed inputs needed for a rebuild
are gone, concat fails loud ("no input files") pointing at a re-parse.
Pre-manifest sorted artifacts are simply re-sorted; there is no
compatibility shim. Regression coverage:
`test/regression/bulk_sync_resume_manifest.test.js`.

## Chain and merkle verification gate

Before the parse phase, the orchestrator can verify the `.xdmp` dumps
themselves (implementation: `validate-chain.js`; orchestrator flags
`--verify-chain` / `--verify-merkle`, both defaulting ON for mainnet and
OFF elsewhere; `--verify-merkle` implies `--verify-chain`):

- **Header verification (`--verify-chain`)** recomputes each block's hash
  from its 80-byte header and checks prevHash linkage across the whole
  dump sequence. This catches truncation, reordering, and header
  corruption, but hashes only the header: the tx section is unchecked.
- **Merkle verification (`--verify-merkle` / `validate-chain --merkle`)**
  additionally parses every block's tx section via `XChainBlockDecoder`
  (byte-identical LTC HogEx/MWEB handling to the parse phase), recomputes
  each txid, rebuilds the merkle root, and compares it against header
  bytes 36..68. This closes the header-only scope limit: a Byzantine or
  buggy node (or on-disk corruption past byte 80) can no longer substitute
  the tx list under a genuine header. Failure is loud: exit 2 on root
  mismatch, unparseable tx section, or an empty tx list. CVE-2012-2459
  duplicate-pair mutations are rejected (a genuine adjacent-equal pair at
  any tree level fails the block; the normal odd-tail self-duplication
  does not). The coin for the decoder is auto-derived from the `.xdmp`
  header.

Chain specifics: for LTC the decoder's HogEx marker/flag strip means the
hash of the stripped tx IS the true txid; pure-MWEB txs live outside the
merkle tree by protocol design, and bulk-sync never reads MWEB payload
bytes, so they cannot affect the built DB. For DOGE, AuxPoW is stripped at
dump time, so `.xdmp` blocks are always header + tx section. A block whose
AuxPoW section the strip cannot traverse is rebuilt from getblockheader +
verbose getblock + getrawtransaction, the live tracker's recovery path, so it
is still header + tx section and the merkle pass checks it like any other
block. Regression
coverage: `test/regression/bulk_sync_merkle.test.js`.

## Endianness rationale

**Header fields are LE** to match `dump.js` byte-for-byte on the shared prefix. Headers
are read once per file through explicit field readers, so byte order only needs to be
self-consistent, not sort-friendly.

**Record fields are BE** so lexicographic byte-order sort (cheapest for external sort)
coincides with numeric order for `height`, `vout`, `value`. This lets the merger use
plain `memcmp`-style comparators without decoding fields.
