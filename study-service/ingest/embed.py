_models = {}


def embedder(rt):
    if "embed" not in _models:
        import torch
        from sentence_transformers import SentenceTransformer
        dtype = torch.float16 if rt["device"] == "cuda" else torch.float32
        m = SentenceTransformer("Qwen/Qwen3-Embedding-0.6B", device=rt["device"], model_kwargs={"torch_dtype": dtype})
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
    if "rerank" not in _models:
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
        dtype = torch.float16 if rt["device"] == "cuda" else torch.float32
        tok = AutoTokenizer.from_pretrained("Qwen/Qwen3-Reranker-0.6B", padding_side="left")
        model = AutoModelForCausalLM.from_pretrained("Qwen/Qwen3-Reranker-0.6B", torch_dtype=dtype).to(rt["device"]).eval()
        _models["rerank"] = (tok, model, tok.convert_tokens_to_ids("yes"), tok.convert_tokens_to_ids("no"))
    return _models["rerank"]


def rerank(q, docs, rt):
    import torch
    tok, model, yes, no = reranker(rt)
    texts = [f"{PREFIX}<Instruct>: {TASK}\n<Query>: {q}\n<Document>: {d}{SUFFIX}" for d in docs]
    inputs = tok(texts, padding=True, return_tensors="pt").to(rt["device"])
    with torch.no_grad():
        logits = model(**inputs).logits[:, -1, :]
    pair = torch.stack([logits[:, no], logits[:, yes]], dim=1).float()
    return torch.softmax(pair, dim=1)[:, 1].cpu().numpy()  # probability of "yes"