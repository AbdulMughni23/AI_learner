import importlib.util, json, os, shutil, socket, subprocess, sys
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
results = []
runtime = {"device": "cpu", "formula_mode": "cloud", "ollama": False}


def report(status, name, detail="", fix=""):
    results.append((status, name, detail, fix))


# 1. Python
v = sys.version_info
report("OK" if v >= (3, 10) else "FAIL", "Python", f"{v.major}.{v.minor}.{v.micro}", "Install Python 3.10 or newer")

# 2. Node.js
try:
    out = subprocess.run(["node", "--version"], capture_output=True, text=True, timeout=10).stdout.strip()
    report("OK" if int(out.lstrip("v").split(".")[0]) >= 24 else "FAIL", "Node.js", out, "Install Node.js 24 or newer")
except Exception:
    report("FAIL", "Node.js", "not found", "Install Node.js 24 or newer from nodejs.org")

# 3. Python packages (checked without loading them, so it's fast)
PACKAGES = {"fastapi": "fastapi", "uvicorn": "uvicorn", "httpx": "httpx", "dotenv": "python-dotenv",
            "docling": "docling", "sentence_transformers": "sentence-transformers", "transformers": "transformers",
            "kernels": "kernels==0.19.3", "pypdfium2": "pypdfium2", "latex2mathml": "latex2mathml", "torch": "torch"}
missing = [pkg for mod, pkg in PACKAGES.items() if importlib.util.find_spec(mod) is None]
report("OK" if not missing else "FAIL", "Python packages",
       "all present" if not missing else "missing: " + ", ".join(missing),
       "Run: .venv\\Scripts\\python -m pip install " + " ".join(missing))

# 4. GPU, memory and formula mode
if importlib.util.find_spec("torch"):
    import torch
    if torch.cuda.is_available():
        free, total = torch.cuda.mem_get_info()
        bf16 = torch.cuda.is_bf16_supported(including_emulation=False)
        runtime["device"] = "cuda"
        runtime["formula_mode"] = "local" if bf16 and free > 5 * 2**30 else "cloud"
        report("OK", "GPU", f"{torch.cuda.get_device_name(0)}, {free / 2**30:.1f} of {total / 2**30:.1f} GB free")
        if free < 3 * 2**30:
            report("WARN", "GPU memory", f"only {free / 2**30:.1f} GB free", "Close other GPU-heavy programs")
    else:
        hint = "PyTorch is the CPU-only build" if torch.version.cuda is None else "no NVIDIA GPU visible"
        report("WARN", "GPU", f"none ({hint})", "Works on CPU, just slower. With an NVIDIA GPU, install the CUDA build of PyTorch")
    report("OK", "Formula mode", runtime["formula_mode"] + (" (GPU has real bf16)" if runtime["formula_mode"] == "local" else " (vision model + glm-ocr fallback)"))

# 5. OpenRouter key
if importlib.util.find_spec("dotenv") and importlib.util.find_spec("httpx"):
    import httpx
    from dotenv import load_dotenv
    load_dotenv(ROOT / ".env")
    key = os.environ.get("OPENROUTER_API_KEY")
    if not key:
        report("FAIL", "OpenRouter key", "not set", f"Add OPENROUTER_API_KEY=... to {ROOT / '.env'}")
    else:
        try:
            r = httpx.get("https://openrouter.ai/api/v1/key", headers={"Authorization": "Bearer " + key}, timeout=15)
            if r.status_code == 200:
                report("OK", "OpenRouter key", "valid")
            elif r.status_code in (401, 403):
                report("FAIL", "OpenRouter key", "rejected", "Check or replace the key at openrouter.ai/keys")
            else:
                report("WARN", "OpenRouter key", f"unexpected reply {r.status_code}", "Cloud calls may still work; check if they fail")
        except Exception:
            report("WARN", "OpenRouter", "can't reach openrouter.ai", "Check the internet connection; cloud models won't work")

    # 6. Ollama (only needed as the formula fallback)
    roles = json.loads((HERE / "roles.json").read_text())
    url = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
    try:
        names = [m["name"] for m in httpx.get(url + "/api/tags", timeout=5).json().get("models", [])]
        runtime["ollama"] = True
        need = roles.get("formula_local")
        if need and need not in names:
            report("WARN", "Ollama", f"running, but {need} not pulled", f"Run: ollama pull {need}")
        else:
            report("OK", "Ollama", f"running, {need} ready")
    except Exception:
        report("WARN", "Ollama", f"not reachable at {url}", "Start Ollama (only needed as the formula fallback)")

# 7. Search models downloaded?
if importlib.util.find_spec("huggingface_hub"):
    from huggingface_hub import try_to_load_from_cache
    for repo in ("Qwen/Qwen3-Embedding-0.6B", "Qwen/Qwen3-Reranker-0.6B"):
        ok = isinstance(try_to_load_from_cache(repo, "model.safetensors"), str)
        report("OK" if ok else "WARN", repo.split("/")[1], "downloaded" if ok else "not downloaded yet",
               "Downloads ~1.2 GB on first use")


# 8. Ports
def port_free(port):
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


for port, what in ((3001, "web app"), (8001, "study service")):
    free_ = port_free(port)
    report("OK" if free_ else "WARN", f"Port {port}", "free" if free_ else f"in use (old {what} still running?)",
           "Close the old window; the launcher will also stop it")

# 9. Disk space
gb = shutil.disk_usage(HERE).free / 2**30
report("OK" if gb > 5 else "WARN", "Disk space", f"{gb:.0f} GB free", "Models and parsed books need several GB")

# Show results
print("\nSystem check\n")
for status, name, detail, fix in results:
    print(f"  {status:4}  {name:24} {detail}")
    if status != "OK" and fix:
        print(f"        -> {fix}")
fails = sum(r[0] == "FAIL" for r in results)
warns = sum(r[0] == "WARN" for r in results)
(HERE / "runtime.json").write_text(json.dumps(runtime, indent=1))
print(f"\n{'READY' if not fails else 'NOT READY'}: {fails} problem(s), {warns} warning(s). Settings saved to runtime.json")
sys.exit(1 if fails else 0)