# Python Skills in Devo

## User and workspace skills

Put the Python entry point in `scripts/` and call it explicitly from `SKILL.md`, for example `python <skill-dir>/scripts/word_count.py "some text"`. Resolve the path from the actual skill base directory. For third-party dependencies, document a reproducible command using a dedicated environment or the project's dependency manager. Test the exact command from outside the skill directory so the workflow works from a normal Devo session.

Automatic Python kernel bindings are reserved for enabled system skills shipped with Devo. A personal, workspace, or plugin skill with `pyproject.toml` and `src/` is still discovered as instructions. Keep user packages out of the managed `<DEVO_HOME>/skills/.system/` directory.

## Bundled kernel bindings

For changes to Devo itself, place the package in `crates/skills/assets/bundled/<name>/`. See `crates/skills/README.md` in the Devo source tree for the release packaging contract. The host selects enabled system skills from the catalog at turn boundaries and imports the exact package at `src/<module>/__init__.py`. The module name is the skill name with hyphens replaced by underscores and must be a valid Python identifier. For `word-count`, the path is `src/word_count/__init__.py`.

Keep import-time code free of side effects. Devo's wrapper calls `run()` when you use `await word_count(...)`. `run()` can be synchronous or asynchronous. Use typed parameters and a docstring so the agent can inspect the interface.

```python
from collections import Counter


def run(text: str, top: int = 5) -> list[tuple[str, int]]:
    """Count words and return the most frequent ones."""
    return Counter(text.lower().split()).most_common(top)
```

After the kernel binds this example, `await word_count("a b a", top=1)` returns `[("a", 2)]`. Add `pyproject.toml` if the package also needs standalone build metadata. Discovery does not perform an editable install, install dependencies, or create a shell command from `[project.scripts]`. Keep any required third-party packages in the release runtime's dependency lock as well as the development environment.

Test the package logic independently, then verify the binding and sample result in a rebuilt Devo runtime with the bundled skill enabled. On import failure, the binding is absent and the kernel records the failure in `_devo_<module>_import_error`.
