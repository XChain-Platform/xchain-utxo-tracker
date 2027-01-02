# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Mempool refreshes of up to ten batches now yield without deliberate inter-batch delays.
- Keep address reads responsive while refreshing a large mempool.

## [1.0.4] - 2026-12-15

### Changed

- The vendored coin files carry the BTC 980,200 and DOGE 6,498,500 mainnet genesis and its hashes.
- The consensus identity pin covers the moved genesis coin files.

## [1.0.3] - 2026-12-14

### Changed

- Move the release to version 1.0.3.

## [1.0.2] - 2026-12-10

### Changed

- Move the release to version 1.0.2.

## [1.0.0] - 2026-12-05

### Added
- Rollback is guarded at bulk-seeded windows.

### Changed
- Trusted peer parsing moves into its own config module.
- The log shipper test is split into named cases.

### Fixed
- Immature coinbase value is withheld from confirmed balances.
- Bulk-sync work files are kept across a stop and the crash line is flushed.
- History backfill progress is checkpointed by blocks scanned.
- Every snapshot child settles on failure.
- The BTC testnet reorg ceiling is raised to the 5006 decoder pairing.
- Local service peers are trusted by default and configured service peers are exempt from per-IP limits.

### Security
- API request and header lifetimes are capped and every listener lifetime is bounded.
- In-flight JSON body memory is bounded, and the body-byte budget is shared per client.
- The Docker bridge gateway is no longer exempt from rate limits.
- The tracker bootstrap archive is verified and read from one private staged copy.
- Log scrubbing now covers headers objects and more secret shapes.

## [0.28.0] - 2026-11-22

### Added
- Added watched-address native history with backfill support and a dedicated history endpoint.

### Fixed
- Serialized heavy JSON-RPC batch entries on each gate slot to prevent one request from multiplying memory pressure.
- Stabilized address pagination epochs and tightened cursor, limit and null-parameter validation.
- Recognized pay-to-anchor and Litecoin Q-prefixed P2SH addresses in address queries and type reports.
- Parsed JSON bodies behind the rate limiter and concurrency gates and logged rate-limit refusals through the service logger.

### Security
- Updated bitcoinjs-lib for merkle-root validation, tiny-secp256k1 and vulnerable dependencies including zod, qs and minimatch.

## [0.27.0] - 2026-11-01

### Changed
- Tracker store layout 2 keys streams by full transaction IDs and refuses layout-1 stores at startup, so operators rebuild older stores.
- Updated the Node base image to the pinned Node 22 patch.

### Fixed
- The tracker now waits for a falling or refused node tip to settle instead of walking back valid blocks.
- Address queries, mempool refresh and block apply handle reorgs and node reads more safely.
- Startup now checks archive identity before serving, and API error handling and restore validation are stricter.

## [0.26.2] - 2026-10-21

### Changed
- Released with the testnet arming patch; this component carries no code change.
- Updated the Node base image to 22.23.4, which fixes ten Node security issues.

## [0.26.1] - 2026-10-21

### Changed
- Retried isolated quick performance test failures.

## [0.26.0] - 2026-10-20

### Fixed
- Kept reorg walks and page consistency inside the store commit.
- Reset sync latches on halt and serialized mempool commits with address reads.

## [0.25.0] - 2026-10-18

### Changed
- Carried into this train with no source changes.

## [0.24.0] - 2026-10-17

### Fixed
- Refused a block whose transactions do not fill it or match its merkle root, and parsed LTC MWEB-form transactions.
- Settled a falling node tip before rolling back and halted durably on a missing undo entry.
- Resynced the cursor and mempool after a tip-below refusal or a tip-replacing reorg.
- Accepted the LTC test-network P2SH version-2 address form.

### Security
- Stopped trusting X-Forwarded-For by default in the per-IP rate limiter and bounded malformed request answers.
- Bumped axios, ip-address, fast-uri and proxy-addr to patched versions.

## [0.23.3] - 2026-10-21

### Security
- Updated the Node base image to 22.23.4 for the CVE-2026-111497 Brotli decoder fix.

## [0.23.0] - 2026-10-11

### Added
- Seeded the live-shape transaction index in bulk sync and enabled index parity for non-Bitcoin bulk seeds.
- Exposed undo window size and depth gauges on the tracker scrape.

### Changed
- Bounded the tracker config caps and read node-height staleness for freshness.

### Fixed
- Drained interrupted bulk sync boots safely and waited for bulk sync process groups to exit.
- Compared block-level MWEB verdicts against the decoder twin.

## [0.21.0] - 2026-09-29

### Added
- Added an exact transaction-to-block index for block lookup requests.

### Fixed
- Bound bulk synchronization memory and classified out-of-memory worker exits.

## [0.20.1] - 2026-09-23

### Fixed
- Validated bootstrap archives before replacing local data, batched block reassembly, and cleared stale sync state when the node tip falls behind.


## [0.20.0] - 2026-09-17

### Fixed
- Regtest synchronization no longer treats `verificationprogress` as a reliable sync verdict.

## [0.19.0] - 2026-09-16

### Changed
- The shared coin bundles are re-vendored for the bridge escrow roles.
- Audited transitive packages move to their patched releases (lockfile only).
- Restructured under the platform code-structure standard (feature directories, snake_case files, split test suites, restored comments); consensus identity byte-identical and pinned.

### Fixed
- The reorg undo window is sized per coin and network (every testnet 120 blocks, still under the decoder's 126 lockstep ceiling) instead of by coin alone, so a bitcoin testnet fork past 12 blocks no longer drains the window and forces a rebuild.
- A halt on an unrecoverable reorg persists a marker with its reason, height and time, so a restart reports the halted state directly instead of re-deriving it by throwing again; `/status` and `get_sync_status` carry `halted_at` and `halted_height`.

## [0.18.0] - 2026-09-11

### Fixed
- The Docker image no longer tries to bake a `.env` file, so the build succeeds on the legacy builder and configuration reaches the container as environment only.

## [0.17.0] - 2026-09-10

### Added
- The health and status payloads carry `node_last_ok_at` and `node_unreachable`, so a coin node that has never answered is visible.

### Fixed
- `docker stop` now reaches the tracker: the image runs node as PID 1 instead of npm, and a SIGTERM drain stops the block loop at a block boundary, closes the API listener and the LevelDB store and exits 0 under a `SHUTDOWN_TIMEOUT_MS` hard-exit bound.
- A boot with a short undo window now says whether a rollback was interrupted or a raised `UNDO_BLOCKS` is still refilling, using a persisted high-water mark.

## [0.16.0] - 2026-09-08

### Fixed
- A node still in initial block download with its tip below the committed tip is waited on instead of being rolled back to.
- The health and status payloads now carry `node_catching_up` while that wait is in progress, so `xchain-node ps` can show it.
- A node-tip gap deeper than the undo window is refused before the first delete, with the index intact and no rebuild owed.

## [0.15.0] - 2026-09-07

### Fixed
- The reorg rollback is bounded to the surviving undo window, and a short window is reported at boot.

### Changed
- The vendored coin registry is resynced from the hub.

## [0.12.0] - 2026-08-30

### Fixed
- The confirmations floor comes from the canonical coin registry.
- Fatal paths write a record a collector can read.

### Changed
- Service logging routes through the shared log shim, one line per console call.

## [0.11.0] - 2026-08-25

### Changed
- The LevelDB block cache and the heap-flush threshold are now sized from the memory the process may actually use, reading the cgroup limit when one applies, instead of a fixed 4 GiB and 2048 MB.
- The bulk-sync sort budget is derived from that same memory budget instead of a fixed 4096 MB, so a memory-capped tracker no longer hands its own subprocess more memory than the cap allows.
- Startup logs the resolved memory budget, what bound it, and the sizes derived from it.
- Updated the BTC mainnet validator reward pool address.
- Moved the BTC, LTC and DOGE testnet genesis start points forward to just under the live chain tip and regenerated the consensus pin, so the public testnet launches with no pre-announcement test history.

### Fixed
- Block decoding resolves each coin's wire format from the canonical coin registry and refuses a coin it cannot handle, instead of silently falling through to the wrong parse.
- A block's claimed transaction count is bounded against the bytes actually remaining, so a forged count is refused by name rather than surfacing as a buffer over-read.
- A reorg too deep to recover from now names the commands that rebuild the index, instead of advising a resync from the snapshot that may have caused it.
- An unrecognised network name now fails at startup instead of silently decoding under Bitcoin mainnet parameters.
- Cumulative log-shipper totals are now reported as counters instead of gauges, so rate queries over them return correct values instead of being undefined.

## [0.10.0] - 2026-08-18

### Added
- `GET /status` carries tracker height, node height, lag and synced, so a caller falling back to it from the health POST has something to judge; an unknown tip reports lag as null rather than 0.
- `get_first_seen_status` gives a freshness-aware sibling to `get_first_seen`, making a null from a lagging or halted tracker distinguishable from an address that never appeared.

### Fixed
- The consensus pin is verified at boot, and the bulk-sync environment is validated.
- Code-review round fixes across the tracker (two rounds, 9 files).

### Security
- Raised the brace-expansion and js-yaml dependency floors and the advisory guards that pin them.

## [0.9.0] - 2026-08-14

First release of the XChain Platform release train. Every component in the train
now shares one platform version, so "XChain 0.9.0" names an exact, reproducible
set of software rather than a rough era.

### Changed
- Adopted the platform version stream. This component moves from `1.0.12` to
  `0.9.0`. **The number is lower but the release is newer**: the platform stream
  starts at 0.9.0 for the testnet series, and 1.0.0 is reserved for mainnet.

<!-- ------------------------------------------------------------------------
     Versions BELOW this line are this component's own legacy stream, from
     before the release train. They are kept for history and are NOT comparable
     to the platform versions above: a higher legacy number is an older release.
     ------------------------------------------------------------------------ -->

## [1.0.12] - 2026-08-13

### Added
- A `health` JSON-RPC method exposes lag, synced and halt state so a badly lagging tracker can no longer be certified as a bootstrap source.
- Added a production-scale performance harness that builds a mainnet-size on-disk LevelDB and asserts address-scan and coin-selection results.

### Fixed
- `CORS_ORIGIN` now accepts a comma-separated allowlist matched per-origin instead of echoing a multi-value header no browser accepts.
- Pre-wipe restore aborts now resume instead of failing after the wipe, bootstrap writes a checksum sidecar file, and a dead field was dropped from key derivation.

### Changed
- AuxPoW block-stripping now gates on the coin's declared wire format in the canonical coin registry instead of hardcoded coin-name checks.
- The per-chain reorg undo-blocks table is now single-sourced so the live worker and bulk seeder can no longer drift apart.
- Corrected the bulk-sync reorg-invariant comments and operator log to reflect which archive records are skipped, seeded, and windowed.

### Fixed
- Bootstrap and restore restart paths now route through the same guarded launch helper as the primary boot, so a polling-loop failure rolls back and logs instead of surfacing as a bare unhandled rejection.

## [1.0.11] - 2026-07-16

### Fixed
- Added a key-schema invariant suite pinning binary key layouts, prefix uniqueness, range coverage, and registry completeness against drift.

## [1.0.10] - 2026-06-20

### Added
- Address UTXO lookups now reject outputs with a pre-migration truncated transaction id instead of forwarding it to the encoder.
- The sync-status API now returns a `synced` boolean so callers no longer need to replicate the threshold locally.
- The address REST endpoints now expose mempool readiness via a response header and body field.
- Added an example environment file enumerating every variable the tracker reads.
- The database connection pool now enforces a query timeout to prevent hung connections.
- Added behavior-contract tests for the LevelDB operations the tracker relies on, plus scripts to re-run suites against the real on-disk engine.
- Added an end-to-end test asserting mempool balance reconverges correctly after a stop and restart.

### Changed
- Pinned core crypto and database dependencies to exact versions for a byte-identical dependency tree across nodes.
- Reduced the mempool inter-batch sleep so cumulative sleep no longer exceeds the mempool poll interval on large mempools.
- Block-batch fetches now retry on transient connection timeouts, matching the existing header-fetch retry logic.
- Migrated the storage backend from RocksDB to LevelDB, requiring every deployed node to resync.
- AuxPoW live-sync prefetch now batches block fetches instead of fetching them individually.
- Aligned the database driver version to the range used across the platform.
- Two error-handling paths now log the caught error inline instead of dropping or duplicating it.
- Reorg cleanup now runs its per-transaction deletions in parallel instead of serially.
- Dependency installs are now reproducible via a committed lockfile and a clean-install build step.

### Fixed
- Corrected the Litecoin dust threshold to match its relay policy.
- Closed an unauthenticated memory-exhaustion path in key-pattern lookups with stricter input gates and a hard result ceiling.
- The sync loop now re-polls the chain tip on a fixed interval during catch-up instead of marking sync complete prematurely.
- Reorg cleanup records are now persisted outside the rolled-back transaction so aged-out entries are no longer stranded.
- The block-format detection guard now accepts both supported transaction versions.
- Hash buffers are now copied before reversal, preventing in-place mutation of shared decoded buffers.
- An environment flag is now parsed as an explicit boolean instead of treating any non-empty string as true.
- Reorg verification now hard-aborts when a reorg exceeds the recovery window instead of silently under-counting UTXOs.
- Mempool updates no longer permanently lock after repeated fetch failures; the next cycle now retries cleanly.
- Loaded block lists are now sorted by height so reorg verification no longer throws on out-of-order data.
- Shutdown now clears the mempool poll timer so it can no longer touch an already-closed database.
- Mempool post-fetch handling is now wrapped so a mid-batch exception can no longer leave its lock stuck.
- Outputs from a rolled-back block are now removed from the live UTXO index via a reverse index, eliminating phantom UTXOs after a reorg.
- Block-time mempool cleanup now runs inside its lock, preventing a concurrent update from seeing a half-removed transaction.
- A Litecoin witness-marker strip now also matches a combined flag value, matching the single-transaction decode path.

### Removed
- Removed an unused connector method and its test.

## [1.0.9] - 2026-05-28

### Security
- Pinned a dependency to remediate a moderate denial-of-service advisory.

## [1.0.8] - 2026-05-28

### Fixed
- Fixed mempool ingest corrupting a previous-transaction hash by mutating a shared buffer in place.

## [1.0.7] - 2026-05-28

### Removed
- Removed an unused database driver dependency that was never imported.

## [1.0.6] - 2026-04-06

### Changed
- Moved the coverage badge to its own line in the README for cleaner formatting.

## [1.0.5] - 2026-04-05

### Changed
- Rewrote the README to match the platform structure, with badges, a features list, and scripts and test-suite tables.
- Moved mutation-testing configs and plugins into a dedicated test directory.
- Updated mutation-testing npm scripts to reference the new paths.
- Moved a buffer-utility module into `src/`, updating imports and configs accordingly.

## [1.0.4] - 2026-04-05

### Added
- Added mutation testing with per-priority configs, a quick mode, and an incremental mode.
- Added a custom mutator plugin for endianness and key-prefix byte-swap mutations.
- Added a standalone mutation runner for buffer and encoding mutations.
- Added a dedicated test-runner config for mutation-testing runs.
- Enabled mutation-testing coverage of a module patched via module resolution.

### Changed
- The API entry point now guards its startup call so it can be safely required by test workers.

## [1.0.3] - 2026-04-05

### Added
- Added a chaos-engineering test suite covering persistence, RPC resilience, state corruption, and concurrency.
- Added fault-injection helpers for batch write failure, read latency, state corruption, and forced reorgs.
- Added chaos coverage for batch atomicity, disk-full recovery, crash mid-batch, and mempool flood scenarios.

## [1.0.2] - 2026-04-05

### Added
- Added a performance and load testing suite covering indexing throughput, query load, mempool stress, and reorg performance.
- Added configurable test scale and JSON results export for performance runs.

## [1.0.1] - 2026-04-05

### Fixed
- Fixed broken mempool spend detection caused by a transaction id truncation mismatch between insert and lookup.

### Added
- Added a fuzz-testing suite covering block decoding, encoding, balance calculation, transaction processing, and more.

## [1.0.0] - 2026-04-03

### Added
- Added bootstrap functionality for creating and restoring LevelDB snapshots.
- Added balance and system-info API calls.
- Added Dogecoin block parsing support.
- Added Litecoin block and witness-version-9 mempool transaction handling.
- Added reorg detection and automatic recovery.
- Added a rolling ETA display for sync progress.
- Added license headers and links.

### Changed
- Switched to binary key/value encoding, reducing database size.
- Reduced transaction id storage to shrink the database footprint further.
- Switched to active-UTXO-only storage, reducing database size.
- Added concurrent block prefetching to reduce RPC idle time.
- Parallelized transaction processing within each block.
- Increased batch sizes for throughput.
- Changed the default mode to retain spent outputs for a configurable window before deletion.
- Renamed the service.
- Made the API port configurable.
- Updated the Dockerfile to create a data directory and conditionally copy the environment file.
- Downgraded a core dependency for performance and fixed a related buffer bug.

### Fixed
- Fixed a range-scan boundary bug that could miss keys.
- Fixed stale state after chain reorganization.
- Suppressed unhandled rejections from discarded prefetch promises during reorg.
- Added a null guard for a missing deleted-transaction list.
- Reduced batch size and increased heap to prevent out-of-memory errors on large blocks.
- Fixed incorrect prefix writes for mempool transactions.
- Increased request timeout for prefetch reliability.
- Fixed a null block-hash handling bug for mempool transactions.
- Fixed cleanup timing so spent UTXO backups are actually purged.
- Fixed a crash on missing output hints from older data.
- Fixed a missing-key bug in transaction value lookup.
- Fixed a key-pattern lookup bug.
- Replaced async stream handlers to prevent race conditions.
- Fixed bootstrap progress reporting.
- Fixed BigInt compatibility issues in block header and transaction parsing.
- Fixed reorg crashes on a null or mismatched chain tip.
- The tracker now waits for the coin node to sync before it starts parsing.
- Fixed an incorrect library reference and a variable-name bug.
- Fixed mempool update performance.
