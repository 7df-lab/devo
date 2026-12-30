---
name: plan
description: Draft or revise an implementation plan for review before making changes. Use when the user asks for a proposal or explicitly wants planning only. For progress during implementation use rlm.update_plan instead.
---

# Plan

Treat the task in this request as the subject of a proposal, even if it is phrased as an instruction to implement. If the task is missing and cannot be inferred from the conversation, ask what to plan.

- Inspect relevant files, interfaces, tests and existing changes first. Use non-mutating checks. Leave files, settings and external systems untouched. Do not delegate implementation or change the execution checklist.
- Resolve questions from available evidence. Ask only about decisions that materially affect the outcome and cannot be inferred. Use `await rlm.request_user_input([...])` when a choice between concrete alternatives would help. Explain the tradeoff and recommend a default.
- Present a concise Markdown proposal. Describe the desired behavior, the approach and the checks that will demonstrate success. Include affected interfaces, compatibility, failure cases and rollout steps when relevant. Make assumptions and unresolved decisions explicit.
- Stop after the proposal. When the user asks for revisions, return the updated proposal in full. A later explicit request to implement is a separate task and follows normal execution and permission rules.
