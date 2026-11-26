import unittest
from unittest.mock import AsyncMock, patch

import rlm.repl as repl
import rlm.skill as skill


class SkillHostTests(unittest.IsolatedAsyncioTestCase):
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
