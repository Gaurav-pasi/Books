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

# Windows consoles default to cp1252, which can't print ✓ or many book titles.
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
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
    """Chapter starts from the PDF bookmarks. When a book bookmarks every
    verse or sub-section (hundreds of entries), keep only the top level."""
    items = []

    def walk(o, depth):
        for it in o:
            if isinstance(it, list):
                walk(it, depth + 1)
                continue
            try:
                items.append((reader.get_destination_page_number(it), it.title.strip(), depth))
            except Exception:
                pass
    try:
        walk(reader.outline, 0)
    except Exception:
        return []
    items.sort(key=lambda x: (x[0], x[2]))
    if len(items) > 60:
        top = [x for x in items if x[2] == 0]
        if 3 <= len(top) <= 60:
            items = top
    # Several bookmarks on one page: keep the first (outermost) one.
    out, seen = [], set()
    for page, title, _ in items:
        if page in seen or not title:
            continue
        seen.add(page)
        out.append((page, title))
    return out


JUNK_TITLE = re.compile(r"microsoft word|\.docx?\b|\.pdf\b|naslovi|untitled|^\s*$", re.I)
JUNK_SUFFIX = re.compile(r"\s*[-–|]\s*(pdfdrive(\.com)?|z-?lib(rary)?|1lib|oceanofpdf(\.com)?)\s*$", re.I)


def pick_title(meta_title: str, hint: str, stem: str) -> str:
    meta_title = JUNK_SUFFIX.sub("", (meta_title or "").strip())
    sane = bool(meta_title) and not JUNK_TITLE.search(meta_title)
    if hint:
        # Prefer the PDF's own title when it's the same book (it usually
        # carries the subtitle); otherwise trust the file name.
        if sane and meta_title.lower().startswith(hint.lower()[:15]):
            return meta_title
        return hint
    return meta_title if sane else stem


NUM_WORDS = ("one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|"
             "fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|twenty[- ]\\w+|thirty")
WORD_NUM = {w: i for i, w in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen "
    "fifteen sixteen seventeen eighteen nineteen twenty".split())}
CHAPTER_LINE = re.compile(rf"^(chapter|part|step|lesson|law)\s+(\d+|[ivxlc]+|{NUM_WORDS})\b.{{0,70}}$", re.I)


def strip_running_heads(pages: list[str]) -> list[str]:
    """Remove page headers/footers: short lines that recur at the top or
    bottom of many pages ("Chapter One: Lesson 1", "THE SECRET  23")."""
    exact = lambda s: re.sub(r"\s+", " ", s.strip().lower())
    shape = lambda s: re.sub(r"\d+", "#", exact(s))
    split = [[l for l in p.split("\n") if l.strip()] for p in pages]
    exact_counts: dict[str, int] = {}
    numbered: dict[str, list[int]] = {}   # shape -> [number - page index]
    for pi, ls in enumerate(split):
        for l in set(ls[:2] + ls[-2:]):
            if len(l) >= 90:
                continue
            exact_counts[exact(l)] = exact_counts.get(exact(l), 0) + 1
            nums = re.findall(r"\d+", l)
            if len(nums) == 1:
                numbered.setdefault(shape(l), []).append(int(nums[0]) - pi)
    need = max(4, len(pages) // 25)
    # Two+ words: single-word labels ("PURPORT", "TEXT") are section markers
    # that happen to land at the top of pages, not running headers.
    heads_exact = {k for k, c in exact_counts.items()
                   if c >= need and re.search(r"[a-z]", k) and len(k.split()) >= 2}
    # A line whose only number moves in step with the page ("SAPIENS 214")
    # is a running header with a page number; verse labels ("TEXT 12") are not.
    heads_shape = set()
    for k, offs in numbered.items():
        if len(offs) >= need and re.search(r"[a-z]", k):
            top = max(set(offs), key=offs.count)
            if sum(1 for o in offs if abs(o - top) <= 1) >= 0.6 * len(offs):
                heads_shape.add(k)
    out = []
    for ls in split:
        keep = [l for i, l in enumerate(ls)
                if not ((i < 2 or i >= len(ls) - 2) and (exact(l) in heads_exact or shape(l) in heads_shape))]
        out.append("\n".join(keep))
    return out


TOC_LINE = re.compile(r"^\s*(?:chapter\s+)?\d{1,2}[.:)]?\s+(.{3,90}?)\s*(?:\.{2,}|…|\s{2,})\s*\d{1,4}\s*$", re.I)


def split_by_toc_titles(lines: list[str], book_title: str):
    """For PDFs whose printed contents page lists 'N. Title ... page': start a
    chapter wherever one of those titles appears on its own line later on."""
    norm = lambda s: re.sub(r"\W+", " ", s).strip().lower()
    titles, last_toc = {}, -1
    for i, l in enumerate(lines[:800]):
        m = TOC_LINE.match(l)
        if m:
            titles.setdefault(norm(m.group(1)), m.group(1).strip())
            last_toc = i
    if len(titles) < 3:
        return None
    chunks = [[book_title, lines[: last_toc + 1]]]
    for l in lines[last_toc + 1:]:
        k = norm(l)
        if k in titles and len(l) < 100:
            chunks.append([titles.pop(k), []])
        else:
            chunks[-1][1].append(l)
    return chunks if len(chunks) >= 4 else None


def page_lines(pages: list[str]) -> list[str]:
    """One entry per paragraph. A line that doesn't end a sentence followed by
    one starting in lower case is the same paragraph, whether the PDF broke it
    at a page end or just wrapped it mid-page."""
    lines: list[str] = []
    for pg in pages:
        for l in pg.split("\n"):
            l = l.strip()
            if not l or re.fullmatch(r"\d{1,4}", l):  # blank / bare page number
                continue
            if lines and not lines[-1].endswith(TERMINAL) and l[:1].islower():
                prev = lines[-1]
                # "end-" + "ing" -> "ending" (hyphenated at a line break)
                lines[-1] = prev[:-1] + l if prev.endswith("-") and prev[-2:-1].isalpha() else prev + " " + l
            else:
                lines.append(l)
    return lines


def split_by_chapter_lines(lines: list[str], book_title: str):
    """For PDFs without bookmarks: start a chapter at each 'Chapter 3' /
    'CHAPTER THREE' line. Tiny chunks (a printed table of contents) are merged
    back into the chunk before them."""
    def is_title(l):
        return bool(CHAPTER_LINE.match(l)) and not l.rstrip().endswith((".", ",", ";")) and "," not in l[:20]

    def key_of(l):  # "Chapter One: Lesson 1" and "CHAPTER 1" -> "chapter 1"
        w = re.sub(r"\W+", " ", l).strip().lower().split()[:2]
        if len(w) == 2 and w[1] in WORD_NUM:
            w[1] = str(WORD_NUM[w[1]])
        return " ".join(w)

    # A printed contents page lists several different chapters within a few
    # lines; those entries are not chapter starts.
    cand = [i for i, l in enumerate(lines) if is_title(l)]
    words_between = lambda a, b: sum(len(x.split()) for x in lines[a + 1:b])
    close = set()
    for a, b in zip(cand, cand[1:]):
        if key_of(lines[a]) != key_of(lines[b]) and words_between(a, b) < 30:
            close.update((a, b))
    # ...and the same chapter appears again later (its real start).
    toc = {i for i in close
           if any(key_of(lines[j]) == key_of(lines[i]) for j in cand if j > i and j not in close)}

    chunks = [[book_title, []]]
    current_key = None
    i = 0
    while i < len(lines):
        l = lines[i]
        key = key_of(l)
        # Same chapter number again inside its own chapter = running header.
        if is_title(l) and i not in toc and key != current_key:
            current_key = key
            title = l
            nxt = lines[i + 1] if i + 1 < len(lines) else ""
            # "CHAPTER 3" on its own line, real title on the next one.
            if len(l) < 20 and nxt and len(nxt) < 70 and not nxt.endswith(TERMINAL[:3]):
                title = f"{l}: {nxt}"
                i += 1
            chunks.append([title, []])
        else:
            chunks[-1][1].append(l)
        i += 1
    merged = []
    for title, body in chunks:
        words = sum(len(x.split()) for x in body)
        if merged and words < 120:
            merged[-1][1].extend([title] + body)
        else:
            merged.append([title, body])
    return merged


def is_heading(line: str) -> bool:
    s = line.strip()
    if re.fullmatch(r"[IVXLC]{1,6}\.?", s):
        return True
    return 2 < len(s) < 60 and s.upper() == s and any(c.isalpha() for c in s) and not s.endswith(TERMINAL[:3])


def build_chapter(title: str, pages: list[str] | None = None, lines: list[str] | None = None) -> str:
    lines = list(lines) if lines is not None else page_lines(pages or [])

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
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("out", nargs="?")
    ap.add_argument("--title", default="", help="title hint (e.g. from the file name)")
    ap.add_argument("--author", default="")
    a = ap.parse_args()
    pdf = Path(a.pdf)
    out = Path(a.out) if a.out else pdf.with_suffix(".epub")
    reader = pypdf.PdfReader(str(pdf))
    meta = reader.metadata or {}
    book_title = pick_title(str(meta.get("/Title") or ""), a.title.strip(), pdf.stem)
    meta_author = str(meta.get("/Author") or "").strip()
    author = a.author.strip() or (meta_author if meta_author and not JUNK_TITLE.search(meta_author) else "Unknown")
    n = len(reader.pages)
    texts = strip_running_heads(page_texts(pdf, n))
    marks = outline(reader)

    chapters = []
    for i, (start, title) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else n
        if title.lower() in SKIP_TITLES or end <= start:
            continue
        body = build_chapter(title, texts[start:end])
        if body.count("<p>") == 0 and body.count("<h2>") == 0:
            continue
        chapters.append((title, body))

    # No usable bookmarks: find chapters from "Chapter N" lines in the text.
    if len(chapters) <= 1:
        first = marks[0][0] if marks else 0
        all_lines = page_lines(texts[first:])
        chunks = split_by_chapter_lines(all_lines, book_title)
        if len(chunks) <= 2:
            chunks = split_by_toc_titles(all_lines, book_title) or chunks
        chapters = [(t, build_chapter(t, lines=b)) for t, b in chunks
                    if any(x.strip() for x in b)]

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
