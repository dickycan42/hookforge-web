#!/usr/bin/env python3
"""HookClip render worker inside an ephemeral Daytona sandbox (local mode).

Daytona Tier 1 egress is allowlist-only and cannot be overridden, so the
sandbox never calls back to the web app. The web app uploads input.mp4 +
engine files via the Daytona API, starts this worker, then polls
status.json / worker.log and downloads clips via the same API.
Env: HF_TOPN, HF_LANG, GEMINI_API_KEY (optional, never logged).
"""
import json, os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))


def write_status(obj):
    tmp = os.path.join(HERE, "status.json.tmp")
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, os.path.join(HERE, "status.json"))


def fail(msg):
    write_status({"state": "failed", "error": str(msg)[:500]})
    print("FAILED:", msg, flush=True)
    sys.exit(1)


def main():
    inp = os.path.join(HERE, "input.mp4")
    if os.environ.get("HF_YT_URL") and not os.path.exists(inp):
        write_status({"state": "running", "stage": "import"})
        if not os.path.isdir(os.path.join(HERE, "node_modules", "bgutils-js")):
            r = subprocess.run(["npm", "install", "--silent", "--prefix", HERE,
                                "bgutils-js@^4.0.3", "jsdom@26.1.0"],
                               capture_output=True, text=True)
            print("npm install rc", r.returncode, flush=True)
        r = subprocess.run(["node", os.path.join(HERE, "ytimport.mjs")],
                           capture_output=True, text=True)
        print(r.stdout[-2000:], r.stderr[-500:], flush=True)
        if r.returncode != 0:
            # ytimport.mjs already wrote the precise diagnostic (with
            # cause=) into status.json; do not overwrite it with a
            # truncated log tail.
            diag = ""
            try:
                with open(os.path.join(HERE, "status.json")) as f:
                    diag = str(json.load(f).get("error") or "")
            except Exception:
                pass
            fail(diag or ("LINK_IMPORT_FAILED " + (r.stdout + r.stderr)[-250:]))
    write_status({"state": "running", "stage": "ingest"})
    if not os.path.exists(inp) or os.path.getsize(inp) == 0:
        fail("input video is empty")
    print(f"input: {os.path.getsize(inp)} bytes", flush=True)
    audio = os.path.join(HERE, "input-audio.m4a")
    if os.path.exists(audio) and os.path.getsize(audio) > 0:
        merged = os.path.join(HERE, "input-merged.mp4")
        r = subprocess.run(["ffmpeg", "-y", "-i", inp, "-i", audio,
                            "-c", "copy", "-shortest", merged],
                           capture_output=True, text=True)
        if r.returncode == 0 and os.path.getsize(merged) > 0:
            os.replace(merged, inp)
            print("merged separate audio track", flush=True)
        else:
            print("audio merge failed, continuing video-only", flush=True)

    write_status({"state": "running", "stage": "transcribe"})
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

    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if key:
        p = os.path.expanduser("~/.gemini-api-key")
        with open(p, "w") as f:
            f.write(key)
        os.chmod(p, 0o600)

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
        if "transcribed" in line:
            write_status({"state": "running", "stage": "score"})
        elif "selected" in line:
            write_status({"state": "running", "stage": "render"})
    proc.wait()
    if proc.returncode != 0:
        fail("clip engine failed: " + " ".join(tail[-3:])[:300])

    with open(os.path.join(HERE, "run.json")) as f:
        meta = json.load(f)
    clips = meta.get("clips") or []
    if not clips:
        fail("clip engine produced no clips")
    out = []
    for i, c in enumerate(clips):
        path = c["file"]
        if not os.path.isabs(path):
            path = os.path.join(HERE, path)
        out.append({
            "key": f"clip{i}", "path": path, "rank": c.get("rank", i + 1),
            "score": c.get("total", 0), "reason": c.get("alasan", ""),
            "text": c.get("text", ""), "start": c.get("start", 0),
            "end": c.get("end", 0),
            "duration": (c.get("qa") or {}).get("duration", 0),
            "components": {k: c.get(k) for k in
                           ("pembuka", "keutuhan", "emosi", "kejelasan",
                            "nilai", "bagikan")},
        })
    write_status({"state": "done", "clips": out})
    print("DONE", len(out), "clips", flush=True)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        fail(f"worker error: {type(e).__name__}: {e}")
