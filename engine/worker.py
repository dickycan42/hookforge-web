#!/usr/bin/env python3
"""HookClip render worker, runs inside an ephemeral Daytona sandbox.

Env (injected by the web app, never logged):
  HF_JOB_ID, HF_JOB_TOKEN, HF_CALLBACK (https://www.hookforge.cv),
  HF_TOPN, HF_LANG, GEMINI_API_KEY (optional)
Flow: pull input chunks -> pip deps -> hookclip.py -> push clip chunks
-> POST /api/worker/done (or /fail). The web app deletes the sandbox
on callback; auto-stop/auto-delete is the safety net.
"""
import json, os, subprocess, sys, urllib.request, urllib.error

JOB = os.environ["HF_JOB_ID"]
TOKEN = os.environ["HF_JOB_TOKEN"]
BASE = os.environ.get("HF_CALLBACK", "https://www.hookforge.cv").rstrip("/")
HERE = os.path.dirname(os.path.abspath(__file__))
CHUNK = 2 * 1024 * 1024


def req(method, path, data=None, ctype="application/octet-stream"):
    r = urllib.request.Request(BASE + path, data=data, method=method,
                               headers={"x-job-token": TOKEN, "Content-Type": ctype})
    try:
        with urllib.request.urlopen(r, timeout=120) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def stage(name):
    try:
        req("POST", f"/api/worker/stage?job={JOB}",
            json.dumps({"stage": name}).encode(), "application/json")
    except Exception:
        pass


def fail(msg):
    try:
        req("POST", f"/api/worker/fail?job={JOB}",
            json.dumps({"error": str(msg)[:500]}).encode(), "application/json")
    except Exception:
        pass
    print("FAILED:", msg, flush=True)
    sys.exit(1)


def main():
    stage("ingest")
    # 1. pull input video chunks
    inp = os.path.join(HERE, "input.mp4")
    idx, total = 0, 0
    with open(inp, "wb") as f:
        while True:
            code, data = req("GET", f"/api/worker/input?job={JOB}&idx={idx}")
            if code == 404:
                break
            if code != 200:
                fail(f"input chunk {idx} download failed ({code})")
            f.write(data)
            total += len(data)
            idx += 1
    if total == 0:
        fail("input video is empty")
    print(f"input: {total} bytes in {idx} chunks", flush=True)

    # 2. python deps (pypi egress verified on Daytona Tier 1)
    stage("transcribe")
    deps = []
    for mod, pkg in [("requests", "requests"), ("numpy", "numpy"),
                     ("cv2", "opencv-python-headless"),
                     ("faster_whisper", "faster-whisper")]:
        try:
            __import__(mod)
        except Exception:
            deps.append(pkg)
    if deps:
        print("pip install", deps, flush=True)
        r = subprocess.run([sys.executable, "-m", "pip", "install", "-q",
                            "--disable-pip-version-check"] + deps)
        if r.returncode != 0:
            print("pip install failed; continuing (Gemini fallback may work)",
                  flush=True)

    # 3. Gemini key file hookclip.py expects (value never printed)
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if key:
        p = os.path.expanduser("~/.gemini-api-key")
        with open(p, "w") as f:
            f.write(key)
        os.chmod(p, 0o600)

    # 4. run the engine
    args = [sys.executable, os.path.join(HERE, "hookclip.py"), inp,
            "--topn", os.environ.get("HF_TOPN", "5"),
            "--model", os.environ.get("HF_WHISPER_MODEL", "small")]
    lang = os.environ.get("HF_LANG", "auto")
    if lang in ("id", "en"):
        args += ["--lang", lang]
    proc = subprocess.Popen(args, cwd=HERE, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True)
    tail = []
    for line in proc.stdout:
        print(line, end="", flush=True)
        tail.append(line.rstrip())
        if line.startswith("[hookclip] transcribed"):
            stage("score")
        elif line.startswith("[hookclip] selected"):
            stage("render")
    proc.wait()
    if proc.returncode != 0:
        fail("clip engine failed: " + " ".join(tail[-3:])[:300])

    with open(os.path.join(HERE, "run.json")) as f:
        meta = json.load(f)
    clips = meta.get("clips") or []
    if not clips:
        fail("clip engine produced no clips")

    # 5. push clip chunks back, then done with metadata
    stage("render")
    out = []
    for i, c in enumerate(clips):
        path = c["file"]
        if not os.path.isabs(path):
            path = os.path.join(HERE, path)
        key_name = f"clip{i}"
        with open(path, "rb") as f:
            idx = 0
            while True:
                data = f.read(CHUNK)
                if not data:
                    break
                code, _ = req("POST",
                              f"/api/worker/clip-chunk?job={JOB}&clip={key_name}&idx={idx}",
                              data)
                if code != 200:
                    fail(f"clip upload failed ({code})")
                idx += 1
        out.append({
            "key": key_name, "rank": c.get("rank", i + 1),
            "score": c.get("total", 0), "reason": c.get("alasan", ""),
            "text": c.get("text", ""), "start": c.get("start", 0),
            "end": c.get("end", 0),
            "duration": (c.get("qa") or {}).get("duration", 0),
            "components": {k: c.get(k) for k in
                           ("pembuka", "keutuhan", "emosi", "kejelasan",
                            "nilai", "bagikan")},
        })
    code, body = req("POST", f"/api/worker/done?job={JOB}",
                     json.dumps({"clips": out}).encode(), "application/json")
    if code != 200:
        fail(f"done callback failed ({code})")
    print("DONE", len(out), "clips", flush=True)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        fail(f"worker error: {type(e).__name__}: {e}")
