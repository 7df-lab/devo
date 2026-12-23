"""End-to-end tests of the same package bindings used by the Devo kernel."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import warnings
from zipfile import ZipFile

from docx import Document
from openpyxl import Workbook, load_workbook
from openpyxl.worksheet.formula import ArrayFormula
from pptx import Presentation
from rlm._skill_bootstrap import sync_skills


BUNDLED = Path(__file__).resolve().parents[1] / "assets" / "bundled"


def manifest(root):
    return [{
        "module": name,
        "skill_path": str(root / name / "SKILL.md"),
        "package_dir": str(root / name / "src" / name),
    } for name in ("word", "powerpoint", "excel")]


class OfficeTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(prefix="Devo Office ")
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        # Windows' event loop connects a local socket pair during construction.
        self.loop = asyncio.new_event_loop()
        self.addCleanup(self.loop.close)
        offline = patch.object(socket.socket, "connect", side_effect=AssertionError("Network use"))
        offline.start()
        self.addCleanup(offline.stop)
        namespace = {}
        self.assertEqual(sync_skills(namespace, manifest(BUNDLED)), ["excel", "powerpoint", "word"])
        self.addCleanup(sync_skills, namespace, [])
        self.word = namespace["word"]
        self.powerpoint = namespace["powerpoint"]
        self.excel = namespace["excel"]

    def test_excel_warns_on_text_in_arithmetic_without_rewriting(self):
        formula = self.excel.Formula
        label = "O'Brien Station"
        consumer = "= 10 / 'O''Brien Station'!$C$1"
        with self.assertWarnsRegex(RuntimeWarning, r"Rates!A1.*O'Brien Station!C1"):
            book = self.excel.create(self.folder / "rates.xlsx", sheets={
                "Rates": [[formula(consumer)]],
                label: [[2, None, formula('=IF(A1 > 0, A1, "")')]],
            })
        self.assertEqual(self.excel.read(book)["sheets"]["Rates"]["rows"], [[consumer]])
        with self.assertWarnsRegex(RuntimeWarning, r"Rates!F7.*Rates!D9"):
            revised = self.excel.edit(book, self.folder / "updated.xlsx", changes={"Rates": {
                "F7": formula("=($D9 + 2) / 4"), "D9": formula('=IFERROR(1/B1,"")'),
            }})
        self.assertEqual(self.excel.inspect_range(revised, "Rates", "F7")["F7"]["value"],
                         "=($D9 + 2) / 4")

    def test_excel_checks_only_the_unprotected_branch(self):
        cases = ('=IF(A1="",A1+3,0)', '=IF(A1<>"" ,0, 2*A1)', '=IFERROR(1/0, A1-1)')
        for index, expr in enumerate(cases):
            with self.subTest(expr), self.assertWarnsRegex(RuntimeWarning, "Seeds!B1"):
                self.excel.create(self.folder / f"seeds-{index}.xlsx", sheets={"Seeds": [[
                    self.excel.Formula('=""'), self.excel.Formula(expr),
                ]]})

    def test_excel_ignores_unrelated_text_and_guarded_arithmetic(self):
        with warnings.catch_warnings():
            warnings.simplefilter("error", RuntimeWarning)
            self.excel.create(self.folder / "materials.xlsx", sheets={"Parts": [
                [self.excel.Formula(expr) for expr in (
                    '=IF(B2="","",B2)', '=IF(B2="",0,B2)', '=B1*3', '=SUM(A1:B1)',
                    '=A1', '=IFERROR(A1/3,0)', '=IF(A1="","",A1+1)', '=N(A1)+7',
                    '="A1-2"', '=LEN(IF(B2="","",B2))', '=J1*5', '=SUM(A1)+1',
                    '=IF(""=A1,0,A1/2)', '=IF(A1<>"",A1-3,0)', '=IFERROR(A1+1,"")',
                )]
            ]})

    def test_word_round_trip_with_unicode_table_and_lists(self):
        original = self.word.create(
            self.folder / "report.docx", title="Review — Δ",
            paragraphs=["Draft & scope"],
            sections=[{"heading": "Owner", "bullets": ["Ari"]}],
            table=[["State", "Owner"], ["Draft", "Ari"]],
        )
        snapshot = original.read_bytes()
        updated = self.word.edit(original, self.folder / "new.docx", replacements={"Draft": "Final"})
        self.assertEqual(original.read_bytes(), snapshot)
        self.assertEqual(self.loop.run_until_complete(self.word(updated)), {
            "paragraphs": ["Review — Δ", "Final & scope", "Owner", "Ari"],
            "tables": [[["State", "Owner"], ["Final", "Ari"]]],
            "headers": [], "footers": [],
        })
        self.assertEqual(Document(updated).paragraphs[-1].style.name, "List Bullet")

    def test_run_spanning_word_edit_preserves_formatting_and_unrelated_parts(self):
        original = self.folder / "source.docx"
        document = Document()
        paragraph = document.add_paragraph()
        paragraph.add_run("Pre old").bold = True
        paragraph.add_run(" value post").italic = True
        document.sections[0].header.paragraphs[0].text = "old value"
        document.save(original)
        output = self.word.edit(original, self.folder / "out.docx", replacements={"old value": "new"})
        revised = Document(output)
        self.assertEqual([(r.text, r.bold, r.italic) for r in revised.paragraphs[0].runs],
                         [("Pre new", True, None), (" post", None, True)])
        self.assertEqual(self.word.read(output)["headers"], ["new"])
        with ZipFile(original) as before, ZipFile(output) as after:
            self.assertEqual(before.namelist(), after.namelist())
            for name in before.namelist():
                if name not in ("word/document.xml", "word/header1.xml"):
                    self.assertEqual(before.read(name), after.read(name))

    def test_powerpoint_round_trip_and_notes(self):
        original = self.powerpoint.create(self.folder / "pilot.pptx", slides=[
            {"title": "A pilot", "body": "Old date", "notes": "Explain the Old date"},
            {"title": "Goals", "bullets": ["One", "Two"]},
        ])
        snapshot = original.read_bytes()
        updated = self.powerpoint.edit(
            original, self.folder / "planned.pptx", replacements={"Old date": "New date"},
        )
        self.assertEqual(original.read_bytes(), snapshot)
        self.assertEqual(self.powerpoint.read(updated), {"slides": [
            {"number": 1, "text": ["A pilot", "New date"], "notes": "Explain the New date"},
            {"number": 2, "text": ["Goals", "•  One\n•  Two"], "notes": ""},
        ]})
        deck = Presentation(updated)
        self.assertAlmostEqual(deck.slide_width / deck.slide_height, 16 / 9, places=5)
        self.assertEqual(deck.slides[1].shapes.title.text, "Goals")

    def test_excel_round_trip_types_styles_and_literal_formulas(self):
        original = self.excel.create(self.folder / "cost.xlsx", sheets={
            "Cost": [["Item", "Units", "Total"], ["Paper", 3, self.excel.Formula("=B2*4")]],
            "Input": [["=1+1", "#REF!", True]],
        })
        snapshot = original.read_bytes()
        updated = self.excel.edit(original, self.folder / "done.xlsx", changes={"Cost": {"b2": 4}})
        self.assertEqual(original.read_bytes(), snapshot)
        self.assertEqual(self.excel.read(updated), {"sheets": {
            "Cost": {"rows": [["Item", "Units", "Total"], ["Paper", 4, "=B2*4"]], "truncated": False},
            "Input": {"rows": [["=1+1", "#REF!", True]], "truncated": False},
        }})
        self.assertEqual(self.excel.read(updated, max_rows=1, max_columns=2)["sheets"]["Cost"],
                         {"rows": [["Item", "Units"]], "truncated": True})
        book = load_workbook(updated)
        self.addCleanup(book.close)
        self.assertEqual([cell.data_type for cell in book["Input"][1]], ["s", "s", "b"])
        self.assertEqual(book["Cost"]["C2"].data_type, "f")
        self.assertTrue(book["Cost"]["A1"].font.bold)
        self.assertEqual(book["Cost"].freeze_panes, "A2")

    def test_range_reports_literal_and_formula_types_without_recalculating(self):
        source = self.folder / "inventory.xlsx"
        book = Workbook()
        sheet = book.create_sheet("Stock review")
        sheet["D8"] = 0.125
        sheet["D8"].number_format = "0.0%"
        sheet["E8"] = "=D8*8"
        sheet["E8"].number_format = "0.00"
        sheet["F8"] = "=D8*8"
        sheet["F8"].data_type = "s"
        sheet["D9"] = datetime(2026, 3, 7)
        sheet["D9"].number_format = "yyyy-mm-dd"
        sheet["E9"] = False
        sheet["F9"] = ArrayFormula("F9", "=SUM(D8:E8)")
        book.save(source)
        before = source.read_bytes()
        self.assertEqual(self.excel.inspect_range(source, "Stock review", "$d$8:f9"), {
            "D8": {"value": 0.125, "type": "n", "number_format": "0.0%"},
            "E8": {"value": "=D8*8", "type": "f", "number_format": "0.00"},
            "F8": {"value": "=D8*8", "type": "s", "number_format": "General"},
            "D9": {"value": datetime(2026, 3, 7), "type": "d", "number_format": "yyyy-mm-dd"},
            "E9": {"value": False, "type": "b", "number_format": "General"},
            "F9": {"value": "=SUM(D8:E8)", "type": "f", "number_format": "General"},
        })
        self.assertEqual(source.read_bytes(), before)

    def test_range_includes_missing_and_styled_blanks_beyond_the_used_area(self):
        source = self.folder / "sparse.xlsx"
        book = Workbook()
        book.active["G30"].number_format = "0.00"
        book.save(source)
        blank = {"value": None, "type": "blank", "number_format": "General"}
        self.assertEqual(self.excel.inspect_range(source, "Sheet", "G29:G31"), {
            "G29": blank,
            "G30": {"value": None, "type": "blank", "number_format": "0.00"},
            "G31": blank,
        })
        self.assertEqual(self.excel.inspect_range(source, "Sheet", "XFD1048576"),
                         {"XFD1048576": blank})
        self.assertEqual(len(self.excel.inspect_range(source, "Sheet", "B1:F100")), 500)

    def test_range_rejects_invalid_or_oversized_coordinates_before_file_access(self):
        missing = self.folder / "absent.xlsx"
        for bounds in [None, 12, "", "D", "E:E", "1:9", "XFE2", "B1048577", "D0", "B1:",
                       "B3:A4", "E8:E7", "A1:A501", "A1:XFD1048576", "B1,B2", "Sheet!B1"]:
            with self.subTest(bounds=bounds), self.assertRaises(ValueError):
                self.excel.inspect_range(missing, "Sheet", bounds)

    def test_range_reuses_workbook_validation_and_requires_an_existing_sheet(self):
        source = self.excel.create(self.folder / "checked.xlsx", sheets={"Shelf": [[1]]})
        with self.assertRaisesRegex(ValueError, "sheet"):
            self.excel.inspect_range(source, "Missing", "A1")
        with ZipFile(source, "a") as archive:
            archive.writestr("xl/vbaProject.bin", b"inert test marker")
        with self.assertRaisesRegex(ValueError, "Macros"):
            self.excel.inspect_range(source, "Shelf", "A1")

    def test_failed_excel_edits_leave_no_destination(self):
        book = Workbook()
        book.active.merge_cells("A1:B1")
        book.create_sheet("Protected").protection.sheet = True
        source = self.folder / "sheet.xlsx"
        destination = self.folder / "edit.xlsx"
        book.save(source)
        snapshot = source.read_bytes()
        for sheet, cell in [("Sheet", "B1"), ("Missing", "A1"), ("Sheet", "XFE1"),
                            ("Sheet", "A0"), ("Protected", "A1")]:
            with self.subTest(sheet=sheet, cell=cell), self.assertRaises(ValueError):
                self.excel.edit(source, destination, changes={sheet: {cell: "changed"}})
            self.assertFalse(destination.exists())
            self.assertEqual(source.read_bytes(), snapshot)

    def test_no_clobber_including_competing_writers(self):
        path = self.folder / "same.docx"
        def create(title):
            try:
                self.word.create(path, title=title)
                return title
            except FileExistsError:
                return None
        with ThreadPoolExecutor(max_workers=2) as pool:
            winners = [value for value in pool.map(create, ["A", "B"]) if value]
        self.assertEqual(len(winners), 1)
        self.assertEqual(self.word.read(path)["paragraphs"], winners)
        before = path.read_bytes()
        with self.assertRaises(FileExistsError):
            self.word.edit(path, path, replacements={winners[0]: "changed"})
        with self.assertRaises(ValueError):
            self.word.edit(path, self.folder / "missing.docx", replacements={"absent": "x"})
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(list(self.folder.iterdir()), [path])

    def test_reject_invalid_or_hostile_packages(self):
        original = self.word.create(self.folder / "safe.docx", title="Safe")
        invalid = self.folder / "invalid.docx"
        invalid.write_bytes(b"not a ZIP")
        with self.assertRaises(ValueError):
            self.word.read(invalid)
        for part, value in [
            ("../other", b"traversal"),
            ("word/vbaProject.bin", b"macro"),
            ("extra.xml", b'<!DOCTYPE x [<!ENTITY y "entity">]><x>&y;</x>'),
        ]:
            invalid.write_bytes(original.read_bytes())
            with ZipFile(invalid, "a") as archive:
                archive.writestr(part, value)
            with self.subTest(part=part), self.assertRaises(ValueError):
                self.word.read(invalid)
        with self.assertRaises(ValueError):
            self.word.create(self.folder / "legacy.doc", title="Title")


if __name__ == "__main__":
    unittest.main()
