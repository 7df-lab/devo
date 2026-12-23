"""Shared OOXML checks and copy-only writes for the bundled Office skills."""

from __future__ import annotations

from io import BytesIO
import os
from pathlib import Path
import re
import tempfile
from zipfile import BadZipFile, ZipFile

_MAIN_PART = {
    "docx": "word/document.xml",
    "pptx": "ppt/presentation.xml",
    "xlsx": "xl/workbook.xml",
}
_LIMIT = 64 * 1024 * 1024
_BAD_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_SPACE = "{http://www.w3.org/XML/1998/namespace}space"


def text(value: str) -> str:
    if not isinstance(value, str) or _BAD_XML.search(value):
        raise ValueError("Expected text without invalid XML characters")
    return value


def _path(path: str | Path, kind: str) -> Path:
    path = Path(path)
    if path.suffix.lower() != "." + kind:
        raise ValueError(f"Use a .{kind} file. Legacy and macro-enabled files are unsupported.")
    return path


def _parse(data: bytes):
    from lxml import etree

    parser = etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True)
    root = etree.fromstring(data, parser)
    if root.getroottree().docinfo.doctype:
        raise ValueError("Office XML must not contain a document type declaration")
    return root


def _validate(data: bytes, kind: str) -> None:
    """Validate the same byte snapshot used by the format library. Never extract it."""
    if len(data) > _LIMIT:
        raise ValueError("Office files must be at most 64 MiB")
    try:
        with ZipFile(BytesIO(data)) as package:
            entries = package.infolist()
            if len(entries) > 4096 or sum(item.file_size for item in entries) > 2 * _LIMIT:
                raise ValueError("Office package exceeds 4096 parts or 128 MiB expanded")
            names = set()
            for item in entries:
                name = item.filename.casefold()
                if (name in names or name.startswith("/") or "\\" in name
                        or ".." in name.split("/") or item.flag_bits & 1):
                    raise ValueError("Unsafe, duplicate or encrypted Office package part")
                names.add(name)
                if (name.endswith("/vbaproject.bin") or name.startswith("_xmlsignatures/")
                        or "/activex/" in name or "/macrosheets/" in name):
                    raise ValueError("Macros, signatures and active controls are unsupported")
                if name.endswith((".xml", ".rels")):
                    xml = package.read(item)
                    _parse(xml)
                    if name == "[content_types].xml" and b"macroenabled" in xml.lower():
                        raise ValueError("Macro-enabled Office files are unsupported")
            for required in ("[Content_Types].xml", "_rels/.rels", _MAIN_PART[kind]):
                if required not in package.namelist():
                    raise ValueError(f"Missing {required} in .{kind} file")
    except (BadZipFile, SyntaxError) as error:
        raise ValueError(f"Invalid or encrypted .{kind} package") from error


def load(path: str | Path, kind: str) -> BytesIO:
    with _path(path, kind).open("rb") as stream:
        data = stream.read(_LIMIT + 1)
    _validate(data, kind)
    return BytesIO(data)


def save(path: str | Path, kind: str, document) -> Path:
    """Serialize and validate fully before publishing a new file without replacement."""
    target = _path(path, kind)
    if os.path.lexists(target):
        raise FileExistsError(f"Choose a new output path, {target} already exists")
    if isinstance(document, BytesIO):
        data = document.getvalue()
    else:
        stream = BytesIO()
        document.save(stream)
        data = stream.getvalue()
    _validate(data, kind)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temporary:
        staging = Path(temporary.name)
    try:
        staging.write_bytes(data)
        # Hard linking is atomic and fails if another writer won the name.
        try:
            os.link(staging, target)
        except FileExistsError:
            raise
        except OSError:
            # FAT and some network drives have no hard links. Exclusive create
            # still protects the original and any competing writer.
            with target.open("xb") as stream:
                try:
                    stream.write(data)
                    stream.flush()
                except OSError:
                    stream.close()
                    target.unlink(missing_ok=True)
                    raise
    finally:
        staging.unlink(missing_ok=True)
    return target


def _replace_runs(nodes, pattern, replacements, seen):
    """Match across formatting runs without flattening the surrounding styles."""
    offsets = []
    position = 0
    for node in nodes:
        start = position
        position += len(node.text or "")
        offsets.append((start, position, node))
    original = "".join(node.text or "" for node in nodes)
    for match in reversed(list(pattern.finditer(original))):
        key = match.group()
        seen.add(key)
        for start, end, node in offsets:
            if end <= match.start() or start >= match.end() or start == end:
                continue
            before = (node.text or "")[:max(0, match.start() - start)]
            after = (node.text or "")[max(0, match.end() - start):]
            inserted = replacements[key] if start <= match.start() else ""
            node.text = before + inserted + after
            if node.text.strip() != node.text:
                node.set(_SPACE, "preserve")


def replace_text(source, output, kind, replacements, *, parts, namespace):
    """Rewrite only selected text parts. Leave media and other ZIP payloads intact."""
    from lxml import etree

    if not isinstance(replacements, dict) or not replacements:
        raise ValueError("Provide a non-empty mapping of old text to new text")
    for old, new in replacements.items():
        if not text(old) or any(char in text(new) for char in "\r\n\t"):
            raise ValueError("Use non-empty search text and single-line replacements")
    pattern = re.compile("|".join(re.escape(key) for key in sorted(replacements, key=len, reverse=True)))
    seen = set()
    modified = BytesIO()
    prefix = "{" + namespace + "}"
    with ZipFile(load(source, kind)) as package, ZipFile(modified, "w") as result:
        for part in package.infolist():
            data = package.read(part)
            if re.fullmatch(parts, part.filename):
                root = _parse(data)
                changed = False
                for paragraph in root.iter(prefix + "p"):
                    nodes = []
                    for child in paragraph.iter():
                        if child.tag == prefix + "t":
                            nodes.append(child)
                        elif child.tag in (prefix + "br", prefix + "tab", prefix + "cr"):
                            if nodes:
                                _replace_runs(nodes, pattern, replacements, seen)
                                changed = True
                                nodes = []
                    if nodes and pattern.search("".join(node.text or "" for node in nodes)):
                        _replace_runs(nodes, pattern, replacements, seen)
                        changed = True
                if changed:
                    data = etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)
            result.writestr(part, data)
    missing = replacements.keys() - seen
    if missing:
        raise ValueError(f"Text not found, no output written: {sorted(missing)}")
    return save(output, kind, modified)
