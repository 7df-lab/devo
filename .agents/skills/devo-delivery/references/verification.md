# Devo verification guide

Follow the affected user path across components. Commands start at the repository root unless specified. Check applicable `AGENTS.md` files, package scripts and `.github/workflows/ci.yml` for the current checkout.

## Scope

- Compare `git diff HEAD -- <paths>`, `git diff --check HEAD -- <paths>` and `git status --short --untracked-files=all` with the initial state. Inspect new files separately. Preserve earlier edits. If commits were made, compare the starting commit to the final tree. Consider both paths of a rename.
- `scripts/ci_scope.py` compares commits and defaults to HEAD on both sides. It cannot exclude uncommitted work from testing. Reproduce suspected baseline failures under comparable conditions without resetting the user's checkout.

## Checks by surface

| Surface | Start here | Extend coverage |
| --- | --- | --- |
| Rust | Substitute the package name in `cargo test --locked -p <crate>`, `cargo fmt -p <crate> -- --check` and `cargo clippy --locked -p <crate> --all-targets -- -D warnings`. | Check callers of shared interfaces. For broad changes consult CI, including `cargo check --workspace --all-targets` and Linux `cargo test --workspace --jobs 1 --no-fail-fast`. Let Rust commands finish. |
| Server, sessions and Native | Read `crates/server/AGENTS.md`. Select relevant targets from `cargo test --locked -p devo-server --test settings_mid_turn --test persistence_resume --test queued_turn_interrupt --test goal_lifecycle_interrupts`. | Check interrupts, queueing, mid-turn reads and restoration. For protocol changes run `cargo test --locked -p devo-protocol` and `cargo test --locked -p devo-server --test protocol_contract`. Regenerate client types as needed, check consumers and guard `protocol-lock.json`. |
| TUI | In `apps/tui` run `node --import tsx --test <file.test.ts>` and `npm test`. Run affected `scripts/` tests separately. | Exercise changed interactions in a real terminal as described below. |
| Desktop | In `apps/desktop` run `bun run test`, `bunx tsc --noEmit` and `bun run build`. Build synchronizes the tracked package version with the workspace. If they differ, validate in an isolated copy containing the changes. | Exercise the real client. Check keyboard, focus, narrow layouts, errors and recovery. Browser previews cannot validate native Electron behavior. |
| Kernel and packaging | Match CI's windows-kernel dependencies and child process `PYTHONPATH` for `python -m unittest discover -s crates/kernel/rlm-runtime/tests -v`. Run `bun test scripts/runtime` for packaging. | Verify installed artifacts in an isolated directory when relevant. Distinguish source and installed execution. |
| Docs, configuration and scripts | Check parsing, discovery, links and examples. Exercise minimal inputs and counterexamples. | For CI scope use `python -m unittest discover -s scripts -p test_ci_scope.py -v`. Exercise collaboration changes on an isolated sample task. |

## Product terminal

1. Run `cargo build --locked -p devo-cli --bin devo` in this checkout. Verify binary and TUI provenance. Use tmux or Windows psmux. Pass absolute `DEVO_TMUX_BIN` and `DEVO_BIN` paths to the child process as needed.
2. For offline creation and resume run `node apps/tui/scripts/tui-latency.mjs` with a temporary `DEVO_BENCH_OUTPUT`. It covers input and empty-session restore. Model turns require a separate check. See `docs/tui/latency-baseline.md`.
3. Use `npm --prefix apps/tui run test:tmux -- T1` for startup or substitute the affected scenario. Set a temporary isolated `DEVO_HOME` for the test process to avoid copying personal credentials. For model turns use a local mock and test credentials as in CI. Check platform support.
4. Observe actions and terminal outcomes in the right session. Distinguish queued, streaming, completed and interrupted turns. Avoid exact model-text assertions. Clean up only resources and sessions created by the run.
