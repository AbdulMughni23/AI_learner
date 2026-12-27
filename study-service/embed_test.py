import os
os.environ["DISABLE_KERNEL_MAPPING"] = "1"  # same Windows/RTX 2060 fix as Docling
os.environ["DISABLE_TELEMETRY"] = "yes"

import json, time
from pathlib import Path

import numpy as np
import torch
from sentence_transformers import SentenceTransformer

OUT = Path(__file__).parent / "parse_out"
chunks = json.loads((OUT / "chunks.json").read_text(encoding="utf-8"))

device = "cuda" if torch.cuda.is_available() else "cpu"
model = SentenceTransformer(
    "Qwen/Qwen3-Embedding-0.6B",
    device=device,
    model_kwargs={"torch_dtype": torch.float16 if device == "cuda" else torch.float32},
)
model.max_seq_length = 1024  # our chunks are well under this; keeps memory low
print("Embedding on", device)

# 1. Embed all chunks once and save
start = time.time()
vectors = model.encode([c["text"] for c in chunks], batch_size=8,
                       normalize_embeddings=True, show_progress_bar=True)
np.save(OUT / "embeddings.npy", vectors)
print(f"{len(chunks)} chunks embedded in {time.time() - start:.0f} s, vector size {vectors.shape[1]}")

# 2. Try questions: type one, see the top 5 chunks (empty line to quit)
while True:
    q = input("\nQuestion: ").strip()
    if not q:
        break
    qv = model.encode([q], prompt_name="query", normalize_embeddings=True)[0]
    scores = vectors @ qv  # cosine similarity, because vectors are normalised
    for i in np.argsort(-scores)[:5]:
        c = chunks[i]
        first = c["text"].split("\n\n", 1)[-1][:120].replace("\n", " ")
        print(f"  {scores[i]:.3f}  {' › '.join(c['path'][2:])}{'  [' + c['box'] + ']' if c['box'] else ''}")
        print(f"         {first}...")