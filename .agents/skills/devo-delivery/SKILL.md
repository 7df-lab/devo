---
name: devo-delivery
description: Structured delivery for nontrivial devo features, behavior changes, UX improvements, and high-risk engineering work. Do not use for simple, localized changes. Respect requests limited to discussion, planning, investigation or review.
---

# devo delivery

Follow the user's explicit language preference for conversation and progress updates. Otherwise use the primary natural language of their latest message. Write code, docs, skills and other project artifacts in English. Preserve localized content and user data.
The lead owns the outcome. Briefly state the intended change and how to check it, then keep moving without routine sign-offs. Update the criteria when the user steers the work and recheck the affected paths.

## When to use this skill

Use this workflow for work that needs design across multiple parts of devo, changes user-visible behavior, has meaningful risk, or needs coordinated implementation and independent verification.

Handle simple, localized tasks directly without invoking this workflow. Examples include a typo or wording fix, a small documentation addition, a catalog or preset entry, and an obvious one-file correction with a clear expected result. Make the change, do a proportionate check when useful, and report it. Do not require journey analysis, delegation, regression planning, or a full delivery record for these tasks.

If a small-looking change reveals broader behavior or risk while investigating, switch to this workflow for the remaining work.

## Design from the user journey

1. Record the branch, HEAD and `git status --short --untracked-files=all`. Read applicable `AGENTS.md` files and neighboring implementations. Identify pre-existing edits and preserve them.
2. Turn the original request into observable checks. Record the starting state, action, expected result and evidence needed. Cover the main path, likely failure or interruption and adjacent behavior at risk. Reproduce defects. For performance work, measure a comparable baseline.
3. Trace the entry point through state ownership and persistence. Choose the smallest coherent, reversible design consistent with the existing product. Walk through the interaction. Check timely feedback, clear recovery, retained input and context, and unnecessary steps.

Keep criteria, decisions and evidence in the task context. For longer work, update open issues and next steps at handoffs. Recheck the workspace on resume and discard stale evidence. Small changes need no process documents in the repository.

## Assign work by risk

The lead may design, implement and test directly. Divide work by independently deliverable outcomes. One person can own several stages, and several people can examine one outcome.

| Need | Assignment |
| --- | --- |
| Interaction or default behavior requires judgment | Ask `devo_journey` for a realistic journey and counterexamples, then have them try the candidate. |
| Changes can proceed independently | Give each `devo_engineer` an outcome, interface constraints and exclusive write scope, including tests and repairs. The lead integrates shared boundaries. |
| Behavior changes or high-risk work | Assign a `devo_verifier` who did not implement the change. Provide the original request and constraints first so they can derive independent probes. Then provide the integrated candidate, paths and baseline for hands-on verification. |
| Benchmark or evaluation work | Assign `devo_benchmark_integrity` independently of the product and runner authors. Freeze the sample and scoring rules first. Have the reviewer inspect isolation, product changes, an unrelated counterexample and all attempts before accepting a score. |

Roles live in `.codex/agents/` at the repository root. If named agents are unavailable, read the corresponding TOML and pass its `developer_instructions` with the assignment to a generic agent. Specify checks, write boundaries and evidence to return. Parallelize independent work and avoid concurrent writes to the same files. Delegates work only on their assignments. If delegation is unavailable, review the integrated diff and run independent probes yourself. Disclose the lack of a separate reviewer. Handle trivial low-risk changes directly.

## Build, test and repair

- Prefer a regression test that fails on the old behavior. Implement the full path and update relevant documentation. Use the [verification guide](references/verification.md) to select focused checks, then test neighboring behavior and the real entry point.
- After integration, record each criterion, command or steps, expected and observed results, and status as passed, failed or unverified. Confirm the test count, platform and build identity. Distinguish code review, automated tests and hands-on observations.
- For a failed check, revisit design if the journey was misunderstood. Route defects to the owner and strengthen weak evidence. Preserve the counterexample. Rerun the original failure, neighboring regressions and affected independent checks after each repair. Never weaken acceptance criteria or hide failures behind retries.
- For repeated failures, change hypotheses and isolate pre-existing, environmental and newly introduced problems. Keep progressing on everything authorized. Interrupt the user only for an essential decision, permission or external dependency that cannot be resolved independently. Explain the impact and minimum needed. Do not push, publish or take destructive actions without authorization.
- Review the final diff and new files for unrelated changes. Claim completion only when required checks pass and material issues are resolved. Report user-visible results, concise evidence, assumptions and outstanding risks. During work, share meaningful progress and decisions without asking the user to coordinate the team.
