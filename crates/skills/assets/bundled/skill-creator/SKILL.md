---
name: skill-creator
description: Write, revise, or validate a Devo skill. Use when asked to turn a workflow, script, or prompt into a reusable skill, or to author a SKILL.md package.
---

# Skill Creator

Write a package that gives Devo enough information to select the right workflow and carry it out. Devo discovers skill metadata first and reads the full instructions when the skill applies.

## Write the package

1. Identify the requests that should trigger the skill and the decisions the instructions need to guide. Preserve the user's requested scope and leave routine decisions to the agent.
2. Create a directory with a `SKILL.md`. Add `scripts/` for reusable code, `references/` for details needed in specific situations, or `assets/` for files used in the output. Link to each resource from the instructions where it is needed. Resolve these paths relative to the directory containing `SKILL.md`.
3. Keep `SKILL.md` focused on the workflow, decision points, and actual prerequisites. Test any bundled script with representative input, and check that every referenced file exists.

Use Markdown instructions with explicitly invoked scripts for user and workspace skills. For a skill that ships with Devo and needs a Python kernel binding, read [the Python skill contract](references/python-skills.md).

## Frontmatter

Write UTF-8 without a byte order mark. Put YAML frontmatter at the beginning of the file, followed by Markdown instructions.

```markdown
---
name: my-skill
description: Describe the capability and the requests that should trigger it.
---

# My Skill

Instructions for completing the task.
```

Use the [Agent Skills specification](https://agentskills.io/specification) for portable packages. Match the directory name to `name`. Use 1–64 lowercase ASCII letters, digits, or hyphens, with no leading, trailing, or consecutive hyphens. Keep `description` nonempty and at most 1024 characters. Devo's loader may infer missing metadata, so seeing a skill in the catalog alone does not validate its package format.

Devo supports explicit-only invocation through `agents/openai.yaml` when requested. Skill metadata does not grant tool permissions.

```yaml
policy:
  allow_implicit_invocation: false
```

## Validate and install

Check the frontmatter and resource paths. Try the workflow against a realistic request and verify the output or side effects it promises. For a draft, provide the package and verification result. To place it in a Devo discovery root and verify it in the runtime, follow the skill installation instructions in `extension-setup`.
