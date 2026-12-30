import os
os.environ.setdefault("DISABLE_KERNEL_MAPPING", "1")
os.environ.setdefault("DISABLE_TELEMETRY", "yes")
import gc, json, time
from pathlib import Path
import httpx
from dotenv import load_dotenv

HERE = Path(__file__).parent.parent  # the study-service folder

load_dotenv(HERE.parent / ".env")
ROLES = json.loads((HERE / "roles.json").read_text())
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
OPENROUTER = "https://openrouter.ai/api/v1/chat/completions"


def runtime():
    p = HERE / "runtime.json"  # written by preflight.py
    return json.loads(p.read_text()) if p.exists() else {"device": "cpu", "formula_mode": "cloud"}


class Progress:
    def __init__(self, out):
        self.file = out / "status.json"

    def __call__(self, stage, percent, message=""):
        self.file.write_text(json.dumps({"stage": stage, "percent": percent, "message": message, "time": time.time()}))
        print(f"[{percent:3}%] {stage}: {message}", flush=True)


def free_gpu():
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def ask_local(role, messages, timeout=600, temperature=0):
    model = ROLES.get(role + "_local")
    if not model:
        return ""
    msgs = []
    for m in messages:  # OpenRouter format -> Ollama format (text + base64 images)
        c = m["content"]
        if isinstance(c, list):
            msgs.append({"role": m["role"],
                         "content": "\n".join(p["text"] for p in c if p.get("type") == "text"),
                         "images": [p["image_url"]["url"].split(",", 1)[1] for p in c if p.get("type") == "image_url"]})
        else:
            msgs.append({"role": m["role"], "content": c})
    try:
        r = httpx.post(OLLAMA_URL + "/api/chat", timeout=timeout, json={
            "model": model, "messages": msgs, "stream": False, "think": False,
            "options": {"temperature": temperature, "num_ctx": 16384}})  # room for a batch of 80 headings
        if r.status_code == 200:
            print(f"  (answered by local {model})")
            return r.json()["message"]["content"]
        print(f"  Ollama error {r.status_code}: {r.text[:200]}")
    except Exception as e:
        print("  Ollama:", e)
    return ""


def ask_openrouter(role, messages, timeout=600, fallback=True, model=None):
    for wait in (0, 3, 8):  # retry briefly if busy or down
        time.sleep(wait)
        try:
            r = httpx.post(OPENROUTER, timeout=timeout,
                           headers={"Authorization": "Bearer " + os.environ["OPENROUTER_API_KEY"]},
                           json={"model": model or ROLES[role], "messages": messages, "temperature": 0})
        except httpx.HTTPError as e:
            print("  OpenRouter:", e)
            continue
        if r.status_code == 200:
            print(f"  (answered by cloud {model or ROLES[role]})")
            return r.json()["choices"][0]["message"]["content"]
        print(f"  OpenRouter error {r.status_code}: {r.text[:200]}")
        if r.status_code not in (429, 502, 503):
            break
    return ask_local(role, messages, timeout) if fallback else ""