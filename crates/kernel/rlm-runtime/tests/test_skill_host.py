from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import AsyncMock, patch

import rlm
import rlm.repl as repl
import rlm.skill as skill


class SkillHostTests(unittest.IsolatedAsyncioTestCase):
    def test_plain_import_exposes_skills_without_site_packages(self):
        # Other tests import submodules, so check discovery in a clean interpreter.
        source = Path(__file__).resolve().parents[1] / "src"
        probe = """
import sys
sys.path.insert(0, sys.argv[1])
import rlm
assert "skill" in dir(rlm) and "skill" in dir(rlm.rlm)
assert "skill" in rlm.__all__
catalog = rlm.skill
assert rlm.rlm.skill is catalog
import rlm.skill as explicit
assert explicit is catalog
assert "tyro" not in sys.modules and "mcp" not in sys.modules
"""
        subprocess.run([sys.executable, "-I", "-S", "-B", "-c", probe, str(source)], check=True)

    async def test_live_catalog_uses_the_host(self):
        record = {"name": "notes", "path": "notes/SKILL.md", "enabled": True}
        host = AsyncMock(return_value={"status": "ok", "result": {"skills": [record]}})
        with patch.object(repl, "host_request", host):
            self.assertEqual(await skill.list_skills(), [record])
        host.assert_awaited_once_with({"type": "skill.list"})

    async def test_read_passes_the_exact_catalog_path(self):
        entry = {"name": "notes", "path": "notes/SKILL.md", "content": "# Notes"}
        host = AsyncMock(return_value={"status": "ok", "result": entry})
        with patch.object(repl, "host_request", host):
            self.assertEqual(await skill.read_skill("notes", path=entry["path"]), entry)
        host.assert_awaited_once_with(
            {"type": "skill.read", "name": "notes", "path": "notes/SKILL.md"}
        )

    async def test_instructions_returns_exact_text_using_the_same_selector(self):
        content = "# Notes\n\n  Keep formatting.\n"
        entry = {"name": "notes", "path": "notes/SKILL.md", "content": content}
        for api, path in [(rlm, None), (rlm.rlm, entry["path"])]:
            with self.subTest(path=path):
                host = AsyncMock(return_value={"status": "ok", "result": entry})
                with patch.object(repl, "host_request", host):
                    text = await api.skill.instructions("notes", path=path)
                self.assertEqual(text, content)
                self.assertEqual(text[:7], "# Notes")
                host.assert_awaited_once_with({"type": "skill.read", "name": "notes", "path": path})

    async def test_instructions_preserves_validation_and_host_denials(self):
        host = AsyncMock(return_value={"status": "error", "error": "skill disabled"})
        with patch.object(repl, "host_request", host):
            with self.assertRaises(ValueError):
                await skill.instructions(" ")
            host.assert_not_awaited()
            with self.assertRaisesRegex(RuntimeError, "skill disabled"):
                await skill.instructions("notes")
        host.assert_awaited_once_with({"type": "skill.read", "name": "notes", "path": None})

    async def test_instructions_rejects_malformed_content(self):
        for result in [None, {}, {"content": 1}, {"content": ["Notes"]}]:
            with self.subTest(result=result), patch.object(
                repl, "host_request", return_value={"status": "ok", "result": result}
            ):
                with self.assertRaisesRegex(RuntimeError, "skill instructions"):
                    await skill.instructions("notes")
