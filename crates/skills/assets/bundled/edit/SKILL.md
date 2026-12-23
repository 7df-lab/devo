---
name: edit
description: Edit an exact string or a selected range of lines in an existing file. Check for intervening changes before replacing selected lines.
---

# Edit

For repeated text or whitespace-sensitive edits, inspect a range first. Line
numbers start at 1 and include both endpoints. The selection retains line
endings and the presence or absence of a final newline.

    block = edit.select_lines("pkg/file.py", 8, 10)
    print(repr(block.text))
    await block.replace(block.text.replace("old_name", "new_name"))

The replacement supplies the entire selected range, including any desired
line endings. Other bytes stay unchanged. If the file has changed since the
selection, inspect the latest version and select again.

Make a targeted edit to an existing file by replacing one exact, unique
occurrence of a string. `old_str` must appear exactly once in the file.

Call directly from the kernel:

    await edit.run(path="pkg/file.py", old_str=old, new_str=new)

Use exact old/new strings. If the text contains triple double quotes, use
triple single-quoted variables (`old = '''...'''`) or build `old`/`new` from
inspected file slices. Returns a short confirmation; raises if `old_str` is
missing or matches more than once (widen the snippet to make it unique).

If the `edit` CLI is installed in the host environment, invoke it through
host-mediated shell execution:

    result = await bash('edit --path pkg/file.py --old-str "..." --new-str "..."')

Use the Python API for complex strings to avoid shell quoting mistakes. Do
not use IPython `!` shell escapes to bypass host approval or sandbox policy.
