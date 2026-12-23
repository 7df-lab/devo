# Coordinating Devo subagents

Every coordinator can reach its own direct children, its siblings and its parent.
For example, if a root assigns work to `build` and `review`, each can create a
child named `checks`. A message from `build` to its child `checks` stays in the
`build` branch. To reach the other branch, message the sibling `review` and ask
it to relay the request.

Start independent assignments before collecting either result. The worker name
can be the second argument or a `name=` keyword. Model and reasoning overrides
are keyword-only.

```python
review = await rlm.spawn("Review the change for edge cases.", name="reviewer")
checks = await rlm.spawn("Run the affected tests.", "checks")
results = await rlm.collect([review, checks], timeout_ms=30000)
```

Follow-ups sent during startup wait behind the original assignment. A
blocking startup hook or an early close cancels the pending inputs. Check the
worker status before relying on a result.

## Choose a recipient

The following example runs in a Devo Python session with a direct child named
`checks`. Using the ID from the roster avoids confusion when different branches
reuse a nickname.

```python
import agent_message
import agent_observe

roster = await agent_observe.list_agents()
worker = next(
    member for member in roster["agents"]
    if member["relationship"] == "child" and member["sessionName"] == "checks"
)
receipt = await agent_message.send(
    "Include the failing test and reproduction steps.",
    receiver_role="child",
    receiver_name=worker["sessionId"],
)
```

- A name belongs to one child per parent. If two concurrent spawns request the
  same name, one gets an error. Inspect `await rlm.list_subagents()` before
  retrying to avoid duplicating work. Retained workers keep their addresses
  after a restart, including workers of nested coordinators.
- Observation and messaging prefer an exact session ID, then an exact name or
  path. A unique suffix can also identify a worker. With `reviewer` and
  `code-reviewer`, the name `reviewer` selects the first worker. The suffix
  `viewer` is ambiguous and the server rejects it. If a nickname also identifies
  another child's full path, use the session ID for messaging, collecting,
  waiting or closing.
- A broadcast with `await agent_message.send("all", message)` excludes the
  sender. Check each receipt for an error. A queued receipt confirms admission.
  A busy worker may process the message later.
- Use `await rlm.collect("checks", timeout_ms=10000)` for a direct child's
  result. Inspect each returned result's `settled`, `status` and
  `requires_resume` before accepting it. After a restart, a saved turn may
  still need a decision to resume or discard it. Retrying a queued message
  leaves that decision pending.
