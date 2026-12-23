"""Create, inspect and revise Word documents in the Devo kernel."""

from pathlib import Path

from rlm import _office


def create(path: str | Path, *, title="", paragraphs=(), sections=(), table=None) -> Path:
    """Create a Word report with optional headings, bullets and a rectangular table."""
    from docx import Document
    from docx.shared import Inches, Pt, RGBColor

    document = Document()
    document.core_properties.title = _office.text(title)
    page = document.sections[0]
    page.left_margin = page.right_margin = Inches(0.9)
    page.top_margin = page.bottom_margin = Inches(0.85)
    for name, size, color in (
        ("Normal", 11, "243247"), ("Title", 29, "123558"), ("Heading 1", 17, "006C71"),
    ):
        style = document.styles[name]
        style.font.name = "Calibri"
        style.font.size = Pt(size)
        style.font.color.rgb = RGBColor.from_string(color)
        style.paragraph_format.space_after = Pt(8)
    if title:
        document.add_heading(title, level=0)
    for section in ({"paragraphs": paragraphs}, *sections):
        if not isinstance(section, dict) or section.keys() - {"heading", "paragraphs", "bullets"}:
            raise ValueError("Each section accepts heading, paragraphs and bullets")
        if heading := section.get("heading"):
            document.add_heading(_office.text(heading), level=1)
        for key, style in (("paragraphs", "Normal"), ("bullets", "List Bullet")):
            items = section.get(key, ())
            if isinstance(items, str):
                items = [items]
            for item in items:
                document.add_paragraph(_office.text(item), style=style)
    if table is not None:
        rows = list(table)
        if (not rows or any(not isinstance(row, (list, tuple)) for row in rows)
                or not 1 <= len(rows[0]) <= 63 or any(len(row) != len(rows[0]) for row in rows)):
            raise ValueError("Provide a rectangular Word table with a header and 1–63 columns")
        grid = document.add_table(rows=0, cols=len(rows[0]))
        grid.style = "Light Shading Accent 1"
        for values in rows:
            for cell, value in zip(grid.add_row().cells, values):
                cell.text = "" if value is None else _office.text(str(value))
    return _office.save(path, "docx", document)


def read(path: str | Path) -> dict:
    """Read body paragraphs, tables, and header/footer paragraphs in an existing .docx."""
    from docx import Document

    document = Document(_office.load(path, "docx"))
    result = {
        "paragraphs": [paragraph.text for paragraph in document.paragraphs],
        "tables": [[[cell.text for cell in row.cells] for row in table.rows] for table in document.tables],
    }
    for area in ("header", "footer"):
        result[area + "s"] = [
            paragraph.text
            for section in document.sections
            for paragraph in getattr(section, area).paragraphs if paragraph.text
        ]
    return result


def edit(source: str | Path, output: str | Path, *, replacements: dict[str, str]) -> Path:
    """Replace literal text across runs in body, tables, headers and footers of a new copy."""
    return _office.replace_text(
        source, output, "docx", replacements,
        parts=r"word/(?:document|header\d+|footer\d+)\.xml",
        namespace="http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    )


run = read
