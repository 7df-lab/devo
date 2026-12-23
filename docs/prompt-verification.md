# Checking work in a one-shot prompt

Run a bounded review when a task creates files, changes a project or depends
on a test result.

```sh
devo prompt --verify --format jsonl "Repair the unit test and check the working tree."
```

After local tool use, the first normal answer becomes a draft. Devo asks the
same model to derive checks from the original request and inspect the current
workspace. The review starts with a separate view of the conversation. It
keeps the user's instructions and failed tool calls, including denials.
It omits the draft and successful calls so the reviewer can reach its own
conclusion. The original execution transcript remains in the event stream.
The reviewer reports the current result and checks. To describe what changed
over the entire turn it needs evidence of the original state, such as a
recorded baseline. The state at the start of review can include earlier work.

The review runs once and can use multiple tool calls to check and repair
the work. If the reviewer tries to finish without attempting a local check,
Devo asks once for a safe inspection. A second such answer fails the command.
A tool call alone cannot establish that the check was relevant or passed.
Text-only tasks skip the review.

The flag leaves permissions unchanged. The review shares the original
workspace and, unless restarted, the same Python kernel. Earlier side
effects and running jobs can persist. Run untrusted tasks in a disposable
environment.
Expect extra time and model usage when verification runs. Omitting the flag
keeps the ordinary one-shot behavior.

In JSONL output, use the terminal `result` event for the final answer.
An empty final response fails the command. A completed turn reports that
the model finished responding. Use independent tests to establish correctness.
The review has no access to a hidden evaluator.

## Web sources

One-shot prompts resolve search and fetch separately. A model override takes
precedence over its provider, followed by the global tool configuration.
Local web tools require the Python kernel. Hosted tools require a compatible
provider protocol. The one-shot host has no MCP session, so an MCP fetch
selection stays unavailable instead of falling back to local HTTP.

Apply each source tool's citation and URL rules to its own results. For Devo
results without a prescribed format, use Markdown links when allowed.

## Bounding a slow check

With `--verify`, Devo requests interruption of each Python cell after
180 seconds. Override that interval with a positive number of seconds.

```sh
devo prompt --verify --cell-timeout-secs 600 "Build the project and check the results."
```

The limit covers one Python cell, including its awaited work. Plain
`devo prompt` has no cell limit unless you supply the option. Devo returns
partial output and a warning to the model. If the cell is still blocked
three seconds after the interrupt, Devo stops the one-shot Python process.
Only after confirming its exit can Devo create a fresh kernel with the same
workspace, permissions and skills.

After a restart, Python variables and handles are lost. Files and external
effects can survive. Devo reports the restart and never replays the interrupted
code automatically. Use command-specific timeouts for subprocesses and an
external deadline for the whole task.

## Diagnosing failed shell checks

The headless `rlm.shell` result exposes `stdout` just as the Native session
does. The previous `content` field remains available, including in JSON.
Printing the dictionary in Python shows identical output only once.
A command that times out or cannot find an executable can have already
made changes. Devo returns
the original error and recovery guidance without automatically repeating
the command. A bundled Python interpreter may be suitable for checking a
standalone script when Python is missing from the shell path. Project tests
should still use the project's selected interpreter and dependencies.

## Keeping checks out of the workspace

Devo's Python kernel disables automatic bytecode writes. Ordinary imports
in the kernel and its inheriting Python subprocesses leave no new cache
files in the project. Pre-existing caches are not removed. Explicit
compilation and commands run in a separate shell can still write files.

For a precise edit, `edit.select_lines(path, start, end)` captures a 1-based
inclusive range and the file version. Inspect `repr(selection.text)` and
use `await selection.replace(updated_text)` to replace just that range.
The edit refuses a changed file. Select again after reviewing the change.
This check is not a lock against simultaneous writes.
