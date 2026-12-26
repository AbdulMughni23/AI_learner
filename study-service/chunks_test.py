import json, re, shutil, sys
from pathlib import Path

from docling_core.types.doc import DoclingDocument, RefItem

HERE = Path(__file__).parent
OUT = HERE / "parse_out"
doc = DoclingDocument.load_from_json(OUT / "chapter.json")
tree = json.loads((OUT / "tree.json").read_text(encoding="utf-8"))
formulas = {f["ref"]: f["latex"] for f in json.loads((OUT / "formulas.json").read_text(encoding="utf-8")).values() if f.get("ok")}
FIG_DIR = OUT / "figures"
FIG_DIR.mkdir(exist_ok=True)
MAX_WORDS = 350
FIG_LETTER = re.compile(r"(?i:fig)\.?\s*([A-Z])(?![a-z])")  # "fig B", "figB", "fig. B"

def tidy_latex(t):
    t = re.sub(r"(?<=[\d.]) +(?=[\d.])", "", t)     # 5. 8 -> 5.8,  0. 2 0 -> 0.20
    t = re.sub(r"\s*([_^])\s*", r"\1", t)            # W _ {1} -> W_{1}
    t = re.sub(r"(\\[a-zA-Z]+)\s+\{", r"\1{", t)     # \frac {a} -> \frac{a}
    t = re.sub(r"\}\s+\{", "}{", t)                  # \frac{a} {b} -> \frac{a}{b}
    return re.sub(r"\s{2,}", " ", t).strip()


def tidy_caption(t):
    return re.sub(r"^(?i:fig)\s*([A-Z])\s*(?=\S)", r"fig \1 ", t)  # figC Balanced -> fig C Balanced

used, letters, chunks = set(), {}, []


def resolve(ref):
    return RefItem(cref=ref).resolve(doc)


def save_figure(ref, page, caption):
    m = FIG_LETTER.match(caption)
    letter = m.group(1) if m else None
    base = f"FIG-{page}-{letter or 'X'}"
    fid, k = base, 2
    while fid in used:  # keep ids unique
        fid, k = f"{base}{k}", k + 1
    used.add(fid)
    item = resolve(ref)
    uri = str(item.image.uri) if getattr(item, "image", None) else ""
    src = Path(uri.replace("file:///", "").replace("file://", ""))
    if uri and not src.is_absolute():
        src = OUT / src
    if uri and src.exists():
        shutil.copy(src, FIG_DIR / f"{fid}.png")
    else:
        print("  no image file for", fid)
    return fid, letter


def emit(path, section, box, lines, figs, page):
    header = " › ".join(path) + (f"  [{box}]" if box else "")
    body = "\n\n".join(lines)
    chunks.append({"id": len(chunks), "path": path, "section": section, "box": box, "page": page,
                   "text": header + "\n\n" + body, "figures": figs, "mentions": [],
                   "words": len(body.split())})


path = []
for node in tree:
    path = path[: node["level"] - 1] + [node["title"]]
    section = path[2] if len(path) >= 3 else path[-1]  # the L3 section this belongs to
    letters.setdefault(section, {})
    exam = node["title"].lower().startswith("exam-style")

    # Group blocks: main text, and each box run, become separate parts
    parts = []
    for b in node["blocks"]:
        new = not parts or parts[-1]["box"] != b["box"]
        if exam and b["kind"] == "text" and re.match(r"^\d{1,2}\s", b["text"]):
            new = True  # each exam question starts a new chunk
        if new:
            parts.append({"box": b["box"], "blocks": []})
        parts[-1]["blocks"].append(b)

    for part in parts:
        lines, figs, words, page = [], [], 0, None
        for b in part["blocks"]:
            if b["kind"] == "formula":
                line = "$$" + tidy_latex(formulas.get(b.get("ref"), b["text"])) + "$$"
            elif b["kind"] == "picture":
                fid, letter = save_figure(b["ref"], b["page"], b["text"])
                if letter:
                    letters[section][letter] = fid
                figs.append(fid)
                line = f"[{fid}: {tidy_caption(b['text']) or 'figure'}]"
            elif b["kind"] == "table":
                try:
                    md = resolve(b["ref"]).export_to_markdown(doc)
                except Exception:
                    md = ""
                line = f"[TABLE p{b['page']}: {b['text']}]\n{md}"
            else:
                line = b["text"]
            n = len(line.split())
            if lines and words + n > MAX_WORDS:  # split at a paragraph boundary
                emit(path, section, part["box"], lines, figs, page)
                lines, figs, words, page = [], [], 0, None
            lines.append(line)
            words += n
            page = page or b["page"]
        if lines:
            emit(path, section, part["box"], lines, figs, page)

# Cross-references: "fig B" in the text -> that section's fig B
for c in chunks:
    for letter in FIG_LETTER.findall(c["text"]):
        fid = letters.get(c["section"], {}).get(letter)
        if fid and fid not in c["figures"] and fid not in c["mentions"]:
            c["mentions"].append(fid)

(OUT / "chunks.json").write_text(json.dumps(chunks, indent=1, ensure_ascii=False), encoding="utf-8")

# Summary
w = [c["words"] for c in chunks]
boxes = {}
for c in chunks:
    boxes[c["box"] or "main text"] = boxes.get(c["box"] or "main text", 0) + 1
print(f"{len(chunks)} chunks | words min {min(w)}, avg {sum(w) // len(w)}, max {max(w)} | {len(used)} figures saved")
print("By type:", boxes)
print("Chunks with cross-references:", sum(1 for c in chunks if c["mentions"]))

# Show the chunks of one subsection, e.g.:  python chunks_test.py "Principle of moments"
if len(sys.argv) > 1:
    for c in chunks:
        if c["path"][-1].lower() == sys.argv[1].lower():
            print("\n" + "=" * 70 + f"\nchunk {c['id']}  figures={c['figures']}  mentions={c['mentions']}\n" + c["text"])