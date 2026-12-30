import threading
_load_lock = threading.Lock()  # load each model only once, even if two requests arrive together
_models = {}


def embedder(rt):
    with _load_lock:
        if "embed" not in _models:
            import torch
            from sentence_transformers import SentenceTransformer
            dtype = torch.float16 if rt["device"] == "cuda" else torch.float32
            try:  # from the PC first: no online version check (slow internet)
                m = SentenceTransformer("Qwen/Qwen3-Embedding-0.6B", device=rt["device"], model_kwargs={"dtype": dtype}, local_files_only=True)
            except Exception:  # not downloaded yet: fetch it once
                m = SentenceTransformer("Qwen/Qwen3-Embedding-0.6B", device=rt["device"], model_kwargs={"dtype": dtype})
            m.max_seq_length = 1024
            _models["embed"] = m
    return _models["embed"]


def embed(out, chunks, rt):
    import numpy as np
    vectors = embedder(rt).encode([c["text"] for c in chunks], batch_size=8, normalize_embeddings=True)
    np.save(out / "embeddings.npy", vectors)

PREFIX = ('<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the '
          'Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n')
SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
TASK = "Given a student's question, judge whether this textbook passage helps answer it"


def reranker(rt):
    with _load_lock:
        if "rerank" not in _models:
            import torch
            from transformers import AutoModelForCausalLM, AutoTokenizer
            dtype = torch.float16 if rt["device"] == "cuda" else torch.float32
            try:  # from the PC first
                tok = AutoTokenizer.from_pretrained("Qwen/Qwen3-Reranker-0.6B", padding_side="left", local_files_only=True)
                model = AutoModelForCausalLM.from_pretrained("Qwen/Qwen3-Reranker-0.6B", dtype=dtype, local_files_only=True)
            except Exception:  # not downloaded yet
                tok = AutoTokenizer.from_pretrained("Qwen/Qwen3-Reranker-0.6B", padding_side="left")
                model = AutoModelForCausalLM.from_pretrained("Qwen/Qwen3-Reranker-0.6B", dtype=dtype)
            model = model.to(rt["device"]).eval().to(rt["device"]).eval()
            _models["rerank"] = (tok, model, tok.convert_tokens_to_ids("yes"), tok.convert_tokens_to_ids("no"))
    return _models["rerank"]


def rerank(q, docs, rt, batch=5):
    import numpy as np
    import torch
    tok, model, yes, no = reranker(rt)
    texts = [f"{PREFIX}<Instruct>: {TASK}\n<Query>: {q}\n<Document>: {d}{SUFFIX}" for d in docs]
    scores = []
    for i in range(0, len(texts), batch):  # 5 at a time keeps GPU memory small
        inputs = tok(texts[i:i + batch], padding=True, return_tensors="pt").to(rt["device"])
        with torch.no_grad():
            logits = model(**inputs, logits_to_keep=1).logits[:, -1, :]  # only the last word's prediction
        pair = torch.stack([logits[:, no], logits[:, yes]], dim=1).float()
        scores.extend(torch.softmax(pair, dim=1)[:, 1].cpu().tolist())
    return np.array(scores)  # probability of "yes"