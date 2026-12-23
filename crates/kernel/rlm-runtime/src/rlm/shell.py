"""Shell execution through the host approval pipeline."""

from __future__ import annotations

from reprlib import recursive_repr
from typing import Any


class _ShellResult(dict[str, Any]):
    """Keep the CLI's content alias available without echoing stdout twice."""

    @recursive_repr(fillvalue="{...}")
    def __repr__(self) -> str:
        stdout = self.get("stdout")
        if isinstance(stdout, str) and stdout == self.get("content"):
            return repr({key: value for key, value in self.items() if key != "content"})
        return super().__repr__()


async def shell(
    command: str,
    *,
    sandbox_permissions: str = "use_default",
    justification: str | None = None,
    additional_permissions: dict[str, Any] | None = None,
    prefix_rule: list[str] | None = None,
    timeout_ms: int | None = None,
    workdir: str | None = None,
) -> dict[str, Any]:
    """Run a host shell command after authorization, returning its structured result.

    Use with_additional_permissions for narrow grants, or require_escalated for
    an approved unsandboxed command. A denial raises RuntimeError. For a live
    handle with background execution, use bash(), which also runs on the host.
    workdir is resolved by the host relative to the session workspace; omission
    uses that workspace, not the Python process's current directory.
    Printed results show stdout once. The headless content alias remains in
    the mapping and serialized data. A failed command raises RuntimeError.
    """
    if not isinstance(command, str) or not command.strip():
        raise ValueError("command must be a non-empty string")
    from . import host_request

    payload: dict[str, Any] = {
        "command": command,
        "sandbox_permissions": sandbox_permissions,
    }
    for key, value in {
        "justification": justification,
        "additional_permissions": additional_permissions,
        "prefix_rule": prefix_rule,
        "timeout_ms": timeout_ms,
        "workdir": workdir,
    }.items():
        if value is not None:
            payload[key] = value
    try:
        result = await host_request("bash", payload)
        if "content" in result and "stdout" in result:
            return _ShellResult(result)
        return result
    except RuntimeError as error:
        # The host may have terminated a partially completed write. Never replay it.
        message = str(error)
        if message.startswith("command timed out after "):
            hint = (
                "Check partial changes before retrying. For slow work, test a "
                "small sample first and pass a larger finite timeout_ms to rlm.shell "
                "within the available time budget."
            )
        elif message.startswith("exit code 127\n") and "command not found" in message:
            hint = (
                "Earlier commands may have succeeded. Inspect the output directory, "
                "remove only your own temporary artifacts, and retry just the missing check. "
                "Look for a compatible executable in the project environment."
            )
            if any(f"{name}: command not found" in message for name in ("python", "python3")):
                hint += (
                    " For a standalone Python script, check sys.executable in this cell. "
                    "If compatible, pass its quoted absolute path to rlm.shell and report "
                    "the interpreter version used."
                )
        else:
            raise
        raise RuntimeError(f"{message}\n{hint}") from None
