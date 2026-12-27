import os
os.environ["DISABLE_KERNEL_MAPPING"] = "1"
os.environ["DISABLE_TELEMETRY"] = "yes"

import json
from pathlib import Path

import numpy as np
import torch
from sentence_transformers import SentenceTransformer
from transformers import AutoModelForCausalLM, AutoTokenizer

OUT = Path(__file__).parent / "parse_out"
chunks = json.loads((OUT / "chunks.json").read_text(encoding="utf-8"))
vectors = np.load(OUT / "embeddings.npy")
device = "cuda" if torch.cuda.is_available() else "cpu"
dtype = torch.float16 if device == "cuda" else torch.float32

embedder = SentenceTransformer("Qwen/Qwen3-Embedding-0.6B", device=device, model_kwargs={"torch_dtype": dtype})

# Reranker: reads question + passage together and scores "does this passage answer it?" (yes/no)
tok = AutoTokenizer.from_pretrained("Qwen/Qwen3-Reranker-0.6B", padding_side="left")
reranker = AutoModelForCausalLM.from_pretrained("Qwen/Qwen3-Reranker-0.6B", torch_dtype=dtype).to(device).eval()
YES, NO = tok.convert_tokens_to_ids("yes"), tok.convert_tokens_to_ids("no")
PREFIX = ('<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the '
          'Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n')
SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
TASK = "Given a student's question, judge whether this textbook passage helps answer it"


def rerank(q, docs):
    texts = [f"{PREFIX}<Instruct>: {TASK}\n<Query>: {q}\n<Document>: {d}{SUFFIX}" for d in docs]
    inputs = tok(texts, padding=True, return_tensors="pt").to(device)
    with torch.no_grad():
        logits = reranker(**inputs).logits[:, -1, :]
    pair = torch.stack([logits[:, NO], logits[:, YES]], dim=1).float()
    return torch.softmax(pair, dim=1)[:, 1].cpu().numpy()  # probability of "yes"


def label(c):
    return " › ".join(c["path"][2:]) + (f"  [{c['box']}]" if c["box"] else "")


while True:
    q = input("\nQuestion: ").strip()
    if not q:
        break
    qv = embedder.encode([q], prompt_name="query", normalize_embeddings=True)[0]
    top = np.argsort(-(vectors @ qv))[:20]  # recall: top 20 from embeddings
    scores = rerank(q, [chunks[i]["text"] for i in top])
    order = top[np.argsort(-scores)]  # precision: reorder by the reranker

    print("\n  EMBEDDINGS ONLY                          | AFTER RERANKER")
    for k in range(5):
        a, b = chunks[top[k]], chunks[order[k]]
        s = scores[list(top).index(order[k])]
        print(f"  {k + 1}. {label(a)[:40]:40} | {s:.2f} {label(b)}")