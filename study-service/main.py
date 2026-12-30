import json, os, re, io, base64
from pathlib import Path

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

HERE = Path(__file__).parent
load_dotenv(HERE.parent / ".env")
ROLES = json.loads((HERE / "roles.json").read_text())
app = FastAPI()

FORMAT = ('{"questions":[{"question":"...","options":["A","B","C","D"],'
          '"answer":"exact text of the correct option","source":1,"calc":""}]}')


class Chunk(BaseModel):
    id: int | str = 0  # numbers for workspace uploads, "p<part>:<chunk>" for library chunks
    title: str
    text: str


class QuizRequest(BaseModel):
    context: str = ""
    difficulty: str = "standard"
    examples: list[str] = []
    model: str = ""
    chunks: list[Chunk]
    count: int = 3
    avoid: list[str] = []


class EditRequest(BaseModel):
    model: str = ""
    chunk: Chunk
    question: dict
    instruction: str


import asyncio
from ingest.common import ask_openrouter  # cloud call + local fallback


async def ask(role, messages, model=""):
    if os.environ.get("SHOW_PROMPTS", "1") == "1":  # set SHOW_PROMPTS=0 in .env to hide
        print("\n" + "=" * 30 + f" PROMPT ({role}) " + "=" * 30)
        for m in messages:
            content = m["content"] if isinstance(m["content"], str) else "[text + image]"
            print(f"--- {m['role']} ---\n{content}")
        print("=" * 80, flush=True)
    text = await asyncio.to_thread(ask_openrouter, role, messages, 240, True, model or None)
    if not text:
        raise HTTPException(502, "Model unavailable (cloud and local)")
    return text


def passages(chunks):
    return "\n\n".join(f"[{i + 1}] {c.title}\n{c.text}" for i, c in enumerate(chunks))


def check_quiz(data, n, count):
    if not isinstance(data, dict) or not isinstance(data.get("questions"), list):
        return ["no questions list"]
    problems = []
    if len(data["questions"]) != count:
        problems.append(f"need exactly {count} questions")
    for i, q in enumerate(data["questions"], 1):
        opts = q.get("options")
        if not str(q.get("question", "")).strip():
            problems.append(f"Q{i}: empty question")
        if not isinstance(opts, list) or len(opts) != 4 or len(set(opts)) != 4:
            problems.append(f"Q{i}: needs exactly 4 different options")
        elif q.get("answer") not in opts:
            problems.append(f"Q{i}: answer must be exactly one of the options")
        try:
            ok = 1 <= int(q.get("source")) <= n
        except Exception:
            ok = False
        if not ok:
            problems.append(f"Q{i}: source must be a passage number from 1 to {n}")
    return problems

import sympy
from sympy.parsing.sympy_parser import parse_expr

FUNCS = {"sqrt": sympy.sqrt, "sin": sympy.sin, "cos": sympy.cos, "tan": sympy.tan, "asin": sympy.asin,
         "acos": sympy.acos, "atan": sympy.atan, "log": sympy.log, "ln": sympy.log, "exp": sympy.exp,
         "pi": sympy.pi, "rad": lambda x: x * sympy.pi / 180}


def calc_value(expr):
    e = expr.replace("^", "**").strip()
    rest = re.sub(r"\b(" + "|".join(FUNCS) + r")\b", "", e)
    if len(e) > 300 or not re.fullmatch(r"[\d\s.+\-*/()eE,]*", rest):  # numbers and maths only
        raise ValueError("calc may only contain numbers and maths functions")
    value = parse_expr(e, local_dict=dict(FUNCS),
                       global_dict={"Integer": sympy.Integer, "Float": sympy.Float, "Rational": sympy.Rational,
                                    "Symbol": sympy.Symbol}).evalf()
    return float(value)


def answer_number(text):
    t = str(text).replace("−", "-").replace("–", "-").translate(str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁻", "0123456789-"))
    m = re.search(r"(-?\d+(?:\.\d+)?)(?:\s*(?:×|x|\*|\\times)\s*10\s*(?:\^|\*\*)?\s*\{?\s*(-?\d+)\s*\}?)?", t)
    if not m:
        return None
    return float(m.group(1)) * (10 ** int(m.group(2)) if m.group(2) else 1)


import math
def close(a, b, tol=0.02):
    return math.isclose(a, b, rel_tol=tol, abs_tol=0.0)  # relative only: works for 1e-27 and 1e27 alike


def sympy_check(data):
    problems = []
    for i, q in enumerate(data["questions"], 1):
        calc = str(q.get("calc") or "").strip()
        if not calc:
            continue
        try:
            value = calc_value(calc)
        except Exception as e:
            problems.append(f"Q{i}: calc could not be evaluated ({e})")
            continue
        got = answer_number(q["answer"])
        print(f"  SymPy Q{i}: {calc} = {value:.4g}, marked answer: {q['answer']}")
        if got is None:
            problems.append(f"Q{i}: calc is set but the marked answer contains no number")
        elif not close(value, got):
            problems.append(f"Q{i}: the calculation gives {value:.4g}, but the marked answer is '{q['answer']}'. "
                            "Fix the answer or the options")
        else:
            clash = [o for o in q["options"] if o != q["answer"] and (n := answer_number(o)) is not None and close(value, n, 0.005)]
            if clash:
                problems.append(f"Q{i}: another option ('{clash[0]}') also matches the correct value")
            else:
                q["_value"] = value  # remembered for the maths-model check
    return problems


CHECK_PROMPT = ("You check one multiple-choice question for students. Using the source material and correct subject "
                "knowledge, decide: is the marked answer correct, is exactly one option correct, and is the question "
                "clear and answerable without seeing the source material? "
                'Reply with JSON only: {"ok": true or false, "reason": "short reason"}')


def verdict(text):  # -> (True/False/None, reason)
    try:
        v = json.loads(text[text.index("{"): text.rindex("}") + 1])
        return bool(v.get("ok")), str(v.get("reason", ""))
    except Exception:
        return None, "reply unreadable"


MATH_PROMPT = ("Solve this problem step by step. Show the working clearly. "
               "Put the final numerical answer (with its unit) in \\boxed{}.\n\n")


def boxed_number(text):
    boxes = re.findall(r"\\boxed\{((?:[^{}]|\{[^{}]*\})*)\}", text)
    seg = boxes[-1] if boxes else next((l for l in reversed(text.strip().splitlines()) if re.search(r"\d", l)), "")
    return answer_number(seg)


async def check_one(q, chunks, model):
    src = chunks[int(q["source"]) - 1]
    base = (f"Source material:\n{src.text}\n\nQuestion: {q['question']}\n"
            f"Options: {json.dumps(q['options'], ensure_ascii=False)}\nMarked answer: {q['answer']}")
    calc = "_value" in q  # passed SymPy, so it's a calculation question
    if calc:  # 1) local maths model: up to 3 independent tries
        for attempt in range(1, 4):
            sol = await asyncio.to_thread(ask_local, "math",
                                          [{"role": "user", "content": MATH_PROMPT + q["question"]}], 180, 0.7)
            got = boxed_number(sol) if sol else None
            if got is not None and close(got, q["_value"]):
                print(f"  Local maths solution matches on try {attempt} ({got:.4g})")
                q["solution"], q["solved_by"] = sol.strip(), ROLES.get("math_local", "local")
                return None
            print(f"  Local maths try {attempt} gave {got}")
        print("  Local maths model missed 3 times - asking the cloud model")
    prompt = CHECK_PROMPT + (' Also include "steps": a clear step-by-step worked solution ending with the final answer.'
                             if calc else "")
    try:  # 2) cloud check (and steps for calculation questions)
        text = await ask("checker", [{"role": "system", "content": prompt}, {"role": "user", "content": base}], model)
    except HTTPException:
        print("  Checker unavailable - question left unchecked")
        return None
    try:
        v = json.loads(text[text.index("{"): text.rindex("}") + 1])
    except Exception:
        return "checker reply unreadable"
    if not v.get("ok"):
        return str(v.get("reason") or "rejected by checker")
    if calc and v.get("steps"):
        q["solution"], q["solved_by"] = str(v["steps"]), "cloud"
    return None


async def model_check(data, chunks, model):
    results = await asyncio.gather(*(check_one(q, chunks, model) for q in data["questions"]))  # in parallel
    return [f"Q{i}: {r}" for i, r in enumerate(results, 1) if r]

async def generate(chunks, messages, count, model=""):
    for attempt in range(1, 4):
        text = await ask("generator", messages, model)
        try:
            data = json.loads(text[text.index("{"): text.rindex("}") + 1])
            problems = check_quiz(data, len(chunks), count)
        except Exception:
            problems = ["reply was not valid JSON"]
        if not problems:
            problems = sympy_check(data)
        if not problems:
            problems = await model_check(data, chunks, model)
        if not problems:
            for q in data["questions"]:
                c = chunks[int(q["source"]) - 1]
                q["source"], q["chunk"] = c.title, c.id
                q.pop("_value", None)
            return data
        print(f"Attempt {attempt} failed:", problems)
        messages = messages + [
            {"role": "assistant", "content": text},
            {"role": "user", "content": "Fix these problems and reply with JSON only: " + "; ".join(problems)},
        ]
    raise HTTPException(502, "Could not make a valid question after 3 tries")


@app.get("/health")
def health():
    return {"ok": True}

LEVELS = {
    "recall": "Recall: definitions, facts and key ideas.",
    "standard": "Standard: apply one idea to a familiar situation. Include short calculations or worked "
                "problems only if the subject normally uses them.",
    "exam": "Exam: exam standard for the level in the course context. Multi-step reasoning, interpreting "
            "data, graphs, diagrams or sources, unfamiliar contexts.",
}

@app.post("/quiz")
async def quiz(req: QuizRequest):
    count = max(1, min(req.count, 10))
    avoid = "\n".join("- " + q for q in req.avoid) or "(none)"
    examples = ("\nExample questions showing the style and level wanted (do NOT copy them):\n---\n"
                + "\n---\n".join(req.examples[:8]) + "\n---\n") if req.examples else ""
    return await generate(req.chunks, [
        {"role": "system", "content":
            f"You write {count} multiple-choice questions for students.\n"
            + (f"Course context from the teacher (follow it closely):\n{req.context.strip()}\n" if req.context.strip() else "")
            + "Base every question on the numbered source material, but write each question so it stands on its "
            'own: NEVER mention "the passage", "the text", "the extract" or "according to".\n, "Put the options ONLY in the options list, never inside the question text.\n"'
            f"Difficulty: {LEVELS.get(req.difficulty, LEVELS['standard'])}\n"
            "Use a variety of question types that suit the subject (for example applying ideas, interpreting "
            "data or sources, explaining why, spotting misconceptions, calculations where relevant).\n"
            "Wrong options must be plausible, built from typical student mistakes and misconceptions in this "
            "subject. Exactly one option is correct.\n"
            f"Each question must test something different and must not repeat or closely resemble these:\n{avoid}\n"
            f"{examples}"
            f"Reply with JSON only, no other text: {FORMAT} where source is the number of the source material used."
            "If the correct answer is a number, set calc to a plain arithmetic expression that computes it from the "
            "values in the question (numbers, + - * / ** ( ), sqrt, sin, cos, tan, asin, acos, atan, log, exp, pi; "
            "use rad(x) for degrees), giving the value in the SAME unit as the answer option. Otherwise set calc to \"\".\n"},
        {"role": "user", "content": passages(req.chunks)},
    ], count, req.model)


@app.post("/quiz/edit")
async def edit(req: EditRequest):
    current = {k: req.question.get(k) for k in ("question", "options", "answer")}
    return await generate([req.chunk], [
        {"role": "system", "content":
            "You edit one quiz question for a teacher. Apply the teacher's instruction, "
            "use ONLY the passage, and keep exactly 4 different options with one correct answer. "
            f"Reply with JSON only, no other text: {FORMAT} with exactly one question and source 1."
            "If the correct answer is a number, set calc to a plain arithmetic expression that computes it from the "
            "values in the question (numbers, + - * / ** ( ), sqrt, sin, cos, tan, asin, acos, atan, log, exp, pi; "
            "use rad(x) for degrees), giving the value in the SAME unit as the answer option. Otherwise set calc to \"\".\n"},
        {"role": "user", "content":
            f"Passage [1]:\n{req.chunk.text}\n\nCurrent question:\n{json.dumps(current)}\n\n"
            f"Teacher's instruction: {req.instruction}"},
    ], 1, req.model)


import threading
from ingest.run import run as ingest_run

DATA = Path(os.environ.get("DATA_DIR") or (HERE.parent / "data")).resolve()
_ingest_lock = threading.Lock()  # one document at a time (GPU)


class IngestRequest(BaseModel):
    start: str = "parse"
    pdf: str
    out: str
    first: int | None = None
    last: int | None = None
    model: str = ""


def inside_data(p):
    p = Path(p).resolve()
    if not p.is_relative_to(DATA):
        raise HTTPException(400, "Path must be inside the data folder")
    return p


@app.post("/ingest")
def start_ingest(req: IngestRequest):
    pdf, out = inside_data(req.pdf), inside_data(req.out)
    if not pdf.exists():
        raise HTTPException(404, "PDF not found")
    if not _ingest_lock.acquire(blocking=False):
        raise HTTPException(409, "Another document is being processed. Try again when it finishes.")
    pages = (req.first, req.last) if req.first and req.last else None

    def work():
        try:
            ingest_run(pdf, out, pages, req.model, req.start if req.start in ("parse", "rebuild") else "parse")
        except Exception as e:
            print("Ingest failed:", e)
        finally:
            _ingest_lock.release()

    threading.Thread(target=work, daemon=True).start()
    return {"started": True}


@app.get("/ingest/status")
def ingest_status(out: str):
    f = inside_data(out) / "status.json"
    return json.loads(f.read_text()) if f.exists() else {"stage": "waiting", "percent": 0, "message": ""}

import numpy as np
from ingest.common import runtime
from ingest.embed import embedder, rerank

_index = {}  # part folder -> (file time, chunks, vectors); reloads if the part is re-processed


def load_part(d):
    stamp = (d / "embeddings.npy").stat().st_mtime
    if _index.get(d, (None,))[0] != stamp:
        _index[d] = (stamp, json.loads((d / "chunks.json").read_text(encoding="utf-8")), np.load(d / "embeddings.npy"))
    return _index[d][1], _index[d][2]


class SearchPart(BaseModel):
    id: int
    dir: str


class SearchRequest(BaseModel):
    query: str
    parts: list[SearchPart]
    scope: str = ""        # e.g. "TOPIC 2 Mechanics › CHAPTER 2.1 Motion › Moments" (for the heading panel later)
    top: int = 5
    min_score: float = 0.0


@app.post("/search")
def search(req: SearchRequest):
    rt = runtime()
    cands, vecs = [], []
    for p in req.parts:
        d = inside_data(p.dir)
        if not (d / "embeddings.npy").exists():
            continue
        chunks, v = load_part(d)
        for i, c in enumerate(chunks):
            if req.scope and not " › ".join(c["path"]).startswith(req.scope):
                continue
            cands.append((p.id, c))
            vecs.append(v[i])
    if not cands:
        return []
    qv = embedder(rt).encode([req.query], prompt_name="query", normalize_embeddings=True)[0]
    top = np.argsort(-(np.stack(vecs) @ qv))[:20]  # recall
    scores = rerank(req.query, [cands[i][1]["text"] for i in top], rt)  # precision
    out = []
    for i, s in sorted(zip(top, scores), key=lambda x: -x[1])[: req.top]:
        if s < req.min_score:
            continue
        pid, c = cands[i]
        out.append({"part": pid, "chunk": c["id"], "score": round(float(s), 3), "path": c["path"], "box": c["box"],
                    "page": c["page"], "text": c["text"], "figures": c["figures"], "mentions": c["mentions"]})
    return out

from ingest.common import ask_local

IMPROVE_PROMPT = ("Rewrite the teacher's notes into clear, concise instructions for an AI that writes quiz "
                  "questions. Keep every detail the teacher gave (subject, level, country, exam board, style, "
                  "topics). Do not add requirements the teacher did not ask for. "
                  "Reply with the improved instructions only, at most 120 words.")


class ImproveRequest(BaseModel):
    text: str


@app.post("/improve")
async def improve(req: ImproveRequest):
    text = req.text.strip()[:1500]
    if not text:
        raise HTTPException(400, "Nothing to improve")
    out = await asyncio.to_thread(ask_local, "improver",
                                  [{"role": "system", "content": IMPROVE_PROMPT}, {"role": "user", "content": text}], 120)
    if not out:
        raise HTTPException(502, "Local improver unavailable (is Ollama running?)")
    return {"text": out.strip()}


from ingest.embed import reranker


def _warm_up():  # load the search models in the background as soon as the service starts
    try:
        rt = runtime()
        embedder(rt)
        reranker(rt)
        print("Search models ready")
    except Exception as e:
        print("Search model warm-up failed:", e)


threading.Thread(target=_warm_up, daemon=True).start()