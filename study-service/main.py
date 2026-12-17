from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI()


class Chunk(BaseModel):
    title: str
    text: str


class QuizRequest(BaseModel):
    chunks: list[Chunk]


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/quiz")
def quiz(req: QuizRequest):
    # Dummy for now: one fixed question per chunk, max 3
    return {
        "questions": [
            {
                "question": f"What is the main idea of this passage from {c.title}?",
                "source": c.title,
            }
            for c in req.chunks[:3]
        ]
    }
