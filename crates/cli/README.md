# devo-cli

`devo-cli` is the binary entry point for Devo. It wires together the core,
provider, TUI, server, safety, MCP, and task crates behind the `devo` command.

Running `devo` with no subcommand starts the interactive agent UI. The crate
also owns the top-level command dispatch for session resume,
single-prompt execution, MCP servers, skills, upgrades, and the hidden runtime server
entry point.

The process is started through `devo_arg0::run_as`, which lets the same binary
serve both the normal CLI and alias-based helper entry points such as
`devo-server`.

## Usage

```sh
devo                         # start the interactive agent UI
devo resume <session-id>     # resume a saved session
devo prompt "Explain this"   # run one non-interactive prompt
devo prompt --verify "Update the parser and test it"  # review tool work once
devo mcp list                # list user MCP servers
devo skill list --local       # list skills installed under .devo/skills
devo upgrade                 # install the latest released version
devo uninstall --keep-config # remove the installation and preserve user settings
```

Use [verification mode](../../docs/prompt-verification.md) when an unattended
task needs a final check of the actual output. The same model inspects the
workspace without seeing its draft. This costs extra model requests and
tool calls. Verified prompts request interruption of a Python cell after
180 seconds. Set `--cell-timeout-secs` to adjust the interval or enable
it for a plain prompt.

First-run provider setup opens automatically. Use `/login` to connect another
provider and `/model` to choose a model.

See [MCP servers and skills](../../docs/cli-extensions.md) for installation,
scope selection and removal examples.
