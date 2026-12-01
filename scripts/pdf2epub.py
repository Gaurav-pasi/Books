"""Convert a text-based PDF (with a bookmark outline) into a clean EPUB 3.

Usage: python -I pdf2epub.py <input.pdf> [output.epub]

- Chapters come from the PDF outline (bookmarks).
- Text is extracted with pdftotext (one line per paragraph for calibre-made
  PDFs); paragraphs broken across a page are rejoined.
- Lone Roman numerals / short ALL-CAPS lines become section headings.
"""
import html
import re
import shutil
import subprocess
import sys
import uuid
import zipfile
from pathlib import Path

import pypdf

SKIP_TITLES = {"follow penguin", "title page", "cover"}
TERMINAL = tuple('.!?"”’)…:;')


def pdftotext_bin() -> str:
    found = shutil.which("pdftotext")
    if found:
        return found
    for cand in (r"C:\Program Files\Git\mingw64\bin\pdftotext.exe", "/mingw64/bin/pdftotext"):
        if Path(cand).exists():
            return cand
    sys.exit("pdftotext not found (it ships with Git for Windows / poppler).")


def page_texts(pdf: Path, n_pages: int):
    out = subprocess.run([pdftotext_bin(), "-enc", "UTF-8", str(pdf), "-"],
                         capture_output=True, check=True).stdout.decode("utf-8", "replace")
    pages = out.replace("\r\n", "\n").split("\f")
    return (pages + [""] * n_pages)[:n_pages]


def outline(reader):
    items = []

    def walk(o):
        for it in o:
            if isinstance(it, list):
                walk(it)
                continue
            try:
                items.append((reader.get_destination_page_number(it), it.title.strip()))
            except Exception:
                pass
    walk(reader.outline)
    items.sort()
    return items


def is_heading(line: str) -> bool:
    s = line.strip()
    if re.fullmatch(r"[IVXLC]{1,6}\.?", s):
        return True
    return 2 < len(s) < 60 and s.upper() == s and any(c.isalpha() for c in s) and not s.endswith(TERMINAL[:3])


def build_chapter(title: str, pages: list[str]) -> str:
    lines: list[str] = []
    for pg in pages:
        pl = [l.strip() for l in pg.split("\n") if l.strip()]
        pl = [l for l in pl if not re.fullmatch(r"\d{1,4}", l)]  # bare page numbers
        if pl and lines and not lines[-1].endswith(TERMINAL) and pl[0][:1].islower():
            lines[-1] = lines[-1] + " " + pl.pop(0)  # paragraph split by the page break
        lines.extend(pl)

    # Drop the chapter's own printed title lines (already used as <h1>).
    tnorm = re.sub(r"\W+", " ", title).lower()
    while lines and re.sub(r"\W+", " ", lines[0]).lower().strip() in tnorm and len(lines[0]) < 80:
        lines.pop(0)

    parts = [f"<h1>{html.escape(title)}</h1>"]
    for l in lines:
        tag = "h2" if is_heading(l) else "p"
        parts.append(f"<{tag}>{html.escape(l)}</{tag}>")
    return "\n".join(parts)


def xhtml(title: str, body: str) -> str:
    return ('<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n'
            '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">\n'
            f'<head><meta charset="utf-8"/><title>{html.escape(title)}</title>'
            '<link rel="stylesheet" href="style.css"/></head>\n'
            f'<body>\n{body}\n</body></html>\n')


def main():
    pdf = Path(sys.argv[1])
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else pdf.with_suffix(".epub")
    reader = pypdf.PdfReader(str(pdf))
    meta = reader.metadata or {}
    book_title = str(meta.get("/Title") or pdf.stem)
    author = str(meta.get("/Author") or "Unknown")
    n = len(reader.pages)
    texts = page_texts(pdf, n)
    marks = outline(reader)
    if not marks:
        marks = [(0, book_title)]

    chapters = []
    for i, (start, title) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else n
        if title.lower() in SKIP_TITLES or end <= start:
            continue
        body = build_chapter(title, texts[start:end])
        if body.count("<p>") == 0 and body.count("<h2>") == 0:
            continue
        chapters.append((title, body))

    book_id = f"urn:uuid:{uuid.uuid5(uuid.NAMESPACE_URL, book_title + author)}"
    with zipfile.ZipFile(out, "w") as z:
        z.writestr(zipfile.ZipInfo("mimetype"), "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        z.writestr("META-INF/container.xml",
                   '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                   '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
                   compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("OEBPS/style.css",
                   "body{font-family:serif;line-height:1.6;margin:0 5%}h1{text-align:center;margin:2em 0 1em}"
                   "h2{text-align:center;margin:1.5em 0 .8em}p{margin:0 0 .8em;text-indent:0}",
                   compress_type=zipfile.ZIP_DEFLATED)
        manifest, spine, nav = [], [], []
        for i, (title, body) in enumerate(chapters, 1):
            name = f"ch{i:02d}.xhtml"
            z.writestr(f"OEBPS/{name}", xhtml(title, body), compress_type=zipfile.ZIP_DEFLATED)
            manifest.append(f'<item id="c{i}" href="{name}" media-type="application/xhtml+xml"/>')
            spine.append(f'<itemref idref="c{i}"/>')
            nav.append(f'<li><a href="{name}">{html.escape(title)}</a></li>')
        z.writestr("OEBPS/nav.xhtml", xhtml("Contents",
                   '<nav epub:type="toc" id="toc"><h1>Contents</h1><ol>' + "".join(nav) + "</ol></nav>"),
                   compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("OEBPS/content.opf", f'''<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">{book_id}</dc:identifier>
    <dc:title>{html.escape(book_title)}</dc:title>
    <dc:creator>{html.escape(author)}</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-12-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="style.css" media-type="text/css"/>
    {"".join(manifest)}
  </manifest>
  <spine>{"".join(spine)}</spine>
</package>''', compress_type=zipfile.ZIP_DEFLATED)

    words = sum(len(re.sub(r"<[^>]+>", " ", b).split()) for _, b in chapters)
    print(f"{out.name}: {len(chapters)} chapters, {words} words, "
          f"{sum(b.count('<h2>') for _, b in chapters)} section headings")
    for t, b in chapters:
        print(f"  {t[:60]:<60} {len(re.sub(r'<[^>]+>', ' ', b).split()):>6} words")


if __name__ == "__main__":
    main()
