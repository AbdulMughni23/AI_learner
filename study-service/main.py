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
    chunks: list[Chunk]
    count: int = 3
    avoid: list[str] = []


class EditRequest(BaseModel):
    chunk: Chunk
    question: dict
    instruction: str


async def ask(role, messages):
    async with httpx.AsyncClient(timeout=90) as client:
        r = await client.post(
            "https://openrouter.ai/api/v1/chat/completions",
            headers={"Authorization": "Bearer " + os.environ["OPENROUTER_API_KEY"]},
            json={"model": ROLES[role], "messages": messages, "temperature": 0.3},
        )
        if r.status_code != 200:
            print("OpenRouter error", r.status_code, r.text)
            raise HTTPException(502, "Model unavailable")
        return r.json()["choices"][0]["message"]["content"]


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


async def generate(chunks, messages, count):
    for attempt in range(1, 4):
        text = await ask("generator", messages)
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
    ], count)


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
    ], 1)