import base64, io, json, re
from concurrent.futures import ThreadPoolExecutor
import httpx
from .common import ROLES, OLLAMA_URL, ask_openrouter
import threading
import pypdfium2 as pdfium
from docling_core.types.doc import DocItemLabel

FORMULA_PROMPT = ("Convert the formula in this image from a textbook to LaTeX. "
                  "Reply with the LaTeX only: no $$, no \\[ \\], no explanation. Keep units and symbols exactly as shown.")


def clean_latex(t):
    t = re.sub(r"```[a-zA-Z]*", "", t)                          # any ``` box, e.g. ```latex or ```markdown
    t = re.sub(r"^\s*(latex|markdown|math)\s*\n", "", t, flags=re.I)  # a leftover label on its own line
    t = re.sub(r"\$+|\\\[|\\\]|\\\(|\\\)", " ", t)              # every $, $$, \[ \] \( \) - we add our own later
    t = re.sub(r"\s+", " ", t).strip()
    return re.sub(r"\\mathrm\s*\{([^{}]*)\}",
                  lambda m: "\\mathrm{" + re.sub(r"(?<=\w) (?=\w)", "", m.group(1)) + "}", t)


def crop_formulas(pdf, out, doc):
    """Crop every formula from its page, and save an index (for conversion and for the Review screen)."""
    scale, pad = 3, 6
    found = [item for item, _ in doc.iterate_items() if item.label == DocItemLabel.FORMULA and item.prov]
    pdf_doc, pages, jobs = pdfium.PdfDocument(str(pdf)), {}, []
    (out / "formulas").mkdir(exist_ok=True)
    for n, item in enumerate(found, 1):
        prov = item.prov[0]
        if prov.page_no not in pages:
            pages[prov.page_no] = pdf_doc[prov.page_no - 1].render(scale=scale).to_pil()
        bb = prov.bbox.to_top_left_origin(page_height=doc.pages[prov.page_no].size.height)
        img = pages[prov.page_no].crop((bb.l * scale - pad, bb.t * scale - pad, bb.r * scale + pad, bb.b * scale + pad))
        name = f"f{n:03}_p{prov.page_no}.png"
        img.save(out / "formulas" / name)
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        jobs.append({"ref": item.self_ref, "hint": item.text or "", "img": name, "page": prov.page_no,
                     "png": base64.b64encode(buf.getvalue()).decode()})
    (out / "formulas_index.json").write_text(json.dumps(
        [{k: j[k] for k in ("ref", "img", "page", "hint")} for j in jobs], ensure_ascii=False), encoding="utf-8")
    return jobs


def formulas(pdf, out, doc, rt, progress, model=""):
    jobs = crop_formulas(pdf, out, doc)
    if rt["formula_mode"] == "local":  # Docling already converted them
        result = {j["ref"]: j["hint"] for j in jobs if j["hint"]}
    else:
        cloud = {"fails": 0, "off": False}
        lock = threading.Lock()

        def convert(job):
            extra = ""
            for _ in range(0 if cloud["off"] else 3):  # cloud first, unless it's been switched off
                raw = ask_openrouter("formula", [{"role": "user", "content": [
                    {"type": "text", "text": FORMULA_PROMPT + f"\nRough text reading (may be wrong): {job['hint']}" + extra},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64," + job["png"]}}]}],
                    timeout=120, fallback=False, model=model or None)
                if not raw:
                    with lock:
                        cloud["fails"] += 1
                        if cloud["fails"] >= 3 and not cloud["off"]:
                            cloud["off"] = True
                            print("  Cloud formula model unavailable - using local glm-ocr for the rest")
                    break
                cloud["fails"] = 0
                latex = clean_latex(raw)
                try:
                    latex_check(latex)
                    return job["ref"], latex
                except Exception as e:
                    extra = f"\nYour previous answer was invalid LaTeX ({e}). Fix it."
            try:  # local fallback
                r = httpx.post(OLLAMA_URL + "/api/chat", timeout=120, json={
                    "model": ROLES["formula_local"], "stream": False,
                    "messages": [{"role": "user", "content": "Formula Recognition:", "images": [job["png"]]}]})
                latex = clean_latex(r.json()["message"]["content"]) if r.status_code == 200 else ""
                if latex:
                    latex_check(latex)
                    return job["ref"], latex
            except Exception as e:
                print("  Ollama:", e)
            return job["ref"], None

        from latex2mathml.converter import convert as latex_check
        result, done = {}, 0
        with ThreadPoolExecutor(max_workers=4) as pool:
            for ref, latex in pool.map(convert, jobs):
                done += 1
                if latex:
                    result[ref] = latex
                progress("formulas", 55 + 20 * done // max(1, len(jobs)), f"{done}/{len(jobs)} formulas")
    (out / "formulas.json").write_text(json.dumps(result, indent=1, ensure_ascii=False), encoding="utf-8")
    return result