import json, os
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
          '"answer":"exact text of the correct option","source":1}]}')


class Chunk(BaseModel):
    id: int = 0
    title: str
    text: str


class QuizRequest(BaseModel):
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
    text = await asyncio.to_thread(ask_openrouter, role, messages, 90, True, model or None)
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


async def generate(chunks, messages, count, model=""):
    for attempt in range(1, 4):
        text = await ask("generator", messages, model)
        try:
            data = json.loads(text[text.index("{"): text.rindex("}") + 1])
            problems = check_quiz(data, len(chunks), count)
        except Exception:
            problems = ["reply was not valid JSON"]
        if not problems:
            for q in data["questions"]:
                c = chunks[int(q["source"]) - 1]
                q["source"], q["chunk"] = c.title, c.id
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


@app.post("/quiz")
async def quiz(req: QuizRequest):
    count = max(1, min(req.count, 10))
    avoid = "\n".join("- " + q for q in req.avoid) or "(none)"
    return await generate(req.chunks, [
        {"role": "system", "content":
            f"Write {count} multiple-choice questions for a student, using ONLY the passages. "
            "Every question must test something different, and must not repeat or closely "
            f"resemble these existing questions:\n{avoid}\n"
            f"Reply with JSON only, no other text: {FORMAT} where source is the passage number."},
        {"role": "user", "content": passages(req.chunks)},
    ], count, req.model)


@app.post("/quiz/edit")
async def edit(req: EditRequest):
    current = {k: req.question.get(k) for k in ("question", "options", "answer")}
    return await generate([req.chunk], [
        {"role": "system", "content":
            "You edit one quiz question for a teacher. Apply the teacher's instruction, "
            "use ONLY the passage, and keep exactly 4 different options with one correct answer. "
            f"Reply with JSON only, no other text: {FORMAT} with exactly one question and source 1."},
        {"role": "user", "content":
            f"Passage [1]:\n{req.chunk.text}\n\nCurrent question:\n{json.dumps(current)}\n\n"
            f"Teacher's instruction: {req.instruction}"},
    ], 1, req.model)


import threading
from ingest.run import run as ingest_run

DATA = Path(os.environ.get("DATA_DIR") or (HERE.parent / "data")).resolve()
_ingest_lock = threading.Lock()  # one document at a time (GPU)


class IngestRequest(BaseModel):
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
            ingest_run(pdf, out, pages, req.model)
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