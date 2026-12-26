import base64, io, json, os, re, sys, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pypdfium2 as pdfium
from dotenv import load_dotenv
from docling_core.types.doc import DocItemLabel, DoclingDocument
from latex2mathml.converter import convert as latex_check

HERE = Path(__file__).parent
load_dotenv(HERE.parent / ".env")
ROLES = json.loads((HERE / "roles.json").read_text())
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")  # Docker: http://ollama:11434
OUT = HERE / "parse_out"
(OUT / "formulas").mkdir(exist_ok=True)
SCALE, PAD = 3, 6  # render at 3x (216 dpi), with a small margin around each formula

pdf = pdfium.PdfDocument(sys.argv[1])
doc = DoclingDocument.load_from_json(OUT / "chapter.json")

# 1. Crop every formula from its page
pages, jobs = {}, []
for item, _ in doc.iterate_items():
    if item.label != DocItemLabel.FORMULA or not item.prov:
        continue
    prov = item.prov[0]
    if prov.page_no not in pages:
        pages[prov.page_no] = pdf[prov.page_no - 1].render(scale=SCALE).to_pil()
    bb = prov.bbox.to_top_left_origin(page_height=doc.pages[prov.page_no].size.height)
    img = pages[prov.page_no].crop((bb.l * SCALE - PAD, bb.t * SCALE - PAD, bb.r * SCALE + PAD, bb.b * SCALE + PAD))
    n = len(jobs) + 1
    img.save(OUT / "formulas" / f"f{n:03}_p{prov.page_no}.png")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    jobs.append({"n": n, "ref": item.self_ref, "page": prov.page_no,
                 "hint": item.text or "", "png": base64.b64encode(buf.getvalue()).decode()})
print(f"Cropped {len(jobs)} formulas\n")

PROMPT = ("Convert the formula in this image from a physics textbook to LaTeX. "
          "Reply with the LaTeX only: no $$, no \\[ \\], no explanation. "
          "Keep units and symbols exactly as shown.")


def ask(job, extra=""):
    content = [{"type": "text", "text": PROMPT + f"\nRough text reading (may be wrong): {job['hint']}" + extra},
               {"type": "image_url", "image_url": {"url": "data:image/png;base64," + job["png"]}}]
    for wait in (0, 3, 8):  # back off briefly; the local model takes over if it stays down
        time.sleep(wait)
        r = httpx.post("https://openrouter.ai/api/v1/chat/completions",
                       headers={"Authorization": "Bearer " + os.environ["OPENROUTER_API_KEY"]},
                       json={"model": ROLES["formula"], "temperature": 0,
                             "messages": [{"role": "user", "content": content}]},
                       timeout=120)
        if r.status_code == 200:
            return r.json()["choices"][0]["message"]["content"]
        if r.status_code not in (429, 502, 503):  # busy or temporarily down: wait and retry
            print(f"\n  OpenRouter error {r.status_code}: {r.text[:300]}", flush=True)
            return ""
    return ""


# def clean(t):
#     t = re.sub(r"^```(?:latex)?|```$", "", t.strip()).strip()
#     return re.sub(r"^\$\$|\$\$$|^\\\[|\\\]$|^\$|\$$", "", t).strip()

def ask_local(job):
    try:
        r = httpx.post(OLLAMA_URL + "/api/chat", timeout=120, json={
            "model": ROLES["formula_local"], "stream": False,
            "messages": [{"role": "user", "content": "Formula Recognition:", "images": [job["png"]]}],
        })
        return r.json()["message"]["content"] if r.status_code == 200 else ""
    except Exception as e:
        print(f"\n  Ollama error: {e}", flush=True)
        return ""


def clean(t):
    t = re.sub(r"^```(?:latex)?|```$", "", t.strip()).strip()
    t = re.sub(r"^\$\$|\$\$$|^\\\[|\\\]$|^\$|\$$", "", t).strip()
    # \mathrm {s p e e d} -> \mathrm{speed}
    return re.sub(r"\\mathrm\s*\{([^{}]*)\}",
                  lambda m: "\\mathrm{" + re.sub(r"(?<=\w) (?=\w)", "", m.group(1)) + "}", t)

def convert(job):
    extra = ""
    for attempt in range(1, 4):  # 1) cloud, up to 3 tries
        raw = ask(job, extra)
        if not raw:
            break  # cloud down: go straight to local
        latex = clean(raw)
        try:
            latex_check(latex)
            return job["n"], {"ref": job["ref"], "page": job["page"], "latex": latex, "ok": True, "source": "cloud"}
        except Exception as e:
            extra = f"\nYour previous answer was invalid LaTeX ({e}). Fix it."
    latex = clean(ask_local(job))  # 2) local fallback
    try:
        if latex:
            latex_check(latex)
            return job["n"], {"ref": job["ref"], "page": job["page"], "latex": latex, "ok": True, "source": "local"}
    except Exception:
        pass
    return job["n"], {"ref": job["ref"], "page": job["page"], "latex": job["hint"], "ok": False, "source": "none"}


# 2. Convert, 4 at a time, with live progress
results, done, start = {}, 0, time.time()
with ThreadPoolExecutor(max_workers=4) as pool:
    for n, res in pool.map(convert, jobs):
        results[n] = res
        done += 1
        mark = res["source"] if res["ok"] else "FAIL"
        print(f"[{done}/{len(jobs)}] {mark} p{res['page']}  {res['latex'][:70]}", flush=True)

(OUT / "formulas.json").write_text(json.dumps(results, indent=1, ensure_ascii=False), encoding="utf-8")
fails = sum(not r["ok"] for r in results.values())
print(f"\nDone in {time.time() - start:.0f} s, {fails} failed. Saved parse_out/formulas.json")