"""Inspect Devo's live skill catalog and run Python skill CLI entry points."""

from __future__ import annotations

import asyncio
import inspect
import sys
from pathlib import Path
from typing import Any, Callable

from . import host_request


async def list_skills() -> list[dict[str, Any]]:
    """List skill metadata in the current Devo workspace, including enablement."""
    result = await host_request("skill.list")
    skills = result.get("skills")
    if not isinstance(skills, list):
        raise RuntimeError("The host returned an invalid Devo skill catalog")
    return skills


async def read_skill(name: str, *, path: str | None = None) -> dict[str, Any]:
    """Read an enabled skill's name, path and content. Supply its catalog path if names collide."""
    if not isinstance(name, str) or not name.strip():
        raise ValueError("name must be a non-empty string")
    return await host_request("skill.read", {"name": name, "path": path})


async def instructions(name: str, *, path: str | None = None) -> str:
    """Return the enabled skill's unmodified instruction text through the host catalog."""
    entry = await read_skill(name, path=path)
    if not isinstance(entry, dict) or not isinstance(entry.get("content"), str):
        raise RuntimeError("The host returned invalid skill instructions")
    return entry["content"]


async def run_cli(func: Callable[..., Any], prog: str | None = None) -> None:
    """Parse CLI arguments for a skill function and print a non-None result."""
    import tyro

    result = tyro.cli(func, prog=prog)
    if inspect.isawaitable(result):
        result = await result
    if result is not None:
        print(result)


def cli() -> None:
    """Run `<skill>.run` for a console script named exactly after the skill import."""
    prog = Path(sys.argv[0]).stem
    try:
        module = __import__(prog)
    except ImportError as exc:
        raise RuntimeError(
            f"Could not import Python skill module {prog!r}. "
            "The console-script name must match the skill import name exactly; "
            "use underscores instead of dashes."
        ) from exc
    run = getattr(module, "run", None)
    if not callable(run):
        raise RuntimeError(f"{prog} does not expose a callable run()")
    asyncio.run(run_cli(run, prog=prog))
