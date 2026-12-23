"""Create, inspect and revise PowerPoint decks in the Devo kernel."""

from pathlib import Path
from textwrap import wrap

from rlm import _office


def create(path: str | Path, *, slides: list[dict]) -> Path:
    """Build an editable widescreen deck with titles, body text, bullets and speaker notes."""
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.text import MSO_AUTO_SIZE
    from pptx.util import Inches, Pt

    if not slides:
        raise ValueError("Provide at least one slide")
    deck = Presentation()
    deck.slide_width, deck.slide_height = Inches(13 + 1 / 3), Inches(7.5)
    for number, item in enumerate(slides, 1):
        if not isinstance(item, dict) or item.keys() - {"title", "body", "bullets", "notes"}:
            raise ValueError("Each slide accepts title, body, bullets and notes")
        title = _office.text(item.get("title", "")).strip()
        body = _office.text(item.get("body", "")).strip()
        bullets = item.get("bullets", [])
        if not title or not isinstance(bullets, (list, tuple)):
            raise ValueError(f"Slide {number} needs a title and an optional list of bullets")
        lines = ([body] if body else []) + ["•  " + _office.text(entry) for entry in bullets]
        if (len(wrap(title, width=40)) > 2 or "\n" in title
                or sum(len(wrap(line, width=64)) for paragraph in lines for line in paragraph.splitlines()) > 8):
            raise ValueError(f"Shorten slide {number}, split it, or move details into notes")
        slide = deck.slides.add_slide(deck.slide_layouts[5])
        fill = slide.background.fill
        fill.solid()
        cover = number == 1
        fill.fore_color.rgb = RGBColor.from_string("102E48" if cover else "F8FAFC")
        heading = slide.shapes.title
        heading.left, heading.top = Inches(0.85), Inches(0.62)
        heading.width, heading.height = Inches(11.6), Inches(1.48)
        heading.text = title
        heading.text_frame.word_wrap = True
        heading.text_frame.auto_size = MSO_AUTO_SIZE.TEXT_TO_FIT_SHAPE
        heading_font = heading.text_frame.paragraphs[0].font
        heading_font.name, heading_font.size, heading_font.bold = "Calibri", Pt(35), True
        heading_font.color.rgb = RGBColor.from_string("FFFFFF" if cover else "14344D")
        if lines:
            content = slide.shapes.add_textbox(Inches(0.85), Inches(2.2), Inches(11.6), Inches(4.7))
            frame = content.text_frame
            frame.word_wrap = True
            frame.auto_size = MSO_AUTO_SIZE.TEXT_TO_FIT_SHAPE
            for index, line in enumerate(lines):
                paragraph = frame.add_paragraph() if index else frame.paragraphs[0]
                paragraph.text = line
                paragraph.space_after = Pt(9)
                paragraph.font.name, paragraph.font.size = "Calibri", Pt(21)
                paragraph.font.color.rgb = RGBColor.from_string("D8F2F0" if cover else "253C4F")
        if "notes" in item:
            slide.notes_slide.notes_text_frame.text = _office.text(item["notes"])
    return _office.save(path, "pptx", deck)


def _shape_text(shapes):
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    for shape in shapes:
        if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
            yield from _shape_text(shape.shapes)
        elif shape.has_table:
            for row in shape.table.rows:
                yield "\t".join(cell.text for cell in row.cells)
        elif shape.has_text_frame and shape.text:
            yield shape.text


def read(path: str | Path) -> dict:
    """Read slides in presentation order, including grouped text, tables and notes."""
    from pptx import Presentation

    deck = Presentation(_office.load(path, "pptx"))
    slides = []
    for number, slide in enumerate(deck.slides, 1):
        notes = slide.notes_slide.notes_text_frame if slide.has_notes_slide else None
        slides.append({
            "number": number,
            "text": list(_shape_text(slide.shapes)),
            "notes": notes.text if notes is not None else "",
        })
    return {"slides": slides}


def edit(source: str | Path, output: str | Path, *, replacements: dict[str, str]) -> Path:
    """Replace matching text in all slides and speaker notes, preserving other parts."""
    return _office.replace_text(
        source, output, "pptx", replacements,
        parts=r"ppt/(?:slides/slide|notesSlides/notesSlide)\d+\.xml",
        namespace="http://schemas.openxmlformats.org/drawingml/2006/main",
    )


run = read
