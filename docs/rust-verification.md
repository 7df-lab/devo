# Rust verification review

## Result

All 31 packages were reviewed. Twenty received changes and eleven retained
their existing checks. Both source trees matched the committed files byte
for byte, excluding this report. Concurrent local edits are outside these runs.

| arm64 macOS | `313eb3f9` | `53486989` |
|---|---:|---:|
| Rust source test attributes | 3,313 | 3,280 |
| Active tests in libraries and binaries | 2,519 | 2,484 |
| Active integration tests | 540 | 531 |
| Active doctests | 1 | 1 |
| Passed / failed / ignored | 3,058 / 2 / 40 | 3,016 / 0 / 40 |
| Wall time after build preparation | 279.93 s | 231.51 s |
| Tracked Rust lines | 359,556 | 359,688 |

Both runs covered 140 regular targets and 20 doctest targets. The same
40 cases were ignored. Active executions fell from 3,060 to 3,016. Of the 44 fewer
executions, 11 were repeats from shared fixture modules.

Two ACP suites with nested Cargo builds accounted for 36.60 s of the
48.42 s wall-time difference. One run per revision on a shared machine
cannot establish a repeatable speedup. The timing wrapper hit a zsh
variable error after Cargo completed. A direct repeat exited successfully
with identical results in 486.60 s including a 4 min rebuild. Summed target
times were 272.22 s before and 224.43 s and 239.89 s after.

The executable model and boundary checks contributed to a net increase
of 132 Rust lines. Consolidation removed duplicate fixture runs, polling
loops, global environment writes and repeated setup. The changes use the
existing frameworks, CI and package versions.

The revised checks caught 14 faults the previous cases missed. Each fault
was injected separately in a disposable copy with Cargo-built dependencies.
The probes below identify the edits and bounds. This targeted sample
cannot estimate a workspace mutation score.
The UTF-8 validator panic was a real defect fixed separately in `e5d9692f`.

## Baseline and method

Started on `improve-testing-work` in a clean, shallow checkout.
At baseline Cargo metadata covered every tracked Rust file (966 across 31 packages).
Crate directories identify packages. Count test attributes at each revision with
`git grep -Eh '^[[:space:]]*#\[(tokio::)?test(\(.*\))?\]' 313eb3f9 -- '*.rs' ':!target/**' | wc -l`.
Counts in the inventory show before → after, or a single unchanged count.
Attributes include gated code. Support imports can run a test multiple times.

On arm64 macOS, Rust/Cargo 1.94.1, Python 3.13.5 and dill 0.4.1 on PATH,
set the environment once. Run the Cargo commands from separate source
archives of each revision with the same absolute target directory. Cargo
can still rebuild the fixtures during integration tests.

```sh
export CARGO_TARGET_DIR="$(mktemp -d)/build"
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

Formatting, check, strict Clippy and docs passed on both revisions. The first
workspace run (no separate fixture warm-up) had **3,058 passed, 2 failed,
40 ignored**. Count the final libtest summary per Cargo target including
doctests, excluding a nested child invocation with filtered tests. Its 487.53 s
wall time includes nested builds and Cargo lock waits during baseline gates.
The two failures in the server library compared canonical paths to aliases.
Both reproduced in isolation under the default macOS temporary directory and
passed using its physical path and the same unmodified binary. A discarded
live-checkout timing attempt overlapped edits and compiled the new stress
test before its dev-dependencies were in place, so compilation failed.

## Inventory

The highest priorities were state transitions, persistence, policy and
routing. Unit tests check local decisions. Integration tests exercise wire
formats, durable state and processes. Property tests use independent
expectations. Bounded model checking covers small, explicit state spaces.

| Area | Source tests | Contract and review outcome |
|---|---:|---|
| core | 706 → 698 | Verified PTY output retention. Keep query retry/cancel, authorization, legacy conversation, checkpoint and durable execution fault cases. |
| server | 1147 | Verified turn admission, queue drain and canonical paths. Consolidated goal and shared fixture checks. Keep SQLite inbox and recovery property tests, same-size journal replacement (`d67c2806`), preset/sandbox ordering, replay, mid-turn reads, queue and adapter integration. |
| protocol | 193 → 186 | Checked message projections, counter presence and metadata patches. Keep Native schema, TypeScript, ACP and unknown-item fixtures. |
| client | 8 | Verified correlation and one-shot consumption. Keep stdio EOF, handshake, trace and WebSocket loopback. |
| config | 80 | Verified live adapter invalidation. Keep invalid-write atomicity, migration, precedence and legacy auth rejection (`02cadd0b`). |
| cli | 85 | Retain real daemon crash/restart, install scopes, permission failure and prompt routing (`d5b2095b`). Retain distinct cases for stale drafts, first text, empty messages and private reasoning. |
| kernel | 40 | Synchronized idle replies before reusing the stream. Keep subprocess snapshot, credential and lifetime checks. |
| harness | 30 | Checked creation, content-only drift and provenance through real writes. Kept separate corruption and rollback cases. |
| tasks | 9 → 7 | Checked every late state after terminal reports. Standalone manager has no workspace callers. Keep lossless notification drain. |
| provider | 237 | Checked Unicode streaming partitions and partial tags. Keep HTTP errors, Google blocks, explicit zero, terminal usage and truncation fixtures. |
| tools | 68 → 55 | Verified event JSON, model-visible bytes, output metadata and per-path freshness. |
| file-search | 17 → 16 | Observed query-specific updates, monotone counts and sibling work after drop. |
| mcp | 11 → 12 | Checked stale discovery across same-ID reload (`b0877f74`). Keep reconnect cases. |
| web-mcp | 9 → 8 | Exercised the actual query builder and URL limits. Keep supplier response mappings. |
| rmcp-client | 44 → 43 | Removed an empty support target and verified credential modes in isolated files. Keep 404-only retry, cancellation, locale and child ownership. |
| skills | 42 | Retain installer, office, symlink and collision cases. CLI and server integrations cover partial writes and reload. |
| stress-tools | 0 → 1 | Fixed UTF-8 diagnostic truncation. Full invalid JSONL input checks parser error, line and preview. |
| network-proxy | 9 → 7 | Verified alias precedence, trimming and bypass. Added local CONNECT for HTTP fallback, HTTPS override and explicit config. |
| sandbox-network-proxy | 4 | Checked complete GET headers, filtered Proxy-Connection and binary CONNECT traffic before and after establishment, with deadlines. |
| safety | 37 → 38 | Verified precedence and ties. Preserved compound shell, symlink and path cases. |
| execpolicy | 33 → 34 | Verified order and fallback. Retained exact match provenance, host resolution and parsing. |
| sandbox | 144 | Retain glob vs regex cross-checks, deny limits, origin precedence and OS controls. Namespace skip conditions differ. |
| linux-sandbox | 0 | Helper argument construction covered by sandbox. Native execution and namespace behavior need Linux. |
| windows-sandbox | 150 | Keep ACL, provisioning, transport, cancellation and explicit home grants (`3f84c264`). Needs Windows. |
| keyring-store | 0 | Retain consumer mocks for missing, save, error and delete in rmcp-client. No use of personal OS stores. |
| arg0 | 11 | Retain alias dispatch and missing, held and unlocked janitor cases. Platform lock errors differ. |
| utils/fuzzy | 9 | Retain score anchors, dotted I and sharp S. Unicode expansion differs from ASCII. |
| utils/git | 24 | Retain real repository preflight, conflict, revert, snapshot and ignored asset scenarios. |
| utils/paths | 39 | Keep native drive, root, URI, runtime and home cases including FromStr (`f43f5fcd`). |
| utils/process | 18 | Keep real PTY/pipe output, inherited descriptors and termination. Driver behavior is platform-dependent. |
| utils/shell-command | 109 → 107 | Generated 3 valid and 15 malformed operator cases, including all three old gaps. Retained shell-specific safety and quoting cases. |

## Replacement evidence and verification bounds

- **Core pilot.** Six checks and two ignored benchmarks replace fourteen
  checks and the same benchmarks. For head and tail limits 0–4, check every
  prefix of every partition of nine distinct bytes (6,400 configurations)
  against disjoint input prefix and suffix slices. Truncation means head
  overflow. Keep defaults, exact fit, large chunks, split UTF-8, wrap and
  drain reuse. Skipping a wrapped write or a cursor reset now fails.
  Counting only the last chunk failed both suites. This pilot justified
  finite enumeration where an independent oracle exists. It covers
  retention only, excluding PTY scheduling and general binary decoding.
- **Turn model.** Check all 1,024 five-step histories of claim A, claim B,
  defer and release from one idle session. Compare all 5,120 returns and
  real registry owners with the first claim since release and existence of
  a later activation. Toggling the flag instead of coalescing requests now
  fails. One lock per operation justifies checking serialized results.
  The model excludes fairness, actor timing, other sessions and longer traces.
- **Server delivery.** Two queue waits expired under compiler load but
  passed three isolated runs on each revision. Require an empty FIFO and
  the exact completed regular turns within the existing 30 s startup
  allowance. Preserve control RPC deadlines and turn IDs. Both scenarios
  and all three queued-interrupt integrations passed. Canonicalize expected
  locations before the directory swap, preserving exact path comparisons,
  writable-parent rejection and checks for redirected checkpoints and locks.
- **Server fixtures.** Three tests ran 5, 5 and 4 times. One target retains
  all 12 profile layouts, six invalid layouts, argument lists and actual
  executable paths. One budget-80 pause scenario checks created ID, full
  response, persisted status, interrupted turn, flushed text and request
  count. All 3 fixture, 15 goal, 27 resume and 2 mid-turn checks passed.
- **Kernel and tasks.** The Python child now confirms reading all five idle
  replies before the next execution and sends a stale request during it.
  Missing Python fails the fixture. For two initial states and all three
  terminal reports, five late updates must preserve the full task and finish
  time. Protecting only cancelled tasks now fails. Passed 39 + 7 checks.
- **Harness.** The m1 drift case changes only content at the same version
  and time and checks the unchanged saved state after rejection. Create m2
  with "hello", rewrite without provenance and verify the saved entry and
  undo record keep trust and source. All 30 harness checks passed.
- **Protocol and client.** Replace the toy patch with omitted, null and set
  titles on real metadata requests and the existing golden. Check false,
  off, inherit, all text roles, legacy usage and all 64 counter-presence
  masks with explicit zeros and derived totals. Check exact approval JSON,
  typed results and cancellation alongside a live request. Leaving a reply
  reusable now fails. Passed 173 library, 8 Native golden and 17 server
  contract checks. The wire lock and fixtures are unchanged.
- **Config and provider.** Test router changes in both directions including
  equal-size replacements and harmless overlays. Keep both tag dialects,
  split tags and UTF-8. Check 1,326 three-chunk splits of a 50-scalar stream
  including empty chunks and an incomplete final marker. Ignoring changed
  headers or limiting partial matches to one dialect now fails. Passed 240
  library tests with one ignored.
- **Tools.** Eleven checks replace 24 across three modules. Compare complete
  events and IDs both ways, success and error metadata, full and model
  views including empty and multibyte text, and per-path invalidation.
  Ignoring different known modification times now fails on identical text.
  Library passed 54 with one ignored.
- **File search.** All 16 old tests passed on the private matcher extraction.
  Withhold walk completion until a match arrives. A 50 ms query delay failed
  the old check 5/5 and the new one 0/10. Suppressing early publication still
  fails. All 15 checks passed ten runs. Real walks cover both no-match
  extensions and fresh sibling work after drop using two files instead of 4,200.
- **Policy and proxies.** Check 125 decision triples under both groupings
  and nine explicit/heuristic pairs in both command orders. Reversing denial
  ties, selecting the last match or dropping HTTPS fallback now fails.
  Passed 76 policy and shell library checks, 50 integrations and 11 proxy
  checks. Loopback exercises routing and framing up to the TLS handshake.
- **MCP.** Hold a stale response until replacement, then check status, tools
  and both connection identities. Omitting invalidation now fails. All 12
  manager tests and 6 HTTP loopbacks passed. Moving unchanged support code
  removed one empty executable.
- **Web MCP.** All nine previous cases passed after extracting private
  payload construction. Counting bytes for search now fails. Eight revised
  cases passed including blank and 128/129-character queries, 8,192/8,193-byte
  URLs, credential rejection and full read-only tool schemas.
- **OAuth.** Inject a lazy path resolver in place of process-wide `DEVO_HOME`
  edits. All ten prior cases passed with this argument. A separate probe
  checked an inaccessible home, including disappearance between read and
  write. The old file-mode case used `Auto`. Nine revised checks cover all three
  modes with mocks, including repeat deletion. Propagating keyring errors
  in `File` mode now fails.
- **Validator.** A blank line then 239 ASCII bytes and `€` panicked at preview
  byte 240 (exit 101). The new test failed before repair and passed after,
  including exact fit, ASCII overflow and three- and four-byte scalars. The
  CLI now rejects this input with line 2 and parser cause (exit 1). Both CLI
  versions validated both generated corpora of two files and 15 lines each.

## Residual risks

- The normally ignored Python/MCP integration passed separately with a
  real interpreter and synthetic service. Manual performance probes, live
  endpoints, personal credential stores and platform-gated Windows and
  Linux behavior remain unverified here.
- These finite models leave scheduler interleavings, longer traces and
  behavior beyond their input domains to process tests and future cases.
  Queue completion still has a deadline and can be affected by machine load.
- The checkout is shallow. The inventory uses available history, pinned
  protocol fixtures and current tests. No broader historical claim is implied.
