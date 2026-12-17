import json, os
from pathlib import Path

import httpx
from dotenv import load_dotenv

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

HERE = Path(__file__).parent
load_dotenv(HERE.parent / ".env")  # reuses the app's .env
ROLES = json.loads((HERE / "roles.json").read_text())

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

app = FastAPI()

class Chunk(BaseModel):
    title: str
    text: str


class QuizRequest(BaseModel):
    chunks: list[Chunk]


@app.get("/health")
def health():
    return {"ok": True}


def check_quiz(data, n):
    if not isinstance(data, dict) or not isinstance(data.get("questions"), list) or not data["questions"]:
        return ["no questions list"]
    problems = []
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


@app.post("/quiz")
async def quiz(req: QuizRequest):
    passages = "\n\n".join(
        f"[{i + 1}] {c.title}\n{c.text}" for i, c in enumerate(req.chunks)
    )
    messages = [
        {"role": "system", "content":
            "Write 3 multiple-choice questions for a student, using ONLY the passages. "
            "Reply with JSON only, no other text: "
            '{"questions":[{"question":"...","options":["A","B","C","D"],'
            '"answer":"exact text of the correct option","source":1}]} '
            "where source is the passage number."},
        {"role": "user", "content": passages},
    ]
    for attempt in range(1, 4):
        text = await ask("generator", messages)
        try:
            data = json.loads(text[text.index("{"): text.rindex("}") + 1])
            problems = check_quiz(data, len(req.chunks))
        except Exception:
            problems = ["reply was not valid JSON"]
        if not problems:
            for q in data["questions"]:
                q["source"] = req.chunks[int(q["source"]) - 1].title
            return data
        print(f"Attempt {attempt} failed:", problems)
        messages += [
            {"role": "assistant", "content": text},
            {"role": "user", "content": "Fix these problems and reply with JSON only: " + "; ".join(problems)},
        ]
    raise HTTPException(502, "Could not make a valid quiz after 3 tries")
