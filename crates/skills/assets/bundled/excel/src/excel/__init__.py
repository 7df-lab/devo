"""Create, inspect and revise Excel workbooks in the Devo kernel."""

from dataclasses import dataclass
from datetime import date, time, timedelta
import math
from pathlib import Path
import re
import warnings
from zipfile import ZipFile

from rlm import _office


@dataclass(frozen=True)
class Formula:
    """Explicit opt-in to a workbook formula. Ordinary strings always remain text."""
    expression: str

    def __post_init__(self):
        if not _office.text(self.expression).startswith("=") or not self.expression[1:].strip():
            raise ValueError("A formula must begin with = and contain an expression")


def _set(cell, value):
    if isinstance(value, Formula):
        cell.value = value.expression
    elif isinstance(value, str):
        if len(value) > 32767:
            raise ValueError(f"Cell {cell.coordinate} exceeds Excel's text length limit")
        cell.value = _office.text(value)
        # Even a leading '=' or a value like '#REF!' is literal user data.
        cell.data_type = "s"
    elif isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f"Cell {cell.coordinate} requires a finite number")
    elif value is None or isinstance(value, (int, float, date, time, timedelta)):
        cell.value = value
    else:
        raise TypeError(f"Unsupported Excel value at {cell.coordinate}")


def _warn_text_arithmetic(formulas):
    """Advisory for direct arithmetic between formulas written together."""
    from openpyxl.formula import Tokenizer
    from openpyxl.formula.tokenizer import TokenizerError

    def expressions(cells):
        # Retain only one formula's parse tree at a time on large sheets.
        for cell in cells:
            if len(cell.value) > 8192:
                continue
            try:
                tokens = [t for t in Tokenizer(cell.value).items if t.type != "WHITE-SPACE"]
            except (TokenizerError, IndexError, ValueError):
                continue  # An advisory should not reject unsupported syntax.
            yield cell, tokens

    sources = {}
    for cell, tokens in expressions(c for c in formulas if '""' in c.value):
        # Only a direct result branch of the outer function counts. A test
        # against empty text or a nested string literal does not establish it.
        depth = 0
        empty = cell.value.strip() == '=""'
        if tokens and tokens[0].value.upper() in ("IF(", "IFERROR("):
            for i, token in enumerate(tokens):
                depth += (token.subtype == "OPEN") - (token.subtype == "CLOSE")
                if depth == 0 and i != len(tokens) - 1:
                    empty = False
                    break
                if (depth == 1 and token.value == '""' and tokens[i - 1].subtype == "ARG"
                        and i + 1 < len(tokens) and tokens[i + 1].value in (",", ")")):
                    empty = True
        if empty:
            sources[cell.parent.title.casefold(), cell.coordinate] = cell
    if not sources:
        return
    for cell, tokens in expressions(formulas):
        # A guard only protects one argument. Its other arm may itself
        # perform arithmetic on the empty result.
        guards = []
        for i, token in enumerate(tokens):
            if token.type == "FUNC":
                if token.subtype == "OPEN":
                    name = token.value.upper()
                    reference, protected = None, None
                    if name == "IFERROR(":
                        reference, protected = "*", 0
                    if (name == "IF(" and i + 4 < len(tokens)
                            and tokens[i + 2].value in ("=", "<>")
                            and tokens[i + 4].value == ","):
                        lhs, rhs = tokens[i + 1], tokens[i + 3]
                        if lhs.value == '""':
                            lhs, rhs = rhs, lhs
                        if lhs.subtype == "RANGE" and rhs.value == '""':
                            reference = lhs.value.replace("$", "").casefold()
                            protected = 2 if tokens[i + 2].value == "=" else 1
                    guards.append((reference, protected, 0))
                elif guards:
                    guards.pop()
            elif token.subtype == "ARG" and guards:
                reference, protected, argument = guards[-1]
                guards[-1] = reference, protected, argument + 1
            if token.subtype != "RANGE":
                continue
            left = tokens[i - 1].value if i else None
            right = tokens[i + 1].value if i + 1 < len(tokens) else None
            if not {left, right}.intersection({"+", "-", "*", "/", "^"}):
                continue
            address_key = token.value.replace("$", "").casefold()
            if any(arg == protected and ref in ("*", address_key)
                   for ref, protected, arg in guards):
                continue
            sheet, sep, address = token.value.rpartition("!")
            sheet = sheet.strip("'").replace("''", "'") if sep else cell.parent.title
            source = sources.get((sheet.casefold(), address.replace("$", "").upper()))
            if source is not None:
                warnings.warn(
                    f"Possible #VALUE! in {cell.parent.title}!{cell.coordinate}. "
                    f"Arithmetic uses {source.parent.title}!{source.coordinate}, which can "
                    "return empty text. Test the dependent result when that happens. "
                    "Keep numeric inputs to arithmetic separate from display rules.",
                    RuntimeWarning, stacklevel=3,
                )
                return


def create(path: str | Path, *, sheets: dict, headers: bool = True) -> Path:
    """Write named sheets from rows. Format and freeze the header row by default."""
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter

    if not isinstance(sheets, dict) or not sheets:
        raise ValueError("Provide at least one named sheet")
    book = Workbook()
    book.remove(book.active)
    seen = set()
    formulas = []
    count = 0
    for name, rows in sheets.items():
        if not 1 <= len(_office.text(name)) <= 31 or name.casefold() in seen:
            raise ValueError("Provide unique sheet names with 1–31 characters")
        seen.add(name.casefold())
        sheet = book.create_sheet(name)
        widths = {}
        for row_index, values in enumerate(rows, 1):
            if not isinstance(values, (list, tuple)) or len(values) > 16384:
                raise ValueError("Each row must be a sequence of at most 16384 cells")
            count += len(values)
            if count > 200000 or row_index > 1048576:
                raise ValueError("Split the data into smaller workbooks")
            for column, value in enumerate(values, 1):
                cell = sheet.cell(row=row_index, column=column)
                _set(cell, value)
                if isinstance(value, Formula):
                    formulas.append(cell)
                if row_index == 1 and headers:
                    cell.font = Font(bold=True, color="FFFFFF")
                    cell.fill = PatternFill("solid", fgColor="143A56")
                width = 14 if isinstance(value, Formula) else len(str(value)) + 3
                widths[column] = min(54, max(widths.get(column, 12), width))
        if headers and widths:
            sheet.freeze_panes = "A2"
            sheet.auto_filter.ref = sheet.dimensions
        for column, width in widths.items():
            sheet.column_dimensions[get_column_letter(column)].width = width
    _warn_text_arithmetic(formulas)
    return _office.save(path, "xlsx", book)


def read(path: str | Path, *, max_rows=100, max_columns=30, cached=False) -> dict:
    """Read a bounded preview per sheet. Formulas are shown verbatim unless cached=True."""
    from openpyxl import load_workbook

    if not 1 <= max_rows <= 1048576 or not 1 <= max_columns <= 16384:
        raise ValueError("Preview limits must be positive and within Excel's grid")
    book = load_workbook(_office.load(path, "xlsx"), read_only=True, data_only=cached, keep_links=False)
    try:
        result = {}
        budget = 200000
        for sheet in book.worksheets:
            if sheet.max_row is None or sheet.max_column is None:
                sheet.calculate_dimension(force=True)
            rows = min(sheet.max_row or 0, max_rows)
            columns = min(sheet.max_column or 0, max_columns)
            budget -= rows * columns
            if budget < 0:
                raise ValueError("Reduce max_rows or max_columns to preview at most 200000 cells")
            result[sheet.title] = {
                "rows": [list(row) for row in sheet.iter_rows(
                    max_row=rows, max_col=columns, values_only=True,
                )],
                "truncated": rows < sheet.max_row or columns < sheet.max_column,
            }
        return {"sheets": result}
    finally:
        book.close()


def inspect_range(path: str | Path, sheet: str, cell_range: str) -> dict:
    """Inspect up to 500 cells by A1 address, preserving stored formulas and number formats."""
    from openpyxl import load_workbook
    from openpyxl.utils import get_column_letter, range_boundaries
    from openpyxl.worksheet.formula import ArrayFormula, DataTableFormula

    address = r"\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,6}"
    if not isinstance(cell_range, str) or not re.fullmatch(f"{address}(?::{address})?", cell_range):
        raise ValueError("Provide one A1 cell or a bounded rectangle such as B2:D6")
    left, top, right, bottom = range_boundaries(cell_range)
    if left > right or top > bottom or right > 16384 or bottom > 1048576:
        raise ValueError("Use an ordered rectangle within Excel's grid")
    if (right - left + 1) * (bottom - top + 1) > 500:
        raise ValueError("Inspect at most 500 cells at a time")
    book = load_workbook(_office.load(path, "xlsx"), read_only=True, data_only=False, keep_links=False)
    try:
        if not isinstance(sheet, str) or sheet not in (ws.title for ws in book.worksheets):
            raise ValueError(f"Choose an existing worksheet: {sheet!r}")
        rows = book[sheet].iter_rows(min_row=top, max_row=bottom, min_col=left, max_col=right)
        result = {}
        # Read-only iteration can omit trailing empty rows past the stored data.
        for row_index in range(top, bottom + 1):
            row = next(rows, ())
            for column in range(left, right + 1):
                cell = row[column - left] if row else None
                value = cell.value if cell is not None else None
                kind = "blank" if value is None else cell.data_type
                if isinstance(value, ArrayFormula):
                    value = value.text
                elif isinstance(value, DataTableFormula):
                    value = dict(value)
                result[f"{get_column_letter(column)}{row_index}"] = {
                    "value": value,
                    "type": kind,
                    "number_format": cell.number_format if cell and cell.number_format is not None else "General",
                }
        return result
    finally:
        book.close()


def edit(source: str | Path, output: str | Path, *, changes: dict) -> Path:
    """Update cells by sheet and A1 address in a new copy of a simple workbook."""
    from openpyxl import load_workbook
    from openpyxl.cell.cell import MergedCell
    from openpyxl.utils import column_index_from_string

    if not isinstance(changes, dict) or not changes:
        raise ValueError("Provide changes keyed by sheet name, then A1 cell address")
    stream = _office.load(source, "xlsx")
    with ZipFile(stream) as package:
        # openpyxl cannot reliably round-trip all Excel objects. Fail before
        # saving rather than silently dropping a drawing, connection or pivot.
        unsupported = ("xl/drawings/", "xl/embeddings/", "xl/externalLinks/",
                       "xl/pivot", "xl/connections", "xl/slicers/", "customXml/")
        if any(name.startswith(unsupported) for name in package.namelist()):
            raise ValueError("This workbook contains unsupported objects. Use read() to inspect it.")
    with warnings.catch_warnings():
        warnings.simplefilter("error", UserWarning)
        book = load_workbook(stream, rich_text=True)
        try:
            formulas = []
            for name, cells in changes.items():
                if name not in book.sheetnames or not isinstance(cells, dict) or not cells:
                    raise ValueError(f"Provide cell changes for an existing sheet: {name!r}")
                sheet = book[name]
                if sheet.protection.sheet:
                    raise ValueError(f"Sheet {name!r} is protected")
                seen = set()
                for address, value in cells.items():
                    key = _office.text(address).upper()
                    match = re.fullmatch(r"([A-Z]{1,3})([1-9][0-9]{0,6})", key)
                    if (not match or column_index_from_string(match[1]) > 16384
                            or int(match[2]) > 1048576 or key in seen):
                        raise ValueError(f"Invalid or duplicate cell address: {address!r}")
                    seen.add(key)
                    cell = sheet[key]
                    if isinstance(cell, MergedCell):
                        raise ValueError(f"Use the top-left cell of the merged range at {key}")
                    _set(cell, value)
                    if isinstance(value, Formula):
                        formulas.append(cell)
            _warn_text_arithmetic(formulas)
            return _office.save(output, "xlsx", book)
        finally:
            book.close()


run = read
