import json, re
from .common import ask_openrouter

def clean_heading(t):
    t = re.sub(r"\s+", " ", t).strip()
    words = t.split()
    if words:
        for m in re.finditer(re.escape(words[0]), t):
            i = m.start()
            if i > 0 and t[i:].startswith(t[:i].strip()):
                return t[i:]
    return t


def clean_text(t):
    return re.sub(r"\s+", " ", t).strip()


def read_items(doc):
    from docling_core.types.doc import DocItemLabel
    skip = {DocItemLabel.CAPTION, DocItemLabel.PAGE_HEADER, DocItemLabel.PAGE_FOOTER}
    items = []
    for item, _ in doc.iterate_items():
        page, ref = (item.prov[0].page_no if item.prov else 0), item.self_ref
        if item.label in (DocItemLabel.TITLE, DocItemLabel.SECTION_HEADER):
            items.append({"kind": "heading", "text": clean_heading(item.text), "page": page, "ref": ref})
        elif item.label in (DocItemLabel.PICTURE, DocItemLabel.TABLE):
            items.append({"kind": item.label.value, "text": clean_text(item.caption_text(doc)), "page": page, "ref": ref})
        elif item.label == DocItemLabel.FORMULA:
            items.append({"kind": "formula", "text": item.text, "page": page, "ref": ref})
        elif item.label not in skip and getattr(item, "text", "").strip():
            items.append({"kind": "text", "text": clean_text(item.text), "page": page, "ref": ref})
    return items


BOX_TYPES = ["objectives", "learning_tip", "questions", "key_definitions", "investigation",
             "investigation_title", "worked_example", "activity", "command_word", "term", "other_box"]
TREE_PROMPT = f"""You organise the headings of a school textbook chapter into a table of contents.
Levels: 1 = topic, 2 = chapter, 3 = section (a main lesson, e.g. "Moments"), 4 = subsection inside a section.
Some headings are not structure but titles of boxes inside a subsection. Give those "box" instead of "level",
using exactly one of: {", ".join(BOX_TYPES)}.
- "investigation_title" is the name of an experiment that follows an "investigation" heading.
- "term" is a term being defined inside a key definitions box.
- "other_box" is any other recurring feature box.
If a new section clearly starts but its section title is missing (e.g. the objectives box appears with no
section heading before it), add "missing_section": "short suggested title" to the first heading of that section.
A box is short (a few items). Headings with many items below them are sections, not boxes.
Case studies, applied-skills pages (often titled in capitals) and "Exam-style questions" are level 3 sections.
Levels must not skip (no level 4 directly after level 2).
Reply with JSON only, one entry per heading, same order:
{{"headings":[{{"id":0,"level":1}},{{"id":5,"box":"learning_tip"}}]}}"""


def structure(items, out, progress, batch_size=80, context_size=8, model=""):
    import hashlib
    heads = []
    for idx, x in enumerate(items):
        if x["kind"] != "heading":
            continue
        x["id"], x["snippet"], x["size"] = len(heads), "", 0
        parts = []
        for y in items[idx + 1:]:
            if y["kind"] == "heading":
                break
            x["size"] += 1
            if y["kind"] == "text" and not x["snippet"]:
                x["snippet"] = y["text"][:120]
            parts.append(y["text"] if y["kind"] == "text"
                         else f"[{y['kind']}: {y['text']}]" if y["kind"] in ("picture", "table")
                         else f"[formula] {y['text']}")
        x["preview"] = "\n\n".join(parts)[:1500]  # what's under this heading, for the Review screen
        heads.append(x)

    def check(data, batch, prev):
        if not isinstance(data, dict) or not isinstance(data.get("headings"), list):
            return ["no headings list"], {}
        want = {h["id"] for h in batch}
        got, problems = {}, []
        for e in data["headings"]:
            try:
                i = int(e["id"])
            except Exception:
                problems.append("an entry has no valid id")
                continue
            if i in want:  # ignore context headings if the AI repeats them
                got[i] = e
        missing = sorted(want - got.keys())
        if missing:
            problems.append(f"missing ids: {missing[:20]}")
        for h in batch:
            e = got.get(h["id"])
            if not e:
                continue
            if e.get("missing_section"):
                prev = 3
            if "box" in e:
                if e["box"] not in BOX_TYPES:
                    problems.append(f"id {h['id']}: unknown box '{e['box']}'")
                elif e["box"] not in ("term", "investigation_title") and h["size"] > 15:
                    problems.append(f"id {h['id']}: '{h['text']}' has {h['size']} items below it, "
                                    "too long for a box; make it a level 3 section")
                continue
            level = e.get("level")
            if level not in (1, 2, 3, 4):
                problems.append(f"id {h['id']}: needs a level 1-4 or a box")
            elif prev and level > prev + 1:  # the document's first heading may be any level
                problems.append(f"id {h['id']}: level {level} right after level {prev} skips a level")
            else:
                prev = level
        return problems, got

    def last_level(decided, prev):
        for e in decided:
            if e.get("missing_section"):
                prev = 3
            if "level" in e and "box" not in e:
                prev = e["level"]
        return prev

    def describe(e):
        return f"box {e['box']}" if "box" in e else f"level {e.get('level')}"

    cache_file = out / "structure.json"
    cache = json.loads(cache_file.read_text(encoding="utf-8")) if cache_file.exists() else {}
    cache = cache.get("batches", {})  # old single-answer caches are simply ignored
    got, prev = {}, 0
    batches = [heads[i:i + batch_size] for i in range(0, len(heads), batch_size)]

    for n, batch in enumerate(batches, 1):
        key = hashlib.sha1(json.dumps([h["text"] for h in batch]).encode()).hexdigest()
        pct = 35 + 20 * (n - 1) // len(batches)
        if key in cache:
            part = {int(k): v for k, v in cache[key].items()}
            progress("structure", pct, f"batch {n}/{len(batches)}: using saved answer")
        else:
            start_id = batch[0]["id"]
            context = "\n".join(f'{h["id"]}. {h["text"]}  -> {describe(got[h["id"]])}'
                                for h in heads[max(0, start_id - context_size):start_id])
            listing = "\n".join(f'{h["id"]}. [p{h["page"]}] {h["text"]}   ({h["size"]} items below) | next text: {h["snippet"]}'
                                for h in batch)
            user = (f"Earlier headings, already decided (context only, do NOT include them in your reply):\n{context}\n\n"
                    if context else "") + f"Classify these headings:\n{listing}"
            messages = [{"role": "system", "content": TREE_PROMPT}, {"role": "user", "content": user}]
            for attempt in range(1, 4):
                progress("structure", pct, f"batch {n}/{len(batches)}: asking AI about {len(batch)} headings (attempt {attempt})")
                text = ask_openrouter("structure", messages, model=model or None)
                try:
                    problems, part = check(json.loads(text[text.index("{"): text.rindex("}") + 1]), batch, prev)
                except Exception:
                    problems, part = ["reply was not valid JSON"], {}
                if not problems:
                    break
                print("  Structure problems:", problems)
                messages += [{"role": "assistant", "content": text},
                             {"role": "user", "content": "Fix these problems and reply with the full JSON only: " + "; ".join(problems)}]
            else:
                raise RuntimeError(f"Could not get a valid structure for batch {n} after 3 tries")
            cache[key] = part
            cache_file.write_text(json.dumps({"batches": cache}, indent=1, ensure_ascii=False), encoding="utf-8")
        got.update(part)
        prev = last_level([part[h["id"]] for h in batch], prev)

    # Save the headings + AI decisions for the Review screen, then apply the teacher's edits on top
    (out / "headings.json").write_text(json.dumps(
        [{"id": h["id"], "text": h["text"], "page": h["page"], "size": h["size"], "ai": got[h["id"]],
          "preview": h.get("preview", "")} for h in heads],
        ensure_ascii=False), encoding="utf-8")
    edits_file = out / "edits.json"
    for k, e in (json.loads(edits_file.read_text(encoding="utf-8")) if edits_file.exists() else {}).items():
        i = int(k)
        if i not in got:
            continue
        d = dict(got[i])
        if "level" in e:
            d.pop("box", None)
            d["level"] = int(e["level"])
        elif "box" in e:
            d.pop("level", None)
            d["box"] = e["box"]
        if e.get("title"):
            d["title"] = e["title"]
        if e.get("section_title") and d.get("missing_section"):
            d["missing_section"], d["section_edited"] = e["section_title"], True
        got[i] = d

    tree, current, box = [], None, None

    def new_node(level, title, page):
        node = {"level": level, "title": title, "page": page, "blocks": []}
        tree.append(node)
        return node

    for x in items:
        if x["kind"] == "heading":
            e = got[x["id"]]
            if e.get("missing_section"):
                current, box = new_node(3, e["missing_section"] + ("" if e.get("section_edited") else " (suggested)"), x["page"]), None
            if "box" in e:
                if e["box"] in ("term", "investigation_title"):
                    current = current or new_node(1, "(before first heading)", x["page"])
                    current["blocks"].append({"kind": "text", "text": e.get("title") or x["text"], "page": x["page"], "box": box, "ref": x["ref"]})
                else:
                    box = e["box"]
                continue
            current, box = new_node(e["level"], e.get("title") or x["text"], x["page"]), None
            continue
        current = current or new_node(1, "(before first heading)", x["page"])
        current["blocks"].append({k: x[k] for k in ("kind", "text", "page", "ref")} | {"box": box})
    (out / "tree.json").write_text(json.dumps(tree, indent=1, ensure_ascii=False), encoding="utf-8")
    return tree