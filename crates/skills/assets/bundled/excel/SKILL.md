---
name: excel
description: Create, read and edit Microsoft Excel .xlsx workbooks offline. Use for spreadsheets, named worksheets, tabular analysis, formulas and cell updates.
---

# Excel

Use the built-in `excel` module in the Python kernel. Calls are synchronous.
Keep quantities numeric and give every column a clear label and unit. Use
formulas for derived results and verify totals independently.

```python
book = excel.create("costs.xlsx", sheets={
    "Costs": [["Item", "Units", "Unit cost", "Total"],
              ["Paper", 3, 4.50, excel.Formula("=B2*C2")]],
})
print(excel.read(book)["sheets"]["Costs"])
updated = excel.edit(book, "costs-revised.xlsx", changes={"Costs": {"B2": 5}})
cells = excel.inspect_range(updated, "Costs", "B2:D2")
print(cells)
assert cells["D2"]["type"] == "f" and cells["D2"]["value"] == "=B2*C2"
assert cells["B2"]["value"] * cells["C2"]["value"] == 22.50
```

Read the workbook before editing and check each sheet's `truncated` flag.
The preview defaults to 100 rows and 30 columns. Increase `max_rows` or
`max_columns` within the 200,000-cell preview budget. Use `headers=False` to
skip header formatting on creation. Text is always literal, even if it begins
with `=`. Use `excel.Formula` only for intended formulas. Never convert untrusted
text into executable formulas. Devo does not calculate formulas. With
`cached=True`, missing or stale cached values may appear until recalculation.

Use `excel.inspect_range(path, sheet, cell_range)` for one A1 cell or an
explicit rectangle of up to 500 cells. Each uppercase address maps to
`value`, `type` and `number_format`. A formula has type `f` and its stored
expression is in `value`. Array formulas expose their expression and data
tables expose their definition. Text has type `s`, numbers `n`, dates `d`,
booleans `b`, errors `e` and blank cells `blank`.

Before filling a range, read the whole region in bounded previews and inspect
neighboring formulas. Follow the user's rules first, then the workbook's
existing conventions. Extra conditions, rounding and conversions to text
can change later calculations. State any material assumption.

Check one example of each distinct input pattern across the requested
range, including its boundaries. For a reusable calculation, test a gap,
a later populated row and a changed input in a disposable copy. Check that
downstream formulas still work. Derive expected values independently of
the formula you wrote and compare them after recalculation if an engine is
available. If you can only inspect expressions and simulate the arithmetic,
say so. Verify relative and fixed references. Check `number_format`
alongside the underlying type and value. For example, a percentage should
store a numeric fraction and use a percentage format. Avoid replacing a
number with text to match how it looks.

The writer can warn when one formula uses another formula's empty text in
arithmetic. This is a static hint. Check the flagged dependency with an input
that takes the empty branch. Preserve numeric values for later calculations
and handle any requested display rules separately.

Choose a new output path. Use `None` to clear a cell. The editor handles simple
workbooks and rejects protected sheets and unsupported objects such as drawings
or pivots. Keep originals intact. Reopen the output and verify changed cells,
types and formulas. The packaged `openpyxl` library supports custom new workbooks.
