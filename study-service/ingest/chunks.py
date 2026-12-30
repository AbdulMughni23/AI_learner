import json, re, shutil
from pathlib import Path

MAX_WORDS = 350
FIG_LETTER = re.compile(r"(?i:fig)\.?\s*([A-Z])(?![a-z])")


def tidy_latex(t):
    t = re.sub(r"(?<=[\d.]) +(?=[\d.])", "", t)
    t = re.sub(r"\s*([_^])\s*", r"\1", t)
    t = re.sub(r"(\\[a-zA-Z]+)\s+\{", r"\1{", t)
    t = re.sub(r"\}\s+\{", "}{", t)
    t = t.replace("$", " ")  # stray $ inside a formula (OCR joined two formulas)
    t = re.sub(r"\b(?:[A-Za-z] ){3,}[A-Za-z]\b", lambda m: m.group(0).replace(" ", ""), t)  # a c c e l -> accel
    return re.sub(r"\s{2,}", " ", t).strip()


def tidy_caption(t):
    return re.sub(r"^(?i:fig)\s*([A-Z])\s*(?=\S)", r"fig \1 ", t)


def make_chunks(out, doc, tree, formula_latex):
    from docling_core.types.doc import RefItem
    fig_dir = out / "figures"
    fig_dir.mkdir(exist_ok=True)
    used, letters, chunks = set(), {}, []
    fe = out / "figure_edits.json"
    fedits = json.loads(fe.read_text(encoding="utf-8")) if fe.exists() else {}
    removed, captions, fig_index = set(fedits.get("remove", [])), fedits.get("captions", {}), []
    fr = out / "formula_removed.json"
    not_formulas = set(json.loads(fr.read_text(encoding="utf-8"))) if fr.exists() else set()

    def save_figure(ref, page, caption):
        m = FIG_LETTER.match(caption)
        letter = m.group(1) if m else None
        base = f"FIG-{page}-{letter or 'X'}"
        fid, k = base, 2
        while fid in used:
            fid, k = f"{base}{k}", k + 1
        used.add(fid)
        item = RefItem(cref=ref).resolve(doc)
        uri = str(item.image.uri) if getattr(item, "image", None) else ""
        src = Path(uri.replace("file:///", "").replace("file://", ""))
        if uri and not src.is_absolute():
            src = out / src
        if uri and src.exists():
            shutil.copy(src, fig_dir / f"{fid}.png")
        return fid, letter

    def emit(path, section, box, lines, figs, page):
        body = "\n\n".join(lines)
        chunks.append({"id": len(chunks), "path": path, "section": section, "box": box, "page": page,
                       "text": " › ".join(path) + (f"  [{box}]" if box else "") + "\n\n" + body,
                       "figures": figs, "mentions": [], "words": len(body.split())})

    path = []
    for node in tree:
        path = path[: node["level"] - 1] + [node["title"]]
        section = path[2] if len(path) >= 3 else path[-1]
        letters.setdefault(section, {})
        exam = node["title"].lower().startswith("exam-style")
        parts = []
        for b in node["blocks"]:
            new = not parts or parts[-1]["box"] != b["box"]
            if exam and b["kind"] == "text" and re.match(r"^\d{1,2}\s", b["text"]):
                new = True
            if new:
                parts.append({"box": b["box"], "blocks": []})
            parts[-1]["blocks"].append(b)
        for part in parts:
            lines, figs, words, page = [], [], 0, None
            for b in part["blocks"]:
                if b["kind"] == "formula":
                    if b["ref"] in not_formulas:  # teacher marked it "not a formula": leave it out
                        continue
                    line = "$$" + tidy_latex(formula_latex.get(b["ref"], b["text"])) + "$$"
                elif b["kind"] == "picture":
                    caption = captions.get(b["ref"], b["text"])
                    fid, letter = save_figure(b["ref"], b["page"], caption)
                    fig_index.append({"ref": b["ref"], "id": fid, "page": b["page"], "caption": caption,
                                      "removed": b["ref"] in removed})
                    if b["ref"] in removed:  # teacher removed it: keep the file for Review, leave it out of the chunks
                        continue
                    if letter:
                        letters[section][letter] = fid
                    figs.append(fid)
                    line = f"[{fid}: {tidy_caption(caption) or 'figure'}]"
                elif b["kind"] == "table":
                    try:
                        md = RefItem(cref=b["ref"]).resolve(doc).export_to_markdown(doc)
                    except Exception:
                        md = ""
                    line = f"[TABLE p{b['page']}: {b['text']}]\n{md}"
                else:
                    line = b["text"]
                n = len(line.split())
                if lines and words + n > MAX_WORDS:
                    emit(path, section, part["box"], lines, figs, page)
                    lines, figs, words, page = [], [], 0, None
                lines.append(line)
                words += n
                page = page or b["page"]
            if lines:
                emit(path, section, part["box"], lines, figs, page)

    for c in chunks:
        for letter in FIG_LETTER.findall(c["text"]):
            fid = letters.get(c["section"], {}).get(letter)
            if fid and fid not in c["figures"] and fid not in c["mentions"]:
                c["mentions"].append(fid)
    (out / "figures_index.json").write_text(json.dumps(fig_index, ensure_ascii=False), encoding="utf-8")
    (out / "chunks.json").write_text(json.dumps(chunks, indent=1, ensure_ascii=False), encoding="utf-8")
    return chunks
