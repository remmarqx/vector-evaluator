"""The Vector Metrics doc, as the docs connector returns it, -> its plain text and revision, so /metric-check can tell
whether it changed: python3 scripts/doc_text.py <connector output file> <text file>  (Windows: python ...)
Prints the doc's revision (e.g. "rev 21")."""
import html
import re
import sys

raw = open(sys.argv[1], encoding="utf-8").read()
rev = re.search(r'"rev":\s*(\d+)', raw)
s = raw.split('"xml":"', 1)[-1].split('","complete"')[0]
s = s.replace("\\n", "\n").replace('\\"', '"')
s = re.sub(r"<(/?)(paragraph|heading|row|item)[^>]*>", "\n", s)
s = re.sub(r"</cell>", " | ", s)
s = re.sub(r"<date [^>]*/>|<mention [^>]*/>", "", s)  # (the byline's date and author change without the metrics changing)
s = html.unescape(re.sub(r"<[^>]+>", "", s))
s = re.sub(r"\n\s*\|\s*\n", " | ", s)
s = re.sub(r"[ \t]+\n", "\n", re.sub(r"\n\s*\n+", "\n", s)).strip() + "\n"
with open(sys.argv[2], "w", encoding="utf-8", newline="\n") as f:
    f.write(s)
print(f"rev {rev.group(1) if rev else '?'}")
