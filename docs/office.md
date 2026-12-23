# Office files in Devo

The terminal and Desktop clients share three default skills. Packaged builds
include their Python libraries. Office operations run locally without a separate
Microsoft Office installation or package download. The configured model can
still receive the content you ask Devo to process.

| Skill | Input and output | Example request |
| --- | --- | --- |
| `word` | Word `.docx` | Turn the project notes into a one-page brief with owners and a milestone table. |
| `powerpoint` | PowerPoint `.pptx` | Make a four-slide briefing with speaker notes, then check the slide order. |
| `excel` | Excel `.xlsx` | Build a cost workbook with formulas and verify the quantities in the revised copy. |

Ask in ordinary language. For revisions, supply the original path, the changes
and a new output name. The built-in helpers refuse to overwrite any existing
file. The original and the revised copy stay available for comparison.

## What the helpers support

- Word supports paragraphs, headings, lists and tables. Text edits also cover
  headers and footers. PowerPoint supports editable widescreen slides, grouped
  text and table inspection, and speaker notes. Exact text replacements apply
  to all occurrences, including text split across formatting runs. New text
  inherits the first run's style. A missing search term stops the operation.
- Excel supports multiple worksheets, typed data, explicit formulas, previews
  and A1 cell changes. Strings beginning with `=` remain literal text. Use
  `excel.Formula("=SUM(B2:B10)")` for an intentional formula. The workbook
  application recalculates formulas. Cached formula results may be unavailable
  after editing. Reopen and recalculate in a spreadsheet application when needed.
  To review a result before delivery, call
  `excel.inspect_range(path, "Costs", "C2:D5")`. It reports the stored value
  or formula, type and number format at each address. Select one rectangle
  of at most 500 cells. This check does not execute formulas. When a formula
  must keep working after an edit, change an input on a disposable copy and
  verify the recalculated output in a spreadsheet application.
  During creation and editing, a static check warns about the first direct
  arithmetic reference to a formula that can return empty text. It checks
  formulas written in the same call, including absolute or sheet-qualified
  references. It recognizes literal empty text and direct empty result
  branches of outer `IF` and `IFERROR` functions. It skips common guards and
  does not resolve names, indirect references or arbitrary expressions.
  Review the dependency before delivery. The check never changes a formula.
- Use standard, unencrypted Office Open XML files. The helpers reject legacy
  extensions, macros, package signatures and active controls. For Excel, the
  editor also refuses protected sheets and complex objects such as drawings,
  external links and pivots. Files are limited to 64 MiB compressed, 128 MiB
  expanded and 4,096 parts. A spreadsheet preview can contain up to 200,000
  cells across all sheets.
- The readers extract text and spreadsheet data. They do not render pages,
  interpret image-only content, run macros or verify final page and slide layout.
  Check the rendered output before presenting or printing.

The [Word](../crates/skills/assets/bundled/word/SKILL.md),
[PowerPoint](../crates/skills/assets/bundled/powerpoint/SKILL.md) and
[Excel](../crates/skills/assets/bundled/excel/SKILL.md) instructions include
working Python examples. The shared kernel exposes these modules when their
catalog entries are enabled.

## Running from source

From the repository root, prepare the checkout's isolated kernel environment
once, then build Devo. These commands use the committed dependency locks.

```sh
uv sync --frozen --directory crates/kernel/rlm-runtime
cargo build --locked -p devo-cli --bin devo
```

The source launcher prefers the checkout's managed interpreter. An explicit
`DEVO_RLM_RUNTIME_SRC` override keeps the PATH interpreter. Packaged builds
always use their private runtime. To set up an offline development machine,
populate the uv cache first and pass `--offline` to `uv sync`.

Run the catalog and offline round-trip checks from the repository root.

```sh
cargo test --locked -p devo-skills
uv run --frozen --offline --project crates/kernel/rlm-runtime python -B -m unittest discover -s crates/skills/tests -p test_office.py -v
bun test scripts/runtime/bundle.test.ts
```

When changing Office dependencies, update both `crates/kernel/rlm-runtime/pyproject.toml`
and `scripts/runtime/requirements.in`, then regenerate both locks.

```sh
uv lock --directory crates/kernel/rlm-runtime
uv pip compile scripts/runtime/requirements.in --universal --python-version 3.13 --generate-hashes --output-file scripts/runtime/requirements.lock
```
