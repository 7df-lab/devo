import io
import json
import unittest
from unittest.mock import patch
import rlm


class ShellApprovalTests(unittest.IsolatedAsyncioTestCase):
    async def test_shell_prints_one_output_but_serializes_both_compatible_keys(self):
        output = "row one\nrow two\n"
        payload = {"exit": 0, "content": output, "duration_ms": 20, "stdout": output}
        with patch.object(rlm, "host_request", return_value=payload) as host:
            result = await rlm.shell("example")
            host.assert_awaited_once()

        expected = {"exit": 0, "duration_ms": 20, "stdout": output}
        printed = io.StringIO()
        print(result, file=printed)
        self.assertEqual(printed.getvalue(), f"{expected}\n")
        self.assertEqual(repr(result), repr(expected))
        self.assertEqual(dict(result), payload)
        self.assertEqual(json.loads(json.dumps(result)), payload)
        self.assertEqual(result["content"], result["stdout"])
        result["content"] = "separate annotation"
        self.assertEqual(repr(result), repr(dict(result)))

    async def test_shell_keeps_distinct_output_and_single_field_results_visible(self):
        for payload in (
            {"stdout": "actual", "content": "different"},
            {"stdout": "actual"},
            {"content": "legacy"},
            {"content": None, "stdout": None},
        ):
            with self.subTest(payload=payload), patch.object(rlm, "host_request", return_value=payload):
                result = await rlm.shell("example")
                self.assertEqual(result, payload)
                self.assertEqual(repr(result), repr(payload))

    async def test_namespace_and_module_forward_permission_request(self):
        calls = []
        async def host(kind, payload):
            calls.append((kind, payload))
            return {"status": "ok", "stdout": "probe"}
        with patch.object(rlm, "host_request", new=host):
            for helper in [rlm.shell, rlm.rlm.shell]:
                self.assertEqual(await helper(
                    "echo probe", sandbox_permissions="require_escalated",
                    justification="May I run the probe?", timeout_ms=1000, workdir="child",
                ), {"status": "ok", "stdout": "probe"})
        self.assertEqual(calls, [("bash", {
            "command": "echo probe", "sandbox_permissions": "require_escalated",
            "justification": "May I run the probe?", "timeout_ms": 1000, "workdir": "child",
        })] * 2)

    async def test_narrow_grant_and_prefix_are_preserved(self):
        calls = []
        async def host(kind, payload):
            calls.append((kind, payload))
            return {"status": "ok"}
        with patch.object(rlm, "host_request", new=host):
            await rlm.shell("curl example.test", sandbox_permissions="with_additional_permissions",
                additional_permissions={"network": {"enabled": True}}, prefix_rule=["curl"])
        self.assertEqual(calls, [("bash", {"command": "curl example.test",
            "sandbox_permissions": "with_additional_permissions",
            "additional_permissions": {"network": {"enabled": True}}, "prefix_rule": ["curl"]})])

    async def test_denial_propagates_without_retrying_locally(self):
        calls = []
        async def host(kind, payload):
            calls.append(kind)
            raise RuntimeError("declined by user")
        with patch.object(rlm, "host_request", new=host):
            with self.assertRaisesRegex(RuntimeError, "declined by user"):
                await rlm.shell("echo probe", sandbox_permissions="require_escalated")
        self.assertEqual(calls, ["bash"])

    async def test_timeout_preserves_output_and_explains_recovery_without_retry(self):
        failure = "command timed out after 3ms\npartial output"
        with patch.object(rlm, "host_request", side_effect=RuntimeError(failure)) as host:
            with self.assertRaises(RuntimeError) as caught:
                await rlm.shell("slow", timeout_ms=3)
            host.assert_awaited_once_with("bash", {
                "command": "slow", "sandbox_permissions": "use_default", "timeout_ms": 3,
            })
        self.assertTrue(str(caught.exception).startswith(failure))
        self.assertIn("Check partial changes", str(caught.exception))
        self.assertIn("timeout_ms", str(caught.exception))

    async def test_missing_commands_explain_partial_execution_without_changing_path(self):
        for name in ("python3", "missing-tool"):
            error = f"exit code 127\n[stderr]\nbash: {name}: command not found"
            with patch.object(rlm, "host_request", side_effect=RuntimeError(error)) as host:
                with self.assertRaises(RuntimeError) as caught:
                    await rlm.shell(f"build && {name} verify")
                host.assert_awaited_once()
            message = str(caught.exception)
            self.assertTrue(message.startswith(error))
            self.assertIn("temporary artifacts", message)
            self.assertEqual("sys.executable" in message, name == "python3")

    async def test_empty_command_never_calls_host(self):
        async def host(kind, payload):
            self.fail("invalid command reached the host")
        with patch.object(rlm, "host_request", new=host):
            with self.assertRaises(ValueError):
                await rlm.shell(" ")
