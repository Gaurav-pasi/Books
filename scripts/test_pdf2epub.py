"""Unit tests for the PDF -> EPUB converter's text heuristics.

Run: python scripts/test_pdf2epub.py   (also part of `npm test`)
Uses synthetic page text, so no PDFs are needed.
"""
import sys

# Windows consoles default to cp1252, which can't print ✓ or many book titles.
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import pdf2epub as c  # noqa: E402

failures = 0


def check(name, cond, detail=""):
    global failures
    if cond:
        print(f"  ✓ {name}")
    else:
        failures += 1
        print(f"  ✗ {name} {detail}")


print("\npdf2epub\n")

# --- running headers / footers ------------------------------------------
pages = [f"RICH DAD POOR DAD\nChapter One: Lesson 1\nBody text {i} goes here.\nMore text.\n{i + 10}" for i in range(30)]
out = c.strip_running_heads(pages)
check("exact running header removed", all("RICH DAD POOR DAD" not in p for p in out))
check("body text kept", all("Body text" in p for p in out))

numbered = [f"SAPIENS {i + 5}\nReal text on page {i}.\nAnd more." for i in range(30)]
out = c.strip_running_heads(numbered)
check("page-numbered header removed", all("SAPIENS" not in p for p in out))

verses = [f"TEXT {(i * 7) % 40 + 1}\nThe verse {i}.\nPURPORT\nExplanation." for i in range(30)]
out = c.strip_running_heads(verses)
check("verse labels with non-page numbers kept", sum("TEXT" in p for p in out) == 30)
check("single-word section labels kept", sum("PURPORT" in p for p in out) == 30)

short = ["Only page one.", "Only page two."]
check("tiny book untouched", c.strip_running_heads(short) == short)

# --- paragraph joining across pages -------------------------------------
lines = c.page_lines(["First paragraph ends without a stop and", "continues here on the next page.", "12"])
check("split paragraph rejoined", lines == ["First paragraph ends without a stop and continues here on the next page."], lines)
lines = c.page_lines(["first marketing director of Just Eat UK, and the number 3 hire on the\nsenior management team, I have been asked."])
check("line wrapped mid-page rejoined", lines == ["first marketing director of Just Eat UK, and the number 3 hire on the senior management team, I have been asked."], lines)
lines = c.page_lines(["a word that ends in a hy-\nphen is rejoined."])
check("hyphenated line break rejoined", lines == ["a word that ends in a hyphen is rejoined."], lines)
lines = c.page_lines(["CHAPTER ONE\nThe start of it."])
check("heading not glued to the next line", len(lines) == 2, lines)
lines = c.page_lines(["A full sentence.", "New paragraph."])
check("separate paragraphs kept apart", len(lines) == 2)

# --- chapter detection without bookmarks --------------------------------
body = ["Intro text goes here. " * 50]  # ~200 words, like a real chapter
txt = ["Contents", "Chapter 1 Begin", "Chapter 2 Middle", "Chapter 3 End"] + body + \
      ["CHAPTER 1", "Begin"] + body + ["Chapter One: Lesson 1"] + body + \
      ["CHAPTER 2", "Middle"] + body + ["Step three, and the final step in the process, is this."] + body + \
      ["CHAPTER 3", "End"] + body
chunks = c.split_by_chapter_lines(txt, "Book")
titles = [t for t, _ in chunks]
check("chapters found from 'CHAPTER N' lines", any("Begin" in t for t in titles) and any("End" in t for t in titles), titles)
check("table-of-contents lines merged, not chapters", not any(t == "Chapter 2 Middle" and len(b) == 0 for t, b in chunks))
check("sentence starting 'Step three,' is not a chapter", not any(t.startswith("Step three") for t in titles), titles)

toc = ["1. The Treasure House Within You ... 19", "2. How Your Own Mind Works ... 30",
       "3. The Miracle-Working Power ... 41", "4. Mental Healings ... 55"]
txt = ["Title page"] + toc + ["The Treasure House Within You"] + body + ["How Your Own Mind Works"] + body + \
      ["The Miracle-Working Power"] + body + ["Mental Healings"] + body
chunks = c.split_by_toc_titles(txt, "Book")
check("chapters found from printed contents", chunks is not None and len(chunks) == 5, chunks and [t for t, _ in chunks])
check("no contents page -> None", c.split_by_toc_titles(["just", "text"], "B") is None)

# --- titles ---------------------------------------------------------------
check("junk metadata replaced by file-name title", c.pick_title("Microsoft Word - NEW FROG Text.doc", "Eat That Frog", "x") == "Eat That Frog")
check("metadata with subtitle preferred when it matches", c.pick_title("Atomic Habits: Tiny Changes", "Atomic Habits", "x") == "Atomic Habits: Tiny Changes")
check("download-site suffix stripped", c.pick_title("How to Fail - PDFDrive.com", "How to Fail", "x") == "How to Fail")
check("unrelated metadata loses to file name", c.pick_title("Seven naslovi", "The 7 Principles", "x") == "The 7 Principles")
check("no hint + junk metadata -> file stem", c.pick_title("Untitled", "", "stem") == "stem")

# --- headings / escaping ---------------------------------------------------
html = c.build_chapter("A <b>Title</b>", lines=["<script>alert(1)</script>", "II", "Normal text."])
check("text is escaped into the EPUB", "<script>" not in html and "&lt;script&gt;" in html)
check("roman numeral line becomes a section heading", "<h2>II</h2>" in html)

print()
if failures:
    print(f"{failures} converter test(s) failed\n")
    sys.exit(1)
print("all converter tests passed\n")
