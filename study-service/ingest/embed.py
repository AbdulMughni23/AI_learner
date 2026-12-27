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