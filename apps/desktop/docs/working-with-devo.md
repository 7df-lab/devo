# Desktop and terminal workflows

## Local customizations

Open Customize on the local server. Commands, subagent presets and skill
plugins are stored under the active Devo home. They are available across
local projects. Use the Skills settings to enable or disable individual
entries. When two skills have the same name, rename or remove one of them.
Disabling one copy leaves the name ambiguous.

| Control | What it does | How to use it |
| --- | --- | --- |
| Commands | Saves reusable instructions as a personal skill | Create `release-notes` and enter `$command-release-notes` followed by the task. |
| Subagents | Saves instructions for a worker and the steps for delegating and collecting its result | Choose the preset in the agent selector or explicitly invoke `$delegate-review` for a preset named `review`. The model needs the Python kernel and worker tools. |
| Plugins | Imports a trusted local skill folder or a folder with `skills/<name>/SKILL.md` children | Review the folder and skill names and confirm the installation. Supported resources are `references`, `assets` and `scripts`. Hooks and environment settings are managed separately. |
| Hooks | Adds a confirmed command to the selected event in the local configuration | Select the event and shell, check the command and restart the server for changes to take effect. Only run trusted commands. |

Desktop lists these skills in `/skills`. The terminal supports `/skills` and
`/skill:<name> <request>`. Both clients include the
[Word, PowerPoint and Excel skills](../../../docs/office.md) by default.
Use **Reload Models and Skills** in the Desktop command palette to refresh
the catalogs after external changes.

## Conversation controls

**Undo Last Turn** opens a branch before the last user turn and copies the
prompt text into the new draft. It leaves the original history and project
files intact. **Redo** returns to the original conversation until a new turn
starts in the branch. This shortcut is local to the running app. Use the
original session in the sidebar to return after a restart. Transcript
shortcuts leave normal text editing and IME composition alone.

Use **Compact Conversation** or `/compact` in an existing chat to request a
server summary. The context display uses the latest reported usage. A
breakdown for an older snapshot can differ from the live count.

Use `/goal` for the current objective, `/goal <text>` to set one and
`/goal pause`, `/goal resume` or `/goal clear` to manage it. The goal
uses the active session and the selected model.

## Organizing work

Pin or rename entries from the sidebar. Manual ordering supports the
keyboard, menu actions and dragging. Archived chats can be restored from
the archive. Creating a Git worktree writes a separate working directory.
The Automations inbox can filter scheduled and paused automations, unread
items and individual run states.
