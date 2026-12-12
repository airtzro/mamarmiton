"""Plain text out of office documents (Word .docx, LibreOffice .odt), standard library only.

Imported by the server at start-up, so it must not import anything heavy.
"""

from __future__ import annotations

import io
import re
import zipfile
from xml.etree import ElementTree

MAX_XML_BYTES = 20 * 1024 * 1024  # a recipe document is far smaller; refuse zip bombs
MAX_DEPTH = 200  # real documents nest a few dozen levels; deeper is a trap (slow walks, stack overflow)
MAX_SPACES = 100  # one ODT <text:s c="N"/> may not ask for a gigabyte of spaces

_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_TEXT = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"


class DocumentError(ValueError):
    """The file is not a readable document."""


def _read_member(data: bytes, name: str) -> bytes:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            info = zf.getinfo(name)
            if info.file_size > MAX_XML_BYTES:
                raise DocumentError("Document trop volumineux.")
            return zf.read(info)
    except (zipfile.BadZipFile, KeyError) as exc:
        raise DocumentError("Ce document est illisible.") from exc


def _parse(xml: bytes) -> ElementTree.Element:
    # documents are UTF-8: anything else (UTF-16 above all) could hide a DTD from the byte checks below
    if not xml.removeprefix(b"\xef\xbb\xbf").lstrip().startswith(b"<") or b"\x00" in xml[:4096]:
        raise DocumentError("Ce document est illisible.")
    if b"<!DOCTYPE" in xml[:4096] or b"<!ENTITY" in xml:
        raise DocumentError("Ce document est illisible.")  # no entity expansion tricks
    root = None
    depth = 0
    try:
        for event, element in ElementTree.iterparse(io.BytesIO(xml), events=("start", "end")):
            if event == "start":
                root = element if root is None else root
                depth += 1
                if depth > MAX_DEPTH:
                    raise DocumentError("Ce document est illisible.")
            else:
                depth -= 1
    except ElementTree.ParseError as exc:
        raise DocumentError("Ce document est illisible.") from exc
    if root is None:
        raise DocumentError("Ce document est illisible.")
    return root


def _tidy(lines: list[str]) -> str:
    text = "\n".join(line.rstrip() for line in lines)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def docx_text(data: bytes) -> str:
    """The paragraphs of a .docx file, one per line (tables included, cell by cell)."""
    root = _parse(_read_member(data, "word/document.xml"))
    return _tidy(["".join(_docx_inline(para)) for para in root.iter(f"{_W}p")])


def _docx_inline(node: ElementTree.Element) -> list[str]:
    parts = []
    for child in node:
        if child.tag == f"{_W}t":
            parts.append(child.text or "")
        elif child.tag == f"{_W}tab":
            parts.append("\t")
        elif child.tag in (f"{_W}br", f"{_W}cr"):
            parts.append("\n")
        elif child.tag != f"{_W}p":  # a paragraph inside (a text box) is its own line, not repeated here
            parts.extend(_docx_inline(child))
    return parts


def odt_text(data: bytes) -> str:
    """The paragraphs and headings of an .odt file, one per line."""
    root = _parse(_read_member(data, "content.xml"))
    lines = []
    for node in root.iter():
        if node.tag in (f"{_TEXT}p", f"{_TEXT}h"):
            lines.append("".join(_odt_inline(node)))
    return _tidy(lines)


def _odt_inline(node: ElementTree.Element) -> list[str]:
    parts = [node.text or ""]
    for child in node:
        if child.tag == f"{_TEXT}s":
            parts.append(" " * _space_count(child.get(f"{_TEXT}c", "1")))
        elif child.tag == f"{_TEXT}tab":
            parts.append("\t")
        elif child.tag == f"{_TEXT}line-break":
            parts.append("\n")
        elif child.tag not in (f"{_TEXT}p", f"{_TEXT}h"):  # nested paragraphs are visited on their own
            parts.extend(_odt_inline(child))
        parts.append(child.tail or "")
    return parts


def _space_count(value: str | None) -> int:
    try:
        return min(max(int(value or 1), 1), MAX_SPACES)
    except ValueError:
        return 1


def plain_text(data: bytes) -> str:
    """Decode a text file: UTF-8 (with or without BOM), else Windows-1252."""
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            return data.decode(encoding).replace("\r\n", "\n").strip()
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1").strip()
