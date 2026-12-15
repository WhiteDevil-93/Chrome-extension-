"""Regenerate the maintained HTML reading aids without third-party packages."""

from __future__ import annotations

import argparse
import html
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCES = [ROOT / "docs" / "architecture.md", ROOT / "docs" / "operator-workflow.md"]
STYLE = """
body { font-family: sans-serif; max-width: 1000px; margin: 20px auto; padding: 20px; line-height: 1.5; }
h1 { border-bottom: 2px solid #ccc; padding-bottom: 10px; }
table { border-collapse: collapse; width: 100%; margin: 20px 0; }
th, td { border: 1px solid #ccc; padding: 8px; text-align: left; vertical-align: top; }
th { background: #f0f0f0; }
code { background: #f5f5f5; padding: 2px 4px; border-radius: 3px; }
pre { background: #f5f5f5; padding: 12px; overflow-x: auto; }
pre code { padding: 0; }
""".strip()


def inline(text: str) -> str:
    parts = re.split(r"(`[^`]+`)", text)
    rendered = []
    for part in parts:
        if part.startswith("`") and part.endswith("`"):
            rendered.append(f"<code>{html.escape(part[1:-1])}</code>")
            continue
        value = html.escape(part)
        value = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", value)
        # RT-DOCS: single asterisks survived as literal asterisks, so "re-presenting
        # the *same* URL" printed the stars at the operator instead of emphasising
        # the word that distinguishes the two terminal states. Runs after ** so a
        # bold pair is never half-consumed, and the lookarounds keep a stray star
        # (a glob, a footnote) from starting emphasis across a space or a word edge.
        value = re.sub(r"(?<![*\w])\*([^*\s][^*]*?)\*(?![*\w])", r"<em>\1</em>", value)
        value = re.sub(r"\[([^]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', value)
        rendered.append(value)
    return "".join(rendered)


def cells(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def render(markdown: str, title: str) -> str:
    lines = [re.sub(r"[ \t]+$", "", line) for line in markdown.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    body = []
    paragraph = []

    def flush_paragraph():
        if paragraph:
            body.append(f"<p>{inline(' '.join(paragraph))}</p>")
            paragraph.clear()

    index = 0
    while index < len(lines):
        line = lines[index]
        stripped = line.strip()
        if not stripped:
            flush_paragraph()
            index += 1
            continue
        if stripped.startswith("```"):
            flush_paragraph()
            language = stripped[3:].strip()
            code = []
            index += 1
            while index < len(lines) and not lines[index].strip().startswith("```"):
                code.append(lines[index])
                index += 1
            index += 1
            class_name = ' class="mermaid"' if language == "mermaid" else ""
            body.append(f"<pre{class_name}><code>{html.escape(chr(10).join(code))}</code></pre>")
            continue
        heading = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if heading:
            flush_paragraph()
            level = len(heading[1])
            body.append(f"<h{level}>{inline(heading[2])}</h{level}>")
            index += 1
            continue
        if re.match(r"^[-*_]{3,}$", stripped):
            flush_paragraph()
            body.append("<hr>")
            index += 1
            continue
        if stripped.startswith("|") and index + 1 < len(lines) and re.match(
                r"^\|?[\s:|-]+\|?$", lines[index + 1]):
            flush_paragraph()
            headers = cells(line)
            index += 2
            rows = []
            while index < len(lines) and lines[index].strip().startswith("|"):
                rows.append(cells(lines[index]))
                index += 1
            head = "".join(f"<th>{inline(cell)}</th>" for cell in headers)
            body_rows = []
            for row in rows:
                body_rows.append("<tr>" + "".join(
                    f"<td>{inline(cell)}</td>" for cell in row) + "</tr>")
            body.append(f"<table><thead><tr>{head}</tr></thead><tbody>{''.join(body_rows)}</tbody></table>")
            continue
        list_match = re.match(r"^(?:\d+\.|[-*])\s+", stripped)
        if list_match:
            flush_paragraph()
            ordered = stripped[0].isdigit()
            items = []
            while index < len(lines):
                item = lines[index].strip()
                match = re.match(r"^(?:\d+\.|[-*])\s+(.*)$", item)
                if not match or item[0].isdigit() != ordered:
                    break
                text = match[1]
                index += 1
                # RT-DOCS: a wrapped bullet carries its sentence on to the next
                # lines, indented under the marker. The first version of this loop
                # read only the marker line, so `docs/architecture.md`'s "Hub item
                # states" list closed early and the rest of each bullet reappeared
                # as a paragraph starting mid-sentence ("URL is a reasonable next
                # move"). Only an INDENTED, non-blank line continues the item, so a
                # list followed directly by an unindented paragraph still ends here.
                while index < len(lines):
                    raw = lines[index]
                    cont = raw.strip()
                    if not cont or not raw[:1].isspace():
                        break
                    text += " " + cont
                    index += 1
                items.append(f"<li>{inline(text)}</li>")
            tag = "ol" if ordered else "ul"
            body.append(f"<{tag}>{''.join(items)}</{tag}>")
            continue
        if stripped.startswith(">"):
            flush_paragraph()
            body.append(f"<blockquote>{inline(stripped[1:].strip())}</blockquote>")
            index += 1
            continue
        paragraph.append(stripped)
        index += 1
    flush_paragraph()
    return ("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"UTF-8\">\n"
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">\n"
            f"<meta name=\"generator\" content=\"scripts/render_docs.py\">\n<title>{html.escape(title)}</title>\n"
            f"<style>{STYLE}</style>\n</head>\n<body>\n" + "\n".join(body) + "\n</body>\n</html>\n")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="fail if generated HTML differs")
    args = parser.parse_args()
    failed = False
    for source in SOURCES:
        title = source.read_text(encoding="utf-8").splitlines()[0].removeprefix("#").strip()
        generated = render(source.read_text(encoding="utf-8"), title)
        target = source.with_suffix(".html")
        if args.check:
            if not target.is_file() or target.read_text(encoding="utf-8") != generated:
                print(f"STALE {target.relative_to(ROOT).as_posix()}")
                failed = True
            else:
                print(f"PASS {target.relative_to(ROOT).as_posix()}")
        else:
            target.write_text(generated, encoding="utf-8", newline="\n")
            print(f"WROTE {target.relative_to(ROOT).as_posix()}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
