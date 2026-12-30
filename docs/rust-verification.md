# Rust verification review

## Baseline and method

Starting point `313eb3f9` on `improve-testing-work`, clean, shallow checkout.
Cargo metadata accounts for every tracked Rust source (31 packages, 966 files).
The inventory below uses crate directory names and counts source attributes with
`git grep -Eh '^[[:space:]]*#\[(tokio::)?test(\(.*\))?\]' 313eb3f9 -- '*.rs' | wc -l`.
These 3,313 attributes include gated code and can run multiple times through
shared support modules. Use libtest results for actual executions.

On arm64 macOS, Rust/Cargo 1.94.1, Python 3.13.5 and dill 0.4.1 on PATH,
use an isolated target directory and the same settings before and after.
Measure a warm workspace run separately from initial compilation and nested
fixture builds. Compare the harness totals as well as wall time. Neither is
a benchmark on an idle host.

```sh
export CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
cargo test --workspace --locked --no-run -j 6
cargo build --locked --profile dev -p devo-cli --bin devo
cargo build --locked --profile dev -p devo-rmcp-client --bin test_stdio_server
/usr/bin/time -p cargo test --workspace --locked --jobs 1 --no-fail-fast
cargo fmt --all -- --check
cargo check --locked --workspace --all-targets
cargo clippy --locked --workspace --all-targets -- -D warnings
RUSTDOCFLAGS=-Dwarnings cargo doc --locked --workspace --no-deps
```

Baseline gates passed for formatting, check, strict Clippy and docs. The first
workspace run (no separate fixture warm-up) had **3,058 passed, 2 failed,
40 ignored**. Count the final libtest summary per Cargo target including
doctests, excluding a nested child invocation with filtered tests. Its 487.53 s
wall time includes nested builds and Cargo lock waits during baseline gates.
The two failures in the server library compared canonical paths to aliases.
Both reproduced in isolation under the default macOS temporary directory and
passed with its physical path, using the same unmodified binary.

## Inventory

Each row records the failure risk, existing evidence and disposition. Prioritize
observable state transitions, persistence, policy and routing over example count.
Keep independent protocol goldens, real process boundaries and historical inputs.
Use bounded checks for small state spaces, generated properties for larger ones
and concrete integration tests wherever effects can escape the model.

| Area | Source tests | Contract and review outcome |
|---|---:|---|
| core | 706 | Verified PTY output retention (below). Keep query retry/cancel, authorization, legacy conversation, checkpoint and durable execution fault cases. |
| server | 1147 | Verified turn admission, queue drain and canonical paths. Consolidated goal and shared fixture checks. Keep SQLite inbox and recovery proptests, same-size journal replacement (`d67c2806`), preset/sandbox ordering, replay, mid-turn reads, queue and adapter integration. |
| protocol | 193 | Check message projections, counter presence and metadata patches. Keep Native schema, TypeScript, ACP and unknown-item fixtures. |
| client | 8 | Verified correlation and one-shot consumption. Keep stdio EOF, handshake, trace and WebSocket loopback. |
| config | 80 | Verified live adapter invalidation. Keep invalid-write atomicity, migration, precedence and legacy auth rejection (`02cadd0b`). |
| cli | 85 | Retain real daemon crash/restart, install scopes, permission failure and prompt routing (`d5b2095b`). Retain distinct cases for stale drafts, first text, empty messages and private reasoning. |
| kernel | 40 | Synchronize idle replies before reusing the stream. Keep subprocess snapshot, credential and lifetime checks. |
| harness | 30 | Check create, content-only drift and provenance through real writes. Keep corruption, drift and rollback. |
| tasks | 9 | Check every late state after terminal reports. Standalone manager has no workspace callers. Keep lossless notification drain. |
| provider | 237 | Checked Unicode streaming partitions and partial tags. Keep HTTP errors, Google blocks, explicit zero, terminal usage and truncation fixtures. |
| tools | 68 | Verify event JSON, model-visible bytes, output metadata and per-path freshness. |
| file-search | 17 | Observe query-specific updates, monotone counts and sibling work after drop. |
| mcp | 11 | Verified stale discovery across same-ID reload (`b0877f74`). Keep reconnect cases. |
| web-mcp | 9 | Exercise the actual query builder and URL limits. Keep supplier response mappings. |
| rmcp-client | 44 | Removed an empty support target and verified credential modes in isolated files. Keep 404-only retry, cancellation, locale and child ownership. |
| skills | 42 | Retain installer, office, symlink and collision cases. CLI and server integrations cover partial writes and reload. |
| stress-tools | 0 | Fixed UTF-8 diagnostic truncation. Full invalid JSONL input checks parser error, line and preview. |
| network-proxy | 9 | Verified alias precedence, trimming and bypass. Added local CONNECT for HTTP fallback, HTTPS override and explicit config. |
| sandbox-network-proxy | 4 | Checked complete GET headers, filtered Proxy-Connection and binary CONNECT traffic before and after establishment, with deadlines. |
| safety | 37 | Verified precedence and ties. Preserved compound shell, symlink and path cases. |
| execpolicy | 33 | Verified order and fallback. Retained exact match provenance, host resolution and parsing. |
| sandbox | 144 | Retain glob vs regex cross-checks, deny limits, origin precedence and OS controls. Namespace skip conditions differ. |
| linux-sandbox | 0 | Helper argument construction covered by sandbox. Native execution and namespace behavior need Linux. |
| windows-sandbox | 150 | Keep ACL, provisioning, transport, cancellation and explicit home grants (`3f84c264`). Needs Windows. |
| keyring-store | 0 | Retain consumer mocks for missing, save, error and delete in rmcp-client. No use of personal OS stores. |
| arg0 | 11 | Retain alias dispatch and missing, held and unlocked janitor cases. Platform lock errors differ. |
| utils/fuzzy | 9 | Retain score anchors, dotted I and sharp S. Unicode expansion differs from ASCII. |
| utils/git | 24 | Retain real repository preflight, conflict, revert, snapshot and ignored asset scenarios. |
| utils/paths | 39 | Keep native drive, root, URI, runtime and home cases including FromStr (`f43f5fcd`). |
| utils/process | 18 | Keep real PTY/pipe output, inherited descriptors and termination. Driver behavior is platform-dependent. |
| utils/shell-command | 109 | Generated 3 valid and 15 malformed operator cases, including all three old gaps. Retained shell-specific safety and quoting cases. |

## Evidence and next steps

- **Pilot, core.** Six active tests replace fourteen. Check each prefix of
  every partition of nine distinct ASCII bytes for head and tail limits
  0 through 4 (6,400 configurations). Expected bytes are disjoint prefix and
  suffix slices of the input. The truncation flag means overflow of the
  head, even at exact combined capacity. Keep separate default, exact fit,
  large-chunk, split UTF-8, eight-byte wrap and post-drain reuse cases and
  both ignored benchmarks. The model covers chunk placement, not decoding
  arbitrary binary streams or PTY scheduling.
- `cargo test --locked -p devo-core --lib tools::unified_exec::buffer::`
  passed (6 active, 2 ignored). In isolated copies compiled with `rustc --test`,
  deleting the second wrapped write or losing cursor resets survived the
  original tests. Both now fail. Replacing cumulative byte count with the last
  chunk size fails both suites. This justified bounded enumeration where a
  simple independent oracle exists, retaining concrete boundary witnesses.
- **Proxy routing.** Both library suites passed (7 + 4). Removing HTTPS
  fallback survived all nine original network-proxy tests and failed the new
  CONNECT probe. Three whole-environment checks replace six partial examples.
  Loopback exercises routing and framing up to the TLS handshake.
- **Policy.** All 125 triples of five representative safety decisions
  (including two denial reasons) agree under both groupings. All nine
  explicit/heuristic pairs in both command orders check the complete decision
  and match provenance. These finite checks cover combination, not OS
  enforcement. Reversing the reason tie or selecting the last match survived
  the corresponding old library tests and now fails. Passed 76 library tests
  across safety, execpolicy and shell-command plus 50 policy integrations.
- **Separate validator defect.** A blank line then 239 ASCII bytes and
  `€` triggered a panic at preview byte 240 (exit 101). The new test failed
  before repair and passed after, including exact fit, ASCII overflow and
  three- and four-byte scalars. The same validation entry point now rejects
  the input normally (exit 1), reports line 2 and preserves the parser cause.
  Added only existing test dependencies, no package version changes.
- **Server paths.** Both failing tests now pass with the default temporary
  directory. Resolve the expected store before swapping the directory.
  Keep exact equality, rejection of writable parents and checks that the
  replacement cannot redirect a checkpoint or lock. No product changes.
- **Server turn model.** Exhaust all 1,024 length-five traces (5,120 steps)
  of two claims, defer and release from idle on one session. Compare each
  result and the real registry owner to the first claim since release and
  the existence of any later activation. Each operation takes one lock.
  This checks serialized outcomes, excluding fairness, actor timing,
  multi-session interference and unbounded traces. Toggling the deferred flag
  survived all three old tests and fails this check. All four pass unmodified.
- **Queue delivery.** Two deadline failures under compiler load passed three
  isolated runs apiece on both revisions. Require an empty queue and the
  exact completed regular turns (including both follow-ups), retaining
  turn identity and latency assertions for control calls. Allow the existing
  30 s startup budget for execution. Both scenarios and all three queued
  interrupt integrations passed.
- **Server integration.** Three fixture tests had run 5, 5 and 4 times
  through support imports. Run them once in a dedicated integration target,
  still covering 12 profile layouts, six invalid cases, exact build arguments
  and real executable paths. Merge two budget-80 pause scenarios after the
  first delta, checking the created goal, full pause response, persisted
  status, interrupted turn ID, flushed text and request count. Passed all
  3 fixture, 15 goal, 27 resume and 2 mid-turn settings checks.
- **Late events.** Passed 39 kernel and 7 task library tests. The Python
  fixture now acknowledges reading the last idle reply, checks the ordered
  five idle actions and exact request IDs, then sends a stale request during
  the next execution. It requires Python on PATH and fails if spawning fails.
  Three task examples become a finite property over two starting states,
  all three terminal reports and five late updates. The entire record,
  including finish time, must stay frozen. Guarding only cancelled tasks
  survived the nine original task tests and now fails.
- **Harness.** Moved the m1 update and m2 creation into the transaction
  suite, sharing setup. Change only content with identical version and
  timestamps, require drift on the correct entry and an unchanged file on
  reload. Create "hello", rewrite it without provenance and verify that trust
  and source survive in the saved entry and undo record. All 21 library
  and 9 transaction tests passed.
- **Protocol and client.** Replace the toy patch type with omission, null
  and replacement on the real metadata request and unchanged golden. Check
  explicit false, off and inherit, every text role, legacy usage and all 64
  subsets of zero-valued counters including derived totals. Verify the typed
  reply and exact JSON, cancellation alongside a live request and single use.
  Reading a pending approval without consuming it passed both old approval
  tests and fails now. Passed 166 protocol and 7 client library tests, 8
  Native goldens and 17 server contract checks. No wire or lockfile edits
  for these contracts.
- **Provider boundary.** Check both directions of router changes, including
  equal-size route replacements. Per-turn metadata and request options keep
  the router. Preserve both tag dialects and original split and UTF-8 cases.
  Verify fragment order over all 1,326 ordered pairs of cuts in one 50-scalar
  mixed stream including empty chunks and a partial final marker. Ignoring
  header changes and recognizing only the first partial closing tag each
  survived the respective old tests and failed now. Passed 161 provider and
  79 config library tests, one ignored.
- **Tools.** 24 tests in three modules become 11 focused checks. Pin full
  event values in both directions, transparent IDs, success and error data,
  full and model-visible output including empty and multibyte content,
  and isolation across read, write and invalidate. Removing the comparison
  of known modification times passed all five old ledger checks, then failed
  with identical text and a changed time. Library passed 54, one ignored.
- **File search.** Extracted private matcher startup so the streaming test
  can withhold walk completion until it receives an actual match. All 16
  old tests passed on the refactor. A 50 ms query delay failed the old
  streaming test 5/5 and the new one 0/10. Suppressing early publication
  still fails the new check. All 15 revised tests passed ten successive
  runs. Real walks still exercise both no-match extensions and new work
  after dropping a sibling. The latter uses two files instead of 4,200.
- **MCP replacement.** Block the old tool response until the replacement
  has published, then verify the new and sibling tools, status and connection
  identities. Omitting slot invalidation passed all 11 old tests and now fails.
  All 12 manager tests and 6 HTTP loopbacks passed. Moving the unchanged
  HTTP support file into its own module removes a zero-test executable.
- **Web MCP.** All nine original checks passed with the private query
  payload extraction. Counting bytes instead of characters also passed
  them, but fails the new Unicode check. Eight tests pass on the candidate
  including blank and 128/129-character searches, 8,192/8,193-byte URLs,
  the old oversized URL, credential rejection and full read-only schemas.
  No supplier network requests are needed.
- **Credential storage.** Inject the private fallback path resolver so tests
  never set or clear process-wide DEVO_HOME. Keep resolution lazy and repeat
  it before writes as before. All ten existing OAuth cases passed with the
  new path argument. A separate probe for an unavailable home verified
  keyring success, a missing entry and disappearance between read and write.
  The former file-mode test selected Auto. Test all three modes for cleanup,
  idempotence and keyring errors. Propagating the error in File mode passed
  the previous cases and now fails. Nine revised tests pass with mock stores.
- In progress. Repeat timing with prebuilt fixtures and apply the remaining
  high-value changes. Record replacements, fault probes, bounds and
  the final workspace comparison here. Manual benchmarks, live-service tests
  and other operating systems are outside the local default Cargo run.
