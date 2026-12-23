"""Exercise the installed edit module with temporary, local files."""

from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase

from rlm._skill_bootstrap import sync_skills


class SelectionTests(IsolatedAsyncioTestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "project notes.txt"
        root = Path(__file__).resolve().parents[1] / "assets" / "bundled" / "edit"
        namespace = {}
        sync_skills(namespace, [{
            "module": "edit",
            "skill_path": str(root / "SKILL.md"),
            "package_dir": str(root / "src" / "edit"),
        }])
        self.addCleanup(sync_skills, namespace, [])
        self.edit = namespace["edit"]

    async def test_chooses_one_duplicate_preserving_other_bytes(self):
        self.path.write_bytes("α\r\nrepeat\r\nrepeat\r\nend".encode())
        part = self.edit.select_lines(self.path, 3, 3)
        self.assertEqual(part.text, "repeat\r\n")
        await part.replace("x\r\n")
        self.assertEqual(self.path.read_bytes(), "α\r\nrepeat\r\nx\r\nend".encode())

    async def test_conflict_outside_selection_does_not_overwrite(self):
        self.path.write_bytes(b"title\nred\n")
        part = self.edit.select_lines(self.path, 2, 2)
        self.path.write_bytes(b"other\nred\n")
        with self.assertRaisesRegex(ValueError, "changed"):
            await part.replace("tan\n")
        self.assertEqual(self.path.read_bytes(), b"other\nred\n")

    async def test_unique_match_preserves_line_endings(self):
        self.path.write_bytes(b"old\r\nshort\r\nlast")
        await self.edit.run(str(self.path), "old\nshort", "new\nlonger")
        self.assertEqual(self.path.read_bytes(), b"new\r\nlonger\r\nlast")
        self.path.write_bytes(b"old\nshort\r\nlast")
        await self.edit.run(str(self.path), "short", "longer")
        self.assertEqual(self.path.read_bytes(), b"old\nlonger\r\nlast")

    async def test_encoding_marker_and_open_final_line(self):
        self.path.write_bytes(b"\xef\xbb\xbfone\ntwo")
        part = self.edit.select_lines(self.path, 1, 2)
        self.assertEqual(part.text, "one\ntwo")
        await part.replace("one\nsecond")
        self.assertEqual(self.path.read_bytes(), b"\xef\xbb\xbfone\nsecond")

    async def test_rejects_invalid_selection_and_overlapping_matches(self):
        self.path.write_bytes(b"ababa")
        for start, end in ((0, 1), (1, 2), (2, 1), (True, 1)):
            with self.assertRaises(ValueError):
                self.edit.select_lines(self.path, start, end)
        for old in ("", "aba"):
            with self.assertRaises(ValueError):
                await self.edit.run(str(self.path), old, "edited")
        self.assertEqual(self.path.read_bytes(), b"ababa")
