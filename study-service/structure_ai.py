import json, os, re, time
from pathlib import Path

import httpx
from dotenv import load_dotenv
from docling_core.types.doc import DocItemLabel, DoclingDocument

HERE = Path(__file__).parent
load_dotenv(HERE.parent / ".env")
ROLES = json.loads((HERE / "roles.json").read_text())
doc = DoclingDocument.load_from_json(HERE / "parse_out" / "chapter.json")

BOX_TYPES = ["objectives", "learning_tip", "questions", "key_definitions", "investigation",
             "investigation_title", "worked_example", "activity", "command_word", "term", "other_box"]


def clean_heading(t):
    t = re.sub(r"\s+", " ", t).strip()
    words = t.split()
    if words:  # "X X" or "Acceleration rede Acceleration redefined" -> keep the full copy
        for m in re.finditer(re.escape(words[0]), t):
            i = m.start()
            if i > 0 and t[i:].startswith(t[:i].strip()):
                return t[i:]
    return t


def clean_text(t):
    return re.sub(r"\s+", " ", t).strip()


# 1. Everything in reading order, each remembering its Docling reference
SKIP = {DocItemLabel.CAPTION, DocItemLabel.PAGE_HEADER, DocItemLabel.PAGE_FOOTER}
items = []
for item, _ in doc.iterate_items():
    page = item.prov[0].page_no if item.prov else 0
    ref = item.self_ref
    if item.label in (DocItemLabel.TITLE, DocItemLabel.SECTION_HEADER):
        items.append({"kind": "heading", "text": clean_heading(item.text), "page": page, "ref": ref})
    elif item.label in (DocItemLabel.PICTURE, DocItemLabel.TABLE):
        items.append({"kind": item.label.value, "text": clean_text(item.caption_text(doc)), "page": page, "ref": ref})
    elif item.label == DocItemLabel.FORMULA:
        items.append({"kind": "formula", "text": item.text, "page": page, "ref": ref})
    elif item.label not in SKIP and getattr(item, "text", "").strip():
        items.append({"kind": "text", "text": clean_text(item.text), "page": page, "ref": ref})

# 2. Headings with the first line of text under each, for context
heads = []
for idx, x in enumerate(items):
    if x["kind"] != "heading":
        continue
    x["id"] = len(heads)
    x["snippet"] = ""
    x["size"] = 0
    for y in items[idx + 1:]:
        if y["kind"] == "heading":
            break
        x["size"] += 1
        if y["kind"] == "text":
            x["snippet"] = y["text"][:120]
            break
    heads.append(x)

listing = "\n".join(f'{h["id"]}. [p{h["page"]}] {h["text"]}   ({h["size"]} items below) | next text: {h["snippet"]}' for h in heads)

PROMPT = f"""You organise the headings of a school textbook chapter into a table of contents.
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


def ask(messages):
    print("  Waiting for the model...", flush=True)
    text, t0 = "", time.time()
    with httpx.stream(
        "POST",
        "https://openrouter.ai/api/v1/chat/completions",
        headers={"Authorization": "Bearer " + os.environ["OPENROUTER_API_KEY"]},
        json={"model": ROLES["structure"], "messages": messages, "temperature": 0, "stream": True},
        timeout=300,
    ) as r:
        if r.status_code != 200:
            r.read()
            raise SystemExit(f"OpenRouter error {r.status_code}: {r.text}")
        for line in r.iter_lines():
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            try:
                text += json.loads(data)["choices"][0]["delta"].get("content") or ""
            except Exception:
                continue
            print(f"\r  Receiving answer: {len(text)} characters, {time.time() - t0:.0f} s", end="", flush=True)
    print()
    return text


def check(data):
    if not isinstance(data, dict) or not isinstance(data.get("headings"), list):
        return ["no headings list"], {}
    got, problems = {}, []
    for e in data["headings"]:
        try:
            got[int(e["id"])] = e
        except Exception:
            problems.append("an entry has no valid id")
    missing = [i for i in range(len(heads)) if i not in got]
    if missing:
        problems.append(f"missing ids: {missing[:20]}")
    prev = 0
    for i in range(len(heads)):
        e = got.get(i)
        if not e:
            continue
        if e.get("missing_section"):
            prev = 3
        if "box" in e:
            if e["box"] not in BOX_TYPES:
                problems.append(f"id {i}: unknown box '{e['box']}'")
            elif e["box"] not in ("term", "investigation_title") and heads[i]["size"] > 15:
                problems.append(f"id {i}: '{heads[i]['text']}' has {heads[i]['size']} items below it, "
                                "too long for a box; make it a level 3 section")
            continue
        level = e.get("level")
        if level not in (1, 2, 3, 4):
            problems.append(f"id {i}: needs a level 1-4 or a box")
        elif level > prev + 1:
            problems.append(f"id {i}: level {level} right after level {prev} skips a level")
        else:
            prev = level
    return problems, got


# 3. Ask, check, retry (max 3), or reuse the saved answer if the headings haven't changed
def decide():
    messages = [{"role": "system", "content": PROMPT}, {"role": "user", "content": listing}]
    start = time.time()
    for attempt in range(1, 4):
        text = ask(messages)
        try:
            problems, got = check(json.loads(text[text.index("{"): text.rindex("}") + 1]))
        except Exception:
            problems, got = ["reply was not valid JSON"], {}
        if not problems:
            print(f"Structure decided in {time.time() - start:.0f} s (attempt {attempt})\n")
            return got
        print(f"Attempt {attempt} failed:", problems)
        messages += [{"role": "assistant", "content": text},
                     {"role": "user", "content": "Fix these problems and reply with the full JSON only: " + "; ".join(problems)}]
    raise SystemExit("Could not get a valid structure after 3 tries")


CACHE = HERE / "parse_out" / "structure.json"
titles = [h["text"] for h in heads]
saved = json.loads(CACHE.read_text(encoding="utf-8")) if CACHE.exists() else {}
if saved.get("titles") == titles:
    got = {int(k): v for k, v in saved["got"].items()}
    print("Using saved structure (no AI call)\n")
else:
    got = decide()
    CACHE.write_text(json.dumps({"titles": titles, "got": got}, indent=1, ensure_ascii=False), encoding="utf-8")

# 4. Build the tree and attach content
tree, current, box = [], None, None


def new_node(level, title, page):
    node = {"level": level, "title": title, "page": page, "blocks": []}
    tree.append(node)
    return node


for x in items:
    if x["kind"] == "heading":
        e = got[x["id"]]
        if e.get("missing_section"):
            current, box = new_node(3, e["missing_section"] + " (suggested)", x["page"]), None
        if "box" in e:
            if e["box"] in ("term", "investigation_title"):
                if current is None:
                    current = new_node(1, "(before first heading)", x["page"])
                current["blocks"].append({"kind": "text", "text": x["text"], "page": x["page"], "box": box, "ref": x["ref"]})
            else:
                box = e["box"]
            continue
        current, box = new_node(e["level"], x["text"], x["page"]), None
        continue
    if current is None:
        current = new_node(1, "(before first heading)", x["page"])
    current["blocks"].append({**x, "box": box})

# 5. Show and save
for node in tree:
    kinds = [b["kind"] for b in node["blocks"]]
    boxes = sorted({b["box"] for b in node["blocks"] if b["box"]})
    line = (f"{'    ' * (node['level'] - 1)}L{node['level']} {node['title']}  (p{node['page']}) - "
            f"{kinds.count('text')} paras, {kinds.count('picture')} figs, {kinds.count('formula')} formulas")
    print(line + (f"  | boxes: {', '.join(boxes)}" if boxes else ""))

(HERE / "parse_out" / "tree.json").write_text(json.dumps(tree, indent=1, ensure_ascii=False), encoding="utf-8")
print("\nSaved parse_out/tree.json")