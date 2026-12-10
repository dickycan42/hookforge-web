#!/usr/bin/env python3
"""
HookClip prototype (HookForge auto-clipper, Tahap 1).

Pipeline: ingest -> transcribe (word-level) -> segment -> score (Skor Hook)
-> select/dedupe -> reframe 9:16 -> burn word-highlight captions (.ass)
-> loudnorm -14 LUFS -> QA data.

Free/local only. Gemini API is used (if reachable) for scoring, and as a
transcription fallback; the key is read at runtime from ~/.gemini-api-key
and is NEVER printed or written anywhere.
"""
import argparse, json, math, os, re, subprocess, sys, time, wave
import contextlib

HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.join(HERE, "work")
CLIPS = os.path.join(HERE, "clips")
QA = os.path.join(HERE, "qa")
for d in (WORK, CLIPS, QA):
    os.makedirs(d, exist_ok=True)

WEIGHTS = {"pembuka": 0.30, "keutuhan": 0.20, "emosi": 0.15,
           "kejelasan": 0.15, "nilai": 0.10, "bagikan": 0.10}
TIMINGS = {}
# x264 preset (v6, measured on this VM, Beast clip1, crf 20, same graph):
# veryfast 59.8s/22.2MB (v5 reference) vs superfast 38.2s/31.4MB,
# SSIM 0.9924 / PSNR 46.0 dB against the veryfast encode and frames
# visually indistinguishable (the 360p source is the quality ceiling).
# ultrafast (23.1s) was rejected: 2.05x the file size at PSNR 44.7 dB.
# 10/12 user-comfort: veryfast crf23 maxrate1800k measured 34.6MB->7.6MB
# per 31.7s clip, SSIM 0.967 vs crf20 master (superfast same cap: 8.0MB,
# SSIM 0.963). Cap guarantees <=~8MB/30s so downloads stay light on mobile.
# Parallel per-clip encodes were also measured and are SLOWER on this
# throttled shared-CPU VM (2x ultrafast in parallel: 59.4s wall vs a
# 46.2s sequential sum) -- renders stay sequential.
ENCODE_PRESET = "veryfast"

def log(msg):
    print(f"[hookclip] {msg}", flush=True)

def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)

def stage(name):
    return _Stage(name)

class _Stage:
    def __init__(self, name): self.name = name
    def __enter__(self): self.t0 = time.time(); return self
    def __exit__(self, *a):
        dt = time.time() - self.t0
        TIMINGS[self.name] = round(dt, 2)
        log(f"stage {self.name}: {dt:.1f}s")

# ---------------------------------------------------------------- ingest
def ingest(src):
    wav = os.path.join(WORK, "audio.wav")
    r = run(["ffmpeg", "-y", "-v", "error", "-i", src,
             "-vn", "-ac", "1", "-ar", "16000", wav])
    if r.returncode != 0:
        raise RuntimeError("ffmpeg audio extract failed: " + r.stderr[-500:])
    return wav

def probe(path):
    r = run(["ffprobe", "-v", "error", "-show_entries",
             "format=duration:stream=codec_type,width,height",
             "-of", "json", path])
    return json.loads(r.stdout)

# ---------------------------------------------------------------- transcribe
def transcribe_local(wav, model_name):
    from faster_whisper import WhisperModel
    import numpy as np
    log(f"loading faster-whisper model '{model_name}' (int8, cpu)...")
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    # Pass a numpy array instead of a path: faster-whisper's PyAV decode path
    # is broken with the installed PyAV version (metadata_errors kwarg).
    samples, _sr = load_samples(wav)
    audio = np.array(samples, dtype=np.float32) / 32768.0
    segments, info = model.transcribe(audio, word_timestamps=True,
                                      vad_filter=True, beam_size=1)
    words, segs = [], []
    for s in segments:
        sw = [{"w": w.word.strip(), "start": round(w.start, 3),
               "end": round(w.end, 3)} for w in (s.words or []) if w.word.strip()]
        if not sw:
            continue
        segs.append({"start": sw[0]["start"], "end": sw[-1]["end"],
                     "text": "".join(w.word for w in s.words).strip(),
                     "words": sw})
        words.extend(sw)
    return {"engine": f"faster-whisper-{model_name}", "language": info.language,
            "language_probability": round(info.language_probability, 3),
            "words": words, "segments": segs}

def gemini_key():
    p = os.path.expanduser("~/.gemini-api-key")
    if not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip() or None

def gemini_call(prompt, audio_b64=None, mime="audio/wav", timeout=300,
                temperature=None):
    """Returns parsed JSON dict/list or None. Never logs the key."""
    import requests
    key = gemini_key()
    if not key:
        return None
    parts = [{"text": prompt}]
    if audio_b64:
        parts.append({"inline_data": {"mime_type": mime, "data": audio_b64}})
    body = {"contents": [{"parts": parts}],
            "generationConfig": {"response_mime_type": "application/json",
                                 "temperature": 0.2 if temperature is None
                                 else temperature}}
    for model in ("gemini-3-flash-preview", "gemini-flash-latest",
                  "gemini-3.1-flash-lite"):
        try:
            resp = requests.post(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                headers={"x-goog-api-key": key, "Content-Type": "application/json"},
                json=body, timeout=timeout)
            if resp.status_code != 200:
                continue
            txt = resp.json()["candidates"][0]["content"]["parts"][0]["text"]
            return json.loads(txt)
        except Exception:
            continue
    return None

def transcribe_gemini(wav):
    """Fallback: segment-level timestamps from Gemini; word times interpolated.
    Labeled clearly in outputs — NOT true word-level alignment."""
    import base64
    with open(wav, "rb") as f:
        b64 = base64.b64encode(f.read()).decode()
    prompt = ("Transkripsikan audio ini persis seperti yang diucapkan. "
              "Balas HANYA JSON: {\"language\":\"id\", \"segments\":[{\"start\":0.0,\"end\":5.0,\"text\":\"...\"}]} "
              "dengan timestamp detik yang akurat per segmen kalimat.")
    data = gemini_call(prompt, audio_b64=b64)
    if not data or "segments" not in data:
        raise RuntimeError("Gemini transcription fallback failed")
    words, segs = [], []
    for s in data["segments"]:
        toks = s["text"].split()
        if not toks:
            continue
        dur = max(0.1, float(s["end"]) - float(s["start"]))
        step = dur / len(toks)
        sw = [{"w": t, "start": round(float(s["start"]) + i * step, 3),
               "end": round(float(s["start"]) + (i + 1) * step, 3)}
              for i, t in enumerate(toks)]
        segs.append({"start": sw[0]["start"], "end": sw[-1]["end"],
                     "text": s["text"], "words": sw})
        words.extend(sw)
    return {"engine": "gemini-fallback(segment-level, word times interpolated)",
            "language": data.get("language", "id"),
            "language_probability": None, "words": words, "segments": segs}

# ---------------------------------------------------------------- audio energy
def load_samples(wav):
    with contextlib.closing(wave.open(wav, "rb")) as wf:
        n = wf.getnframes()
        raw = wf.readframes(n)
        sr = wf.getframerate()
    import array
    a = array.array("h"); a.frombytes(raw)
    return a, sr

def rms_db(samples, sr, t0, t1):
    i0, i1 = int(t0 * sr), min(len(samples), int(t1 * sr))
    if i1 <= i0:
        return -60.0, 0.0
    win = samples[i0:i1]
    step = max(1, len(win) // 2000)
    sq = [win[i] * win[i] for i in range(0, len(win), step)]
    rms = math.sqrt(sum(sq) / len(sq)) / 32768.0
    db = 20 * math.log10(rms) if rms > 0 else -60.0
    # energy variance across 1s buckets (proxy for dynamics/emphasis)
    buckets = []
    b = sr
    for s in range(i0, i1 - b, b):
        seg = samples[s:s + b]
        m = math.sqrt(sum(x * x for x in seg[::7]) / max(1, len(seg[::7]))) / 32768.0
        buckets.append(m)
    var = 0.0
    if len(buckets) > 2:
        mean = sum(buckets) / len(buckets)
        var = math.sqrt(sum((x - mean) ** 2 for x in buckets) / len(buckets))
    return round(db, 1), round(var, 3)

# ---------------------------------------------------------------- segment
def build_candidates(tr, samples, sr, min_d=30.0, max_d=60.0, target=42.0):
    segs = tr["segments"]
    cands = []
    for i in range(len(segs)):
        start = segs[i]["start"]
        j, end = i, segs[i]["end"]
        while end - start < min_d and j + 1 < len(segs):
            j += 1
            end = segs[j]["end"]
        dur = end - start
        if dur < min_d:
            continue
        if dur > max_d:
            # trim at a word boundary <= max_d
            words = [w for s in segs[i:j + 1] for w in s["words"]]
            cut = None
            for w in words:
                if w["end"] - start <= max_d:
                    cut = w["end"]
                else:
                    break
            if cut is None or cut - start < min_d:
                continue
            end = cut
            dur = end - start
        words = [w for w in tr["words"] if start <= w["start"] < end]
        if not words:
            continue
        text = " ".join(w["w"] for w in words)
        db, var = rms_db(samples, sr, start, end)
        cands.append({"start": round(start, 2), "end": round(end, 2),
                      "duration": round(dur, 2), "text": text,
                      "n_words": len(words), "rms_db": db, "energy_var": var,
                      "dist_target": abs(dur - target)})
    # keep, per start, only the window closest to target duration
    best = {}
    for c in cands:
        k = c["start"]
        if k not in best or c["dist_target"] < best[k]["dist_target"]:
            best[k] = c
    out = sorted(best.values(), key=lambda c: c["start"])
    for c in out:
        c.pop("dist_target", None)
    return out

# ---------------------------------------------------------------- scoring
RUBRIC_PROMPT = """Kamu adalah penilai momen video untuk auto-clipper "HookClip".
Nilai SETIAP kandidat momen dengan rubrik Skor Hook. Komponen (0-100):
- pembuka: kekuatan 3 detik pertama (pertanyaan/klaim berani/angka spesifik/mengejutkan = tinggi; pembuka yang bergantung konteks sebelumnya seperti "nah itu tadi" = rendah)
- keutuhan: satu gagasan selesai utuh, tidak mulai/berakhir di tengah kalimat
- emosi: energi, penekanan, ketegangan, perubahan nada (pakai juga info energi audio)
- kejelasan: penonton yang tidak menonton video penuh tetap paham
- nilai: ada fakta/pelajaran/cerita yang bisa dibawa pulang
- bagikan: quotable/relatable/memancing komentar

Balas HANYA JSON array, satu objek per kandidat, urutan sama:
[{"idx":0,"pembuka":0,"keutuhan":0,"emosi":0,"kejelasan":0,"nilai":0,"bagikan":0,"alasan":"satu kalimat, WAJIB dalam __LANG__"}]

Kandidat:
"""

CLAIM_WORDS = ["ternyata", "faktanya", "bayangkan", "jangan", "harus", "pertama",
               "paling", "rahasia", "kenapa", "mengapa", "bagaimana", "pernahkah",
               "tahukah", "siapa", "kaget", "mustahil", "luar biasa", "gila"]
CTX_OPENERS = ["nah itu", "itu tadi", "seperti tadi", "jadi itu", "nah jadi"]

def score_rule_based(cands):
    for idx, c in enumerate(cands):
        text = c["text"]
        low = " " + text.lower() + " "
        first = " ".join(text.split()[:12]).lower()
        # pembuka
        p = 35
        if "?" in first: p += 25
        if re.search(r"\d", first): p += 15
        p += min(20, 7 * sum(1 for w in CLAIM_WORDS if w in first))
        if any(o in first for o in CTX_OPENERS): p -= 25
        if first.split()[0] in ("jadi", "nah", "eh", "terus", "dan"): p -= 10
        pembuka = max(0, min(100, p))
        # keutuhan: starts capitalized-ish sentence & ends with sentence punctuation nearby
        keutuhan = 70
        if text.rstrip()[-1] in ".?!": keutuhan += 20
        if text.split()[0].lower() in ("dan", "tapi", "lalu", "kemudian", "karena"): keutuhan -= 25
        keutuhan = max(0, min(100, keutuhan))
        # emosi: from audio energy
        emosi = max(0, min(100, int(45 + (c["rms_db"] + 25) * 1.2 + c["energy_var"] * 260)))
        # kejelasan
        kejelasan = 60
        if re.search(r"\d", text): kejelasan += 10
        if any(o in first for o in CTX_OPENERS): kejelasan -= 25
        if first.split()[0].lower() in ("dia", "mereka", "itu", "ia"): kejelasan -= 10
        kejelasan = max(0, min(100, kejelasan))
        # nilai
        nilai = 45 + min(35, 6 * len(re.findall(r"\d+|tahun|persen|juta|ribu|pertama|sejarah", low)))
        nilai = max(0, min(100, nilai))
        # bagikan
        bagikan = 40
        if "?" in text: bagikan += 15
        if any(w in low for w in (" kamu ", " kalian ", " coba ")): bagikan += 15
        if "!" in text: bagikan += 10
        bagikan = max(0, min(100, bagikan))
        total = round(sum({"pembuka": pembuka, "keutuhan": keutuhan, "emosi": emosi,
                           "kejelasan": kejelasan, "nilai": nilai,
                           "bagikan": bagikan}[k] * WEIGHTS[k] for k in WEIGHTS), 1)
        c.update({"idx": idx, "pembuka": pembuka, "keutuhan": keutuhan,
                  "emosi": emosi, "kejelasan": kejelasan, "nilai": nilai,
                  "bagikan": bagikan, "total": total,
                  "alasan": "(rule-based) " + _rule_reason(c, pembuka, keutuhan)})
    return "rule-based (no LLM reachable)"

def _rule_reason(c, pembuka, keutuhan):
    first = " ".join(c["text"].split()[:8])
    if pembuka >= 70:
        return f"Pembuka kuat (\"{first}...\") dan gagasan utuh dalam {c['duration']:.0f} detik."
    if keutuhan >= 80:
        return f"Gagasan utuh dari awal sampai akhir kalimat dalam {c['duration']:.0f} detik, aman ditonton tanpa konteks."
    return f"Momen {c['duration']:.0f} detik dengan energi audio {c['rms_db']} dB; pembuka standar (\"{first}...\")."

# ------------------------------------------------------- scoring stability (v6)
# Measured on the 98 Beast candidates, 3 identical calls per setting
# (gemini-3-flash-preview, full candidate set):
#   temperature 0.2 (the old default): total-score spread per candidate
#     mean 6.50 / median 5.10 / p90 13.30 / max 20.40; 49/98 candidates
#     spread >5. The 3 runs picked 3 DIFFERENT third clips.
#   temperature 0.0: spread mean 3.15 / median 2.30 / p90 6.30 / max
#     17.50; 16/98 >5 -- halved, not eliminated (2 of 3 runs agreed on
#     the selection, the third still swapped one clip).
# Shipped stabilization = temperature 0 (free) + median-of-3 on the
# shortlist only: the top 2*topn candidates by the first pass are
# re-scored twice more and keep the per-component median. Cost: 2 extra
# calls with ~6/98 of the main call's payload. On the test set the
# median-of-3 selection equals the consensus selection at both
# temperatures. Candidates outside the shortlist keep their pass-1
# scores, so a shortlist median can still lose to an outsider.
SCORE_TEMPERATURE = 0.0
LANG_NAMES = {"en": "English", "id": "Bahasa Indonesia", "ms": "Bahasa Melayu",
              "es": "Spanish", "pt": "Portuguese", "fr": "French",
              "de": "German", "it": "Italian", "nl": "Dutch", "ja": "Japanese",
              "ko": "Korean", "zh": "Chinese", "ar": "Arabic", "hi": "Hindi",
              "tr": "Turkish", "ru": "Russian", "vi": "Vietnamese",
              "th": "Thai", "fil": "Filipino"}

def _lang_name(lang):
    """Display name of the transcript language for the reason prompt.
    The v1-v5 prompt hardcoded '(Bahasa Indonesia)', which is why an
    English video got Indonesian reasons; the name now comes from the
    language Whisper actually detected."""
    if not lang:
        return "bahasa yang dipakai teks kandidat (bahasa video itu sendiri)"
    return LANG_NAMES.get(lang, f"bahasa berkode '{lang}'")

def _gemini_score_pass(cands, prompt_text):
    """One scoring pass over the given candidates. Returns a list of
    (components, alasan) parallel to cands, or None on any failure."""
    payload = [{"idx": i, "durasi_detik": c["duration"], "rms_db": c["rms_db"],
                "variasi_energi": c["energy_var"], "teks": c["text"][:700]}
               for i, c in enumerate(cands)]
    data = gemini_call(prompt_text + json.dumps(payload, ensure_ascii=False),
                       temperature=SCORE_TEMPERATURE)
    if not (isinstance(data, list) and len(data) == len(cands)):
        return None
    out = []
    for s in data:
        try:
            comp = {k: max(0, min(100, float(s[k]))) for k in WEIGHTS}
        except Exception:
            return None
        out.append((comp, str(s.get("alasan", "")).strip()))
    return out

def _apply_scores(c, comp, alasan):
    c.update(comp)
    c["total"] = round(sum(comp[k] * WEIGHTS[k] for k in WEIGHTS), 1)
    c["alasan"] = alasan

def score_candidates(cands, lang=None, topn=3):
    prompt_text = RUBRIC_PROMPT.replace("__LANG__", _lang_name(lang))
    first = _gemini_score_pass(cands, prompt_text)
    if first is None:
        return score_rule_based(cands)
    for c, (comp, alasan) in zip(cands, first):
        _apply_scores(c, comp, alasan)
    # median-of-3 stabilization on the shortlist (see note above)
    n_short = min(len(cands), max(2 * topn, topn + 3))
    short_idx = sorted(range(len(cands)),
                       key=lambda i: -cands[i]["total"])[:n_short]
    short = [cands[i] for i in short_idx]
    passes = [[first[i] for i in short_idx]]
    for _ in range(2):
        extra = _gemini_score_pass(short, prompt_text)
        if extra is not None:
            passes.append(extra)
    if len(passes) > 1:
        import statistics
        for j, c in enumerate(short):
            comp = {k: statistics.median(p[j][0][k] for p in passes)
                    for k in WEIGHTS}
            med_total = sum(comp[k] * WEIGHTS[k] for k in WEIGHTS)
            best = min(passes,
                       key=lambda p: abs(
                           sum(p[j][0][k] * WEIGHTS[k] for k in WEIGHTS)
                           - med_total))
            _apply_scores(c, comp, best[j][1])
        return (f"gemini-llm temp={SCORE_TEMPERATURE} "
                f"median-of-{len(passes)} shortlist={n_short}")
    return f"gemini-llm temp={SCORE_TEMPERATURE} (stabilization unavailable)"

def overlap_frac(a, b):
    ov = max(0.0, min(a["end"], b["end"]) - max(a["start"], b["start"]))
    return ov / min(a["duration"], b["duration"])

def select_top(cands, topn):
    ranked = sorted(cands, key=lambda c: -c["total"])
    picked = []
    for c in ranked:
        if all(overlap_frac(c, p) <= 0.5 for p in picked):
            picked.append(c)
        if len(picked) == topn:
            break
    return sorted(picked, key=lambda c: -c["total"])

# ---------------------------------------------------------------- reframe
def detect_crop_x(src, start, end, vw, vh):
    """Returns (crop_x, method). Face-follow via Haar if faces found, else center."""
    try:
        import cv2
        # OpenCV 5.x removed CascadeClassifier; use YuNet (FaceDetectorYN)
        # with the ONNX model in work/ (OpenCV Zoo, ~230 KB).
        model_path = os.path.join(WORK, "face_detection_yunet_2023mar.onnx")
        if not os.path.exists(model_path):
            raise RuntimeError("yunet model missing")
        detector = cv2.FaceDetectorYN.create(model_path, "", (vw, vh),
                                             score_threshold=0.6)
        centers = []
        dur = end - start
        for k in range(6):
            t = start + dur * (k + 0.5) / 6
            frame_path = os.path.join(WORK, f"rf_{int(t*10)}.jpg")
            r = run(["ffmpeg", "-y", "-v", "error", "-ss", f"{t:.2f}", "-i", src,
                     "-frames:v", "1", "-q:v", "3", frame_path])
            if r.returncode != 0 or not os.path.exists(frame_path):
                continue
            img = cv2.imread(frame_path)
            if img is None:
                continue
            detector.setInputSize((img.shape[1], img.shape[0]))
            _n, faces = detector.detect(img)
            if faces is None:
                continue
            for f in faces:
                centers.append(float(f[0]) + float(f[2]) / 2)
        crop_w = int(vh * 9 / 16)
        if centers:
            centers.sort()
            cx = centers[len(centers) // 2]
            x = int(max(0, min(vw - crop_w, cx - crop_w / 2)))
            return x, f"face-follow (yunet, {len(centers)} detections)"
        return (vw - crop_w) // 2, "center crop (no faces detected)"
    except Exception as e:
        crop_w = int(vh * 9 / 16)
        return (vw - crop_w) // 2, f"center crop (face detection unavailable: {type(e).__name__})"

# ---------------------------------------------------------------- per-shot reframe (v2)
_SHOT_CACHE = {}

def detect_shots(src, threshold=0.4):
    """Scene-cut timestamps (seconds) via ffmpeg scene detection. Cached."""
    if src in _SHOT_CACHE:
        return _SHOT_CACHE[src]
    r = run(["ffmpeg", "-hide_banner", "-i", src,
             "-vf", f"select='gt(scene\\,{threshold})',showinfo",
             "-f", "null", "-"])
    cuts = sorted(set(round(float(m.group(1)), 3)
                      for m in re.finditer(r"pts_time:([0-9.]+)", r.stderr or "")))
    _SHOT_CACHE[src] = cuts
    return cuts

def _window_for_faces(faces, vw, crop_w, main_face=None):
    """Crop x for one frame's faces [(x,y,w,h), ...], or None if no faces.
    1 face -> centered on it. 2+ -> window covering the best contiguous
    subset that fits crop_w (prefer more faces, then larger area); if no
    pair fits, the largest single face. When main_face (the clip's main
    subject's face in this frame) is given, subsets containing it outrank
    all others (containment first, then count/area as tie-breaks) and it
    becomes the fallback when no pair fits."""
    if not faces:
        return None
    max_x = vw - crop_w
    def clamp(x):
        return int(max(0, min(max_x, round(x))))
    if len(faces) == 1:
        fx, fy, fw, fh = faces[0]
        return clamp(fx + fw / 2 - crop_w / 2)
    margin = crop_w * 0.06
    fs = sorted(faces, key=lambda f: f[0] + f[2] / 2)
    main_idx = None
    if main_face is not None:
        for k, f in enumerate(fs):
            if f == main_face:
                main_idx = k
                break
    best = None
    for i in range(len(fs)):
        for j in range(i + 1, len(fs)):
            left = min(f[0] for f in fs[i:j + 1])
            right = max(f[0] + f[2] for f in fs[i:j + 1])
            span = (right - left) + 2 * margin
            if span <= crop_w:
                area = sum(f[2] * f[3] for f in fs[i:j + 1])
                contains = main_idx is not None and i <= main_idx <= j
                key = (1 if contains else 0, j - i + 1, area, -span)
                if best is None or key > best[0]:
                    best = (key, (left + right) / 2)
    if best is not None:
        return clamp(best[1] - crop_w / 2)
    if main_face is not None:
        fx, fy, fw, fh = main_face
        return clamp(fx + fw / 2 - crop_w / 2)
    fx, fy, fw, fh = max(faces, key=lambda f: f[2] * f[3])
    return clamp(fx + fw / 2 - crop_w / 2)

def _track_identities(samples_faces, vw):
    """Assign a clip-wide identity id to every face in every sample using
    position/size continuity only (greedy one-to-one matching: best IoU
    first, then nearest center, against each identity's most recent bbox;
    no recognition embeddings). samples_faces is a list of face-lists
    [(x,y,w,h), ...] in time order. Returns (ids_per_sample, identities)
    where identities maps id -> {"count", "avg_area", "dominance"} with
    dominance = count * avg_area = total face area over the clip."""
    identities = {}
    next_id = 0
    ids_per_sample = []
    max_dist = 0.30 * vw
    for faces in samples_faces:
        pairs = []
        for fi, f in enumerate(faces):
            fc = (f[0] + f[2] / 2, f[1] + f[3] / 2)
            for iid, idn in identities.items():
                b = idn["bbox"]
                bc = (b[0] + b[2] / 2, b[1] + b[3] / 2)
                ix = max(0.0, min(f[0] + f[2], b[0] + b[2])
                         - max(f[0], b[0]))
                iy = max(0.0, min(f[1] + f[3], b[1] + b[3])
                         - max(f[1], b[1]))
                inter = ix * iy
                union = f[2] * f[3] + b[2] * b[3] - inter
                iou = inter / union if union > 0 else 0.0
                dist = math.hypot(fc[0] - bc[0], fc[1] - bc[1])
                if iou >= 0.05 or dist <= max_dist:
                    pairs.append(((-iou, dist), fi, iid))
        pairs.sort()
        used_f, used_i, assign = set(), set(), {}
        for _key, fi, iid in pairs:
            if fi in used_f or iid in used_i:
                continue
            assign[fi] = iid
            used_f.add(fi)
            used_i.add(iid)
        sample_ids = []
        for fi, f in enumerate(faces):
            iid = assign.get(fi)
            if iid is None:
                iid = next_id
                next_id += 1
                identities[iid] = {"bbox": f, "count": 0, "area_sum": 0.0}
            idn = identities[iid]
            idn["bbox"] = f
            idn["count"] += 1
            idn["area_sum"] += f[2] * f[3]
            sample_ids.append(iid)
        ids_per_sample.append(sample_ids)
    out = {}
    for iid, idn in identities.items():
        avg = idn["area_sum"] / idn["count"] if idn["count"] else 0.0
        out[iid] = {"count": idn["count"], "avg_area": round(avg, 1),
                    "dominance": round(idn["area_sum"], 1)}
    return ids_per_sample, out

def _saliency_target_x(img, vw, crop_w):
    """Fallback window for faceless frames: window maximizing blurred
    edge-density mass, mildly biased toward frame center. Deterministic."""
    import cv2
    import numpy as np
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    mag = cv2.GaussianBlur(cv2.magnitude(gx, gy), (0, 0), 3)
    profile = mag.sum(axis=0).astype(np.float64)
    csum = np.concatenate([[0.0], np.cumsum(profile)])
    xs = np.arange(0, vw - crop_w + 1)
    mass = csum[xs + crop_w] - csum[xs]
    centers = xs + crop_w / 2
    prior = np.exp(-((centers - vw / 2) ** 2) / (2 * (vw * 0.38) ** 2))
    score = mass * (0.35 + 0.65 * prior)
    return int(xs[int(np.argmax(score))])

# ------------------------------------------------------- active speaker (v5)
# Mouth-activity signal: YuNet landmarks locate the mouth/eye regions, but
# the 5-point model has no lip landmarks, so openness is not measurable --
# the signal is MOTION ENERGY: mean abs frame diff of a canonical-size
# mouth patch minus the same for an eye patch (head-motion control).
# Calibrated on Beast clip1 (dense 8 fps diagnostic, ground truth from
# the transcript: the host does nearly all the talking): the speaker's
# excess during his own lines was +6.6/+7.8 gray levels vs +1.9/-1.3 for
# listeners in the same intervals, and dropped below 0 when he was not
# talking. The landmark jaw-distance signal showed no separation and is
# not used. A shot's speaker is called only on a clear margin; anything
# ambiguous keeps the V3 dominance behaviour (hybrid by design).
SPEAKER_ABS = 2.0        # min mean mouth-excess (gray levels) for a call
SPEAKER_RATIO = 1.8      # winner must beat the runner-up by this factor
SPEAKER_MIN_STEPS = 5    # winner needs this many speech-gated steps
SPEAKER_MIN_SPEECH = 0.8 # segment needs this much word time to qualify

def _roi_patch(gray, cx, cy, w, h, size):
    """Fixed-canonical-size grayscale patch around (cx, cy), or None."""
    import cv2
    H, W = gray.shape
    x0 = max(0, int(cx - w / 2)); x1 = min(W, int(cx + w / 2))
    y0 = max(0, int(cy - h / 2)); y1 = min(H, int(cy + h / 2))
    if x1 - x0 < 4 or y1 - y0 < 4:
        return None
    return cv2.resize(gray[y0:y1, x0:x1], size,
                      interpolation=cv2.INTER_AREA).astype("int16")

def _mouth_excess_steps(src, t0s, t1s, refs, detector):
    """Dense (~8 fps) sequential pass over one shot's source range.
    refs: {identity_id: [pass-A bboxes in this shot]}. Returns
    {identity_id: [(t_src, mouth_diff - eye_diff), ...]} with one entry
    per consecutive-frame step where the identity was matched in both
    frames. Faces are matched to identities against ALL of the identity's
    reference bboxes in the shot (best IoU, then nearest center)."""
    import cv2
    import numpy as np
    cap = cv2.VideoCapture(src)
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    step = max(1, int(round(fps / 8.0)))
    cap.set(cv2.CAP_PROP_POS_MSEC, t0s * 1000.0)
    prev = {}   # iid -> (mouth_patch, eye_patch)
    steps = {iid: [] for iid in refs}
    idx = -1
    try:
        while True:
            idx += 1
            t = t0s + idx / fps
            if t > t1s:
                break
            if idx % step != 0:
                # skipped frame: grab() decodes without retrieve (no
                # color conversion / buffer copy) -- the frame is never
                # looked at, so read() was wasted work (v6 speed fix;
                # sampled frames still go through read() unchanged)
                if not cap.grab():
                    break
                continue
            ok, img = cap.read()
            if not ok or img is None:
                break
            gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
            detector.setInputSize((img.shape[1], img.shape[0]))
            _n, faces = detector.detect(img)
            fl = [[float(v) for v in f]
                  for f in faces] if faces is not None else []
            pairs = []
            for fi, f in enumerate(fl):
                fc = (f[0] + f[2] / 2, f[1] + f[3] / 2)
                for iid, boxes in refs.items():
                    for b in boxes:
                        bc = (b[0] + b[2] / 2, b[1] + b[3] / 2)
                        ix = max(0.0, min(f[0] + f[2], b[0] + b[2])
                                 - max(f[0], b[0]))
                        iy = max(0.0, min(f[1] + f[3], b[1] + b[3])
                                 - max(f[1], b[1]))
                        inter = ix * iy
                        union = f[2] * f[3] + b[2] * b[3] - inter
                        iou = inter / union if union > 0 else 0.0
                        dist = math.hypot(fc[0] - bc[0], fc[1] - bc[1])
                        if iou >= 0.05 or dist <= 0.30 * img.shape[1]:
                            pairs.append(((-iou, dist), fi, iid))
            pairs.sort()
            used_f, used_i, assign = set(), set(), {}
            for _k, fi, iid in pairs:
                if fi in used_f or iid in used_i:
                    continue
                assign[fi] = iid
                used_f.add(fi)
                used_i.add(iid)
            seen = set()
            for fi, f in enumerate(fl):
                iid = assign.get(fi)
                if iid is None:
                    continue
                seen.add(iid)
                x, y, w, h = f[:4]
                nose = (f[8], f[9])
                rm, lm = (f[10], f[11]), (f[12], f[13])
                mcx = (rm[0] + lm[0]) / 2
                mcy = (rm[1] + lm[1]) / 2
                cd = abs(lm[0] - rm[0])
                mp = _roi_patch(gray, mcx, mcy + 0.05 * h,
                                max(0.36 * w, 1.5 * cd), 0.36 * h, (32, 20))
                ecx = (f[4] + f[6]) / 2
                ecy = (f[5] + f[7]) / 2
                ep = _roi_patch(gray, ecx, ecy, 0.62 * w, 0.20 * h, (32, 12))
                pm, pe = prev.get(iid, (None, None))
                if pm is not None and pe is not None \
                        and mp is not None and ep is not None:
                    md = float(np.abs(mp - pm).mean())
                    ed = float(np.abs(ep - pe).mean())
                    steps[iid].append((t, md - ed))
                prev[iid] = (mp, ep)
            for iid in list(prev):
                if iid not in seen:
                    prev[iid] = (None, None)
    finally:
        cap.release()
    return steps

def _analyze_speakers(src, segs, seg_refs, seg_ids, words, vw, vh):
    """Per-segment active-speaker decision. Returns a list parallel to
    segs: {"speaker_id": id or None, "fallback": bool, "reason": str,
    "scores": {id: {"score": float, "steps": int}}, "margin": float}.
    A segment qualifies only with >=2 identities present and enough
    transcript word time inside it; a speaker is called only when the
    best mouth-excess score clears SPEAKER_ABS and beats the runner-up
    by SPEAKER_RATIO -- otherwise the caller keeps V3 dominance."""
    import cv2
    model_path = os.path.join(WORK, "face_detection_yunet_2023mar.onnx")
    detector = cv2.FaceDetectorYN.create(model_path, "", (vw, vh),
                                         score_threshold=0.6)
    decisions = []
    for si, s in enumerate(segs):
        ids_here = sorted(set(i for sample in seg_ids[si] for i in sample))
        dec = {"seg": si, "t0s": round(s["t0s"], 2),
               "t1s": round(s["t1s"], 2), "t0o": round(s["t0o"], 2),
               "t1o": round(s["t1o"], 2), "speaker_id": None,
               "fallback": True, "scores": {}, "margin": None,
               "reason": ""}
        decisions.append(dec)
        if len(ids_here) < 2:
            dec["reason"] = "fewer than 2 identities in shot"
            continue
        speech = sum(max(0.0, min(w["end"], s["t1s"])
                         - max(w["start"], s["t0s"]))
                     for w in words
                     if w["end"] > s["t0s"] and w["start"] < s["t1s"])
        if speech < SPEAKER_MIN_SPEECH:
            dec["reason"] = (f"only {speech:.2f}s of word time in shot "
                             f"(< {SPEAKER_MIN_SPEECH}s)")
            continue
        refs = {iid: seg_refs[si][iid] for iid in ids_here
                if seg_refs[si].get(iid)}
        if len(refs) < 2:
            dec["reason"] = "fewer than 2 identities with reference boxes"
            continue
        steps = _mouth_excess_steps(src, s["t0s"], s["t1s"], refs, detector)
        scored = []
        for iid, st in steps.items():
            gated = [v for (t, v) in st
                     if any(w["start"] - 0.05 <= t <= w["end"] + 0.05
                            for w in words)]
            if gated:
                sc = round(sum(gated) / len(gated), 3)
            else:
                sc = None
            dec["scores"][str(iid)] = {"score": sc, "steps": len(gated)}
            if sc is not None and len(gated) >= 3:
                scored.append((sc, iid, len(gated)))
        if not scored:
            dec["reason"] = "no identity with >=3 speech-gated steps"
            continue
        scored.sort(reverse=True)
        wsc, wid, wsteps = scored[0]
        rsc = scored[1][0] if len(scored) > 1 else 0.0
        dec["margin"] = round(wsc - rsc, 3)
        if wsteps < SPEAKER_MIN_STEPS:
            dec["reason"] = (f"winner id{wid} has only {wsteps} steps "
                             f"(< {SPEAKER_MIN_STEPS})")
        elif wsc < SPEAKER_ABS:
            dec["reason"] = (f"winner id{wid} score {wsc} < abs "
                             f"{SPEAKER_ABS}")
        elif wsc < SPEAKER_RATIO * max(rsc, 0.0):
            dec["reason"] = (f"winner id{wid} score {wsc} does not beat "
                             f"runner-up {rsc} by {SPEAKER_RATIO}x")
        else:
            dec["speaker_id"] = wid
            dec["fallback"] = False
            dec["reason"] = (f"speaker id{wid} score {wsc} vs runner-up "
                             f"{rsc} ({wsteps} steps)")
    return decisions

def _build_crop_expr(keypoints):
    """Piecewise-linear ffmpeg crop-x expression over output time t.
    Keypoints are (t, x); near-duplicate times create near-hard jumps."""
    pts = keypoints
    expr = f"{int(round(pts[-1][1]))}"
    for i in range(len(pts) - 2, -1, -1):
        t0, x0 = pts[i]
        t1, x1 = pts[i + 1]
        dt = t1 - t0
        if dt <= 0.001:
            continue
        seg = (f"{int(round(x0))}+({int(round(x1 - x0))})"
               f"*(t-{t0:.3f})/{dt:.3f}")
        expr = f"if(lt(t\\,{t1:.3f})\\,{seg}\\,{expr})"
    return expr

def plan_crop_track(src, cand, ranges, vw, vh, words=None):
    """Per-shot crop plan for one clip. Returns (expr, method, info):
    expr is an ffmpeg crop x expression over OUTPUT time (after the
    pause-trim concat), built from per-shot face sampling; the crop jumps
    at shot cuts and pans smoothly (sampled + median-smoothed) within a
    shot. Faceless shots fall back to saliency windows."""
    import cv2
    crop_w = int(vh * 9 / 16)
    cuts = detect_shots(src)
    bounds = [cand["start"]] + [c for c in cuts
                                 if cand["start"] < c < cand["end"]] \
             + [cand["end"]]
    shots = list(zip(bounds[:-1], bounds[1:]))
    # output segments = shot x kept-range intersections
    segs = []
    for (a, b) in ranges:
        off = map_time(a, ranges)
        for (sa, sb) in shots:
            lo, hi = max(a, sa), min(b, sb)
            if hi - lo > 0.05:
                segs.append({"t0s": lo, "t1s": hi,
                             "t0o": off + (lo - a), "t1o": off + (hi - a)})
    merged = []
    for s in segs:  # merge micro-segments (<0.35s) into the previous one
        if merged and (s["t1o"] - s["t0o"]) < 0.35:
            merged[-1]["t1o"] = s["t1o"]
            merged[-1]["t1s"] = s["t1s"]
        else:
            merged.append(dict(s))
    segs = merged

    model_path = os.path.join(WORK, "face_detection_yunet_2023mar.onnx")
    detector = cv2.FaceDetectorYN.create(model_path, "", (vw, vh),
                                         score_threshold=0.6)
    cap = cv2.VideoCapture(src)
    stats = {"shots": len(segs), "samples": 0, "face_samples": 0,
             "multi_face_samples": 0, "saliency_samples": 0,
             "prior_changed_samples": 0, "speaker_changed_samples": 0,
             "speaker_segments": 0, "speaker_fallback_segments": 0}
    keypoints = []
    try:
        # pass A: sample every shot, collecting face lists (windows are
        # chosen in pass B, once the clip-wide main subject is known)
        seg_samples = []
        for s in segs:
            dur = s["t1o"] - s["t0o"]
            n = max(2, int(math.ceil(dur / 0.75)))
            raw = []
            for i in range(n):
                frac = (i + 0.5) / n
                t_src = s["t0s"] + frac * (s["t1s"] - s["t0s"])
                t_out = s["t0o"] + frac * dur
                cap.set(cv2.CAP_PROP_POS_MSEC, t_src * 1000.0)
                ok, img = cap.read()
                if not ok or img is None:
                    raw.append([t_out, None, None])
                    continue
                detector.setInputSize((img.shape[1], img.shape[0]))
                _n, faces = detector.detect(img)
                fl = [(float(f[0]), float(f[1]), float(f[2]), float(f[3]))
                      for f in faces] if faces is not None else []
                stats["samples"] += 1
                if fl:
                    stats["face_samples"] += 1
                    if len(fl) >= 2:
                        stats["multi_face_samples"] += 1
                raw.append([t_out, fl, img])
            seg_samples.append(raw)
        # main-subject prior: track identities across the whole clip and
        # pick the dominant one (screen time weighted by face area)
        flat = [p[1] if p[1] is not None else []
                for raw in seg_samples for p in raw]
        ids_flat, identities = _track_identities(flat, vw)
        main_id, main_share = None, 0.0
        if identities:
            total_dom = sum(v["dominance"] for v in identities.values())
            main_id = max(identities,
                          key=lambda k: identities[k]["dominance"])
            if total_dom > 0:
                main_share = round(
                    identities[main_id]["dominance"] / total_dom, 3)
        dom_info = {"main_identity": main_id, "main_share": main_share,
                    "identities": [
                        {"id": k, **identities[k]} for k in sorted(
                            identities,
                            key=lambda k: -identities[k]["dominance"])]}
        # per-segment identity slices + reference boxes (for the speaker
        # analysis and for pass B's per-segment preference)
        seg_ids, seg_refs = [], []
        flat_i = 0
        for raw in seg_samples:
            s_ids, s_refs = [], {}
            for t_out, fl, img in raw:
                sample_ids = ids_flat[flat_i]
                flat_i += 1
                s_ids.append(sample_ids)
                if fl:
                    for k, iid in enumerate(sample_ids):
                        s_refs.setdefault(iid, []).append(fl[k])
            seg_ids.append(s_ids)
            seg_refs.append(s_refs)
        # active-speaker analysis (v5): per segment, a clear speaker
        # overrides the clip-wide dominance preference for that segment
        speaker_decisions = None
        pref_ids = [main_id] * len(seg_samples)
        if words:
            clip_words = [w for w in words
                          if cand["start"] <= w["start"] < cand["end"]]
            speaker_decisions = _analyze_speakers(
                src, segs, seg_refs, seg_ids, clip_words, vw, vh)
            for si, dec in enumerate(speaker_decisions):
                if dec["speaker_id"] is not None:
                    pref_ids[si] = dec["speaker_id"]
                    stats["speaker_segments"] += 1
                else:
                    stats["speaker_fallback_segments"] += 1
        speaker_info = {"decisions": speaker_decisions,
                        "abs_threshold": SPEAKER_ABS,
                        "ratio_threshold": SPEAKER_RATIO,
                        "min_steps": SPEAKER_MIN_STEPS}
        # pass B: choose each sample's window with the prior applied
        flat_i = 0
        for si, raw in enumerate(seg_samples):
            pref_id = pref_ids[si]
            pts = []
            for t_out, fl, img in raw:
                sample_ids = ids_flat[flat_i]
                flat_i += 1
                if fl is None:
                    pts.append([t_out, None, None])
                    continue
                main_face = None
                if fl and main_id is not None:
                    for k, iid in enumerate(sample_ids):
                        if iid == main_id:
                            main_face = fl[k]
                            break
                pref_face = main_face
                if fl and pref_id is not None and pref_id != main_id:
                    pref_face = None
                    for k, iid in enumerate(sample_ids):
                        if iid == pref_id:
                            pref_face = fl[k]
                            break
                x = _window_for_faces(fl, vw, crop_w, main_face=pref_face)
                if pref_id != main_id:
                    x_dom = _window_for_faces(fl, vw, crop_w,
                                              main_face=main_face)
                    if x_dom != x:
                        stats["speaker_changed_samples"] += 1
                if main_face is not None and \
                        _window_for_faces(fl, vw, crop_w) != x:
                    stats["prior_changed_samples"] += 1
                pts.append([t_out, x, img])
            xs = [p[1] for p in pts]
            if all(v is None for v in xs):
                for p in pts:  # fully faceless shot -> saliency windows
                    p[1] = (_saliency_target_x(p[2], vw, crop_w)
                            if p[2] is not None else (vw - crop_w) // 2)
                    stats["saliency_samples"] += 1
            else:  # carry last known face window across momentary misses
                last = next(v for v in xs if v is not None)
                for p in pts:
                    if p[1] is None:
                        p[1] = last
                    else:
                        last = p[1]
            xs = [p[1] for p in pts]  # median smoothing within the shot
            sm = [sorted(xs[max(0, i - 1):i + 2])[len(xs[max(0, i - 1):i + 2]) // 2]
                  for i in range(len(xs))]
            for k, (p, v) in enumerate(zip(pts, sm)):
                t_out, x = p[0], float(v)
                if keypoints and k == 0 and t_out > keypoints[-1][0] + 0.04:
                    keypoints.append((t_out - 0.034, keypoints[-1][1]))
                keypoints.append((t_out, x))
    finally:
        cap.release()
    if not keypoints:
        raise RuntimeError("no crop keypoints produced")
    expr = _build_crop_expr(keypoints)
    method = (f"per-shot face-follow (yunet, {stats['shots']} shots, "
              f"{stats['face_samples']}/{stats['samples']} face samples, "
              f"{stats['multi_face_samples']} multi-face, "
              f"{stats['saliency_samples']} saliency)")
    return expr, method, {**stats, "keyframes": len(keypoints),
                          "dominance": dom_info,
                          "speakers": speaker_info,
                          "keypoints": [[round(t, 3), int(round(x))]
                                        for t, x in keypoints]}

# ---------------------------------------------------------------- captions + render
def keep_ranges(words, clip_start, clip_end, pause_max=1.0, keep_tail=0.3):
    """Split clip at internal word gaps > pause_max, trimming pause to keep_tail."""
    ranges = []
    cur = clip_start
    inside = [w for w in words if clip_start <= w["start"] < clip_end]
    for a, b in zip(inside, inside[1:]):
        gap = b["start"] - a["end"]
        if gap > pause_max:
            cut_a = a["end"] + keep_tail / 2
            cut_b = b["start"] - keep_tail / 2
            ranges.append((cur, cut_a))
            cur = cut_b
    ranges.append((cur, clip_end))
    return [(a, b) for a, b in ranges if b - a > 0.15]

def map_time(t, ranges):
    acc = 0.0
    for a, b in ranges:
        if t <= b:
            return acc + max(0.0, t - a)
        acc += b - a
    return acc

def ass_time(t):
    h = int(t // 3600); m = int((t % 3600) // 60); s = t % 60
    return f"{h}:{m:02d}:{s:05.2f}"

ASS_HEADER = """[Script Info]
Title: HookClip captions
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,DejaVu Sans,62,&H00FFFFFF,&H0000FFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,3,0,2,60,60,560,1
Style: CapTop,DejaVu Sans,62,&H00FFFFFF,&H0000FFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,3,0,8,60,60,280,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""

def _build_phrases(words, ranges):
    mapped = []
    for w in words:
        mapped.append({**w, "ms": map_time(w["start"], ranges),
                       "me": map_time(w["end"], ranges)})
    # phrases of <=4 words, break also on >0.45s gap in mapped time
    phrases, cur = [], []
    for w in mapped:
        if cur and (len(cur) >= 4 or w["ms"] - cur[-1]["me"] > 0.45):
            phrases.append(cur); cur = []
        cur.append(w)
    if cur:
        phrases.append(cur)
    return phrases

def build_ass(words, ranges, path, positions=None):
    phrases = _build_phrases(words, ranges)
    lines = [ASS_HEADER]
    for pi, ph in enumerate(phrases):
        style = "CapTop" if positions and positions[pi] == "upper" else "Cap"
        for i, w in enumerate(ph):
            parts = []
            for j, pw in enumerate(ph):
                txt = pw["w"].replace("\\", "").replace("{", "").replace("}", "")
                if j == i:
                    parts.append(r"{\1c&H00FFFF&}" + txt + r"{\1c&HFFFFFF&}")
                else:
                    parts.append(txt)
            lines.append(f"Dialogue: 0,{ass_time(w['ms'])},{ass_time(w['me'])},{style},,0,0,0,,{' '.join(parts)}")
    with open(path, "w") as f:
        f.write("\n".join(lines) + "\n")
    return len(phrases)

# ------------------------------------------------------- caption placement (v4)
# Default style Cap (alignment 2, MarginV 560) draws the caption block at
# output y ~= 1285-1360 of 1920: the lower-middle band, clear of the
# bottom-25% platform UI strip (y >= 1440). The analysis bands below are
# slightly taller than the text block to catch graphics intruding on it.
CAP_BAND_LOWER = (1250, 1395)   # output-y analysis band for the Cap style
CAP_BAND_UPPER = (250, 395)     # output-y analysis band for the CapTop style
# Text-likeness score = fraction of dark pixels (<80) sitting within 2px of
# a bright pixel (>200): the signature of outlined burned-in graphic text
# (white fill + black stroke). Calibrated on the Beast clips: confirmed
# burned-in text bands score 0.163-0.183; the busiest non-text bands
# (foliage, sky glare, clothing, faces) score <= 0.076. Threshold midway.
CAP_TEXT_THRESHOLD = 0.10

def _unmap_time(t_out, ranges):
    """Inverse of map_time: output (post-trim) time -> source time."""
    acc = 0.0
    for a, b in ranges:
        if t_out <= acc + (b - a):
            return a + max(0.0, t_out - acc)
        acc += b - a
    return ranges[-1][1]

def _crop_x_at(keypoints, t):
    """Piecewise-linear interpolation of the crop track at output time t.
    keypoints: sequence of (t_out, crop_x) in source pixels."""
    if not keypoints:
        return None
    if t <= keypoints[0][0]:
        return float(keypoints[0][1])
    for (t0, x0), (t1, x1) in zip(keypoints, keypoints[1:]):
        if t <= t1:
            if t1 - t0 <= 1e-6:
                return float(x1)
            return x0 + (x1 - x0) * (t - t0) / (t1 - t0)
    return float(keypoints[-1][1])

def _band_text_score(gray, x0, x1, y0, y1):
    """OutL score of one band of a grayscale source frame: fraction of dark
    pixels within 2px of a bright pixel (outlined-text signature)."""
    import cv2
    import numpy as np
    x0 = max(0, int(x0)); x1 = min(gray.shape[1], int(x1))
    y0 = max(0, int(y0)); y1 = min(gray.shape[0], int(y1))
    if x1 - x0 < 8 or y1 - y0 < 4:
        return 0.0
    band = gray[y0:y1, x0:x1]
    bright = (band > 200).astype(np.uint8)
    dark = band < 80
    ker = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    near_bright = cv2.dilate(bright, ker) > 0
    return float((dark & near_bright).mean())

def plan_caption_positions(src, phrases, ranges, keypoints, vw, vh):
    """Decide per-phrase caption position ("lower"/"upper"). Samples the
    source frames where each phrase will be drawn (mapped through the
    reframe crop track) and scores both caption bands for burned-in text.
    A phrase moves up only when its lower band looks text-like AND the
    upper band is less text-like; if both are busy the less busy wins.
    Returns (positions, info) with a per-phrase log for run-v4.json."""
    try:
        import cv2
    except Exception:
        # Sandbox may lack OpenCV (pip externally-managed): captions
        # stay in the default lower band instead of killing the render.
        return ["lower"] * len(phrases), {"phrases": len(phrases),
                "moved_phrases": 0, "moved_events": 0, "flips": 0,
                "smoothed": 0, "threshold": CAP_TEXT_THRESHOLD,
                "details": [], "note": "cv2 unavailable; default position"}
    crop_w = int(vh * 9 / 16)
    info = {"phrases": len(phrases), "moved_phrases": 0, "moved_events": 0,
            "flips": 0, "smoothed": 0, "threshold": CAP_TEXT_THRESHOLD,
            "details": []}
    if not phrases or not keypoints:
        return ["lower"] * len(phrases), info
    cap = cv2.VideoCapture(src)
    raw = []  # (pos, lower_score, upper_score, reason)
    try:
        for ph in phrases:
            t0o, t1o = ph[0]["ms"], ph[-1]["me"]
            fracs = (0.3, 0.7) if t1o - t0o > 0.9 else (0.5,)
            lo = up = 0.0
            for fr in fracs:
                t_out = t0o + fr * (t1o - t0o)
                t_src = _unmap_time(t_out, ranges)
                cap.set(cv2.CAP_PROP_POS_MSEC, t_src * 1000.0)
                ok, img = cap.read()
                if not ok or img is None:
                    continue
                gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
                cx = _crop_x_at(keypoints, t_out)
                if cx is None:
                    cx = (vw - crop_w) // 2
                # central 88% of the crop window = the caption's footprint
                bx0 = cx + 0.06 * crop_w
                bx1 = cx + 0.94 * crop_w
                lo = max(lo, _band_text_score(
                    gray, bx0, bx1,
                    CAP_BAND_LOWER[0] * vh / 1920, CAP_BAND_LOWER[1] * vh / 1920))
                up = max(up, _band_text_score(
                    gray, bx0, bx1,
                    CAP_BAND_UPPER[0] * vh / 1920, CAP_BAND_UPPER[1] * vh / 1920))
            if lo < CAP_TEXT_THRESHOLD:
                pos, reason = "lower", "lower band clean"
            elif up < lo:
                pos, reason = "upper", "lower band text-like, upper less busy"
            else:
                pos, reason = "lower", "both bands busy, lower less busy"
            raw.append([pos, round(lo, 3), round(up, 3), reason])
    finally:
        cap.release()
    # de-flap: an isolated single-phrase excursion up (<1.0s, neighbours
    # both lower) is reverted unless the lower band is extreme, so the
    # caption does not jump for one brief borderline graphic
    for i in range(1, len(raw) - 1):
        if raw[i][0] == "upper" and raw[i - 1][0] == raw[i + 1][0] == "lower":
            span = phrases[i][-1]["me"] - phrases[i][0]["ms"]
            if span < 1.0 and raw[i][1] < 0.16:
                raw[i][0] = "lower"
                raw[i][3] += "; reverted (isolated brief excursion)"
                info["smoothed"] += 1
    positions = []
    for i, (pos, lo, up, reason) in enumerate(raw):
        positions.append(pos)
        if pos == "upper":
            info["moved_phrases"] += 1
            info["moved_events"] += len(phrases[i])
        if i and pos != raw[i - 1][0]:
            info["flips"] += 1
        info["details"].append({
            "phrase": i, "t0": round(phrases[i][0]["ms"], 2),
            "t1": round(phrases[i][-1]["me"], 2),
            "text": " ".join(w["w"] for w in phrases[i]),
            "lower_score": lo, "upper_score": up,
            "position": pos, "reason": reason})
    return positions, info

def render_clip(src, cand, words, crop_x, out_path, crop_expr=None,
                crop_keypoints=None, vw=None, vh=None, cap_positions=None):
    ranges = keep_ranges(words, cand["start"], cand["end"])
    ass_path = os.path.join(WORK, f"cap_{int(cand['start']*10)}.ass")
    clip_words = [w for w in words if cand["start"] <= w["start"] < cand["end"]]
    positions, cap_info = None, {"phrases": 0, "moved_phrases": 0,
                                 "moved_events": 0, "flips": 0, "smoothed": 0,
                                 "details": [],
                                 "note": "no crop track; default position only"}
    if crop_keypoints and vw and vh:
        if cap_positions is not None:
            # caller supplied cached positions (plan cache hit): the
            # per-phrase detail log is not reconstructed, only counts
            positions = cap_positions
            cap_info = {"phrases": len(positions), "moved_phrases":
                        sum(1 for p in positions if p == "upper"),
                        "moved_events": 0, "flips": 0, "smoothed": 0,
                        "details": [],
                        "note": "caption positions from plan cache"}
        else:
            phrases = _build_phrases(clip_words, ranges)
            positions, cap_info = plan_caption_positions(
                src, phrases, ranges, crop_keypoints, vw, vh)
    build_ass(clip_words, ranges, ass_path, positions=positions)
    cap_info["_positions"] = positions
    fc = []
    for i, (a, b) in enumerate(ranges):
        fc.append(f"[0:v]trim=start={a:.3f}:end={b:.3f},setpts=PTS-STARTPTS[v{i}]")
        fc.append(f"[0:a]atrim=start={a:.3f}:end={b:.3f},asetpts=PTS-STARTPTS[a{i}]")
    vcat = "".join(f"[v{i}]" for i in range(len(ranges)))
    acat = "".join(f"[a{i}]" for i in range(len(ranges)))
    fc.append(f"{vcat}concat=n={len(ranges)}:v=1:a=0[cv]")
    fc.append(f"{acat}concat=n={len(ranges)}:v=0:a=1[ca]")
    x_arg = crop_expr if crop_expr else str(crop_x)
    fc.append("[cv]crop=w=ih*9/16:h=ih:x=" + x_arg + ":y=0,scale=1080:1920,"
              "setsar=1[sv]")
    fc.append(f"[sv]ass={ass_path}[vv]")
    fc.append("[ca]loudnorm=I=-14:TP=-1:LRA=11[aa]")
    r = run(["ffmpeg", "-y", "-v", "error", "-i", src,
             "-filter_complex", ";".join(fc),
             "-map", "[vv]", "-map", "[aa]",
             "-c:v", "libx264", "-preset", ENCODE_PRESET, "-crf", "23",
             "-maxrate", "1800k", "-bufsize", "3600k",
             "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out_path])
    if r.returncode != 0:
        raise RuntimeError("render failed: " + r.stderr[-800:])
    return ranges, cap_info

# ---------------------------------------------------------------- QA
def qa_clip(path):
    info = probe(path)
    fmt_dur = float(info["format"]["duration"])
    v = next(s for s in info["streams"] if s["codec_type"] == "video")
    # -vn: loudness needs only the audio stream; skipping the 1080p video
    # decode cut this measurement from 8.3s to 1.4s per clip with an
    # identical input_i value (v6 measurement, Beast clip1: -14.92 both).
    r = run(["ffmpeg", "-i", path, "-vn", "-af", "loudnorm=print_format=json",
             "-f", "null", "-"], )
    m = re.search(r'"input_i"\s*:\s*"([-\d.]+)"', r.stderr)
    loud = float(m.group(1)) if m else None
    frames = []
    base = os.path.splitext(os.path.basename(path))[0]
    for tag, frac in (("a", 0.3), ("b", 0.7)):
        fp = os.path.join(QA, f"{base}-{tag}.jpg")
        run(["ffmpeg", "-y", "-v", "error", "-ss", f"{fmt_dur*frac:.2f}",
             "-i", path, "-frames:v", "1", "-q:v", "3", fp])
        if os.path.exists(fp):
            frames.append(fp)
    return {"duration": round(fmt_dur, 2), "width": v["width"],
            "height": v["height"], "loudness_lufs": loud, "frames": frames}

# ---------------------------------------------------------------- plan cache (v6)
# --from-run re-renders used to recompute the whole crop plan (shot
# detection, face sampling, identity tracking, speaker analysis) plus
# caption placement on every run -- 46.2s + ~15s for the 3 Beast clips.
# The plan depends only on (source file, clip range, planning logic), so
# it is cached on disk in work/plan-cache.json. Bump PLAN_CACHE_VERSION
# whenever plan_crop_track / speaker / caption logic changes, or stale
# plans would be served silently.
PLAN_CACHE_VERSION = "v6.1"
_PLAN_CACHE = None

def _plan_cache():
    global _PLAN_CACHE
    if _PLAN_CACHE is None:
        try:
            with open(os.path.join(WORK, "plan-cache.json")) as f:
                _PLAN_CACHE = json.load(f)
        except Exception:
            _PLAN_CACHE = {}
    return _PLAN_CACHE

def _plan_cache_key(src, cand):
    import hashlib
    st = os.stat(src)
    raw = (f"{os.path.abspath(src)}|{st.st_size}|{int(st.st_mtime)}|"
           f"{cand['start']}|{cand['end']}|{PLAN_CACHE_VERSION}")
    return hashlib.sha1(raw.encode()).hexdigest()

def _plan_cache_put(key, entry):
    try:
        cache = _plan_cache()
        cache[key] = entry
        p = os.path.join(WORK, "plan-cache.json")
        with open(p + ".tmp", "w") as f:
            json.dump(cache, f)
        os.replace(p + ".tmp", p)
    except Exception:
        pass  # a cache write must never break a render

# ---------------------------------------------------------------- re-render mode (v2)
def rerun_from_run(args):
    """Re-render a previous run's selected clips with per-shot reframe.
    Transcription/scoring/selection are reused verbatim from the old run;
    only the crop stage changes. Old clips are left untouched."""
    global CLIPS, QA
    if args.clips_dir:
        CLIPS = os.path.join(HERE, args.clips_dir)
        os.makedirs(CLIPS, exist_ok=True)
    if args.qa_dir:
        QA = os.path.join(HERE, args.qa_dir)
        os.makedirs(QA, exist_ok=True)
    with open(args.from_run) as f:
        prev = json.load(f)
    src = prev["input"]
    info = probe(src)
    vs = next(s for s in info["streams"] if s["codec_type"] == "video")
    vw, vh = vs["width"], vs["height"]
    with open(os.path.join(WORK, "transcript.json")) as f:
        words = json.load(f)["words"]
    log(f"re-render {len(prev['clips'])} clips from {args.from_run} "
        f"(per-shot reframe) -> {CLIPS}")
    results = []
    with stage("render+qa"):
        for c in prev["clips"]:
            cand = {"start": c["start"], "end": c["end"],
                    "total": c["total"], "alasan": c.get("alasan", "")}
            ranges = keep_ranges(words, cand["start"], cand["end"])
            key = _plan_cache_key(src, cand)
            cached = _plan_cache().get(key)
            cap_positions = None
            t0 = time.time()
            if cached and cached.get("expr"):
                expr, method, pinfo = cached["expr"], cached["method"], \
                    cached["pinfo"]
                cap_positions = cached.get("cap_positions")
                method += "; plan from cache (v6)"
            else:
                try:
                    expr, method, pinfo = plan_crop_track(
                        src, cand, ranges, vw, vh, words=words)
                except Exception as e:
                    expr, method, pinfo = None, \
                        f"per-shot plan failed ({type(e).__name__}: {e})", {}
            plan_dt = round(time.time() - t0, 2)
            crop_x = 0
            if not expr:
                crop_x, legacy = detect_crop_x(src, cand["start"],
                                               cand["end"], vw, vh)
                method += f"; fallback: {legacy}"
            out = os.path.join(CLIPS, os.path.basename(c["file"]))
            t1 = time.time()
            ranges2, cap_info = render_clip(
                src, cand, words, crop_x, out, crop_expr=expr,
                crop_keypoints=pinfo.get("keypoints"), vw=vw, vh=vh,
                cap_positions=cap_positions)
            render_dt = round(time.time() - t1, 2)
            positions = cap_info.pop("_positions", None)
            if not cached and expr:
                _plan_cache_put(key, {"expr": expr, "method": method,
                                      "pinfo": pinfo,
                                      "cap_positions": positions})
            qa = qa_clip(out)
            results.append({**cand, "rank": c["rank"], "file": out,
                            "reframe": method, "plan": pinfo,
                            "plan_seconds": plan_dt,
                            "render_seconds": render_dt,
                            "kept_ranges": len(ranges2),
                            "captions": cap_info, "qa": qa})
            log(f"clip{c['rank']}: {qa['duration']}s score={c['total']} "
                f"plan={plan_dt}s render={render_dt}s reframe={method}")
    meta = {"mode": "per-shot reframe + active speaker + collision-aware captions re-render (v6: superfast encode, plan cache)",
            "based_on": os.path.abspath(args.from_run), "input": src,
            "timings": TIMINGS, "clips": results}
    meta_out = args.meta_out or os.path.join(HERE, "run-v2.json")
    with open(meta_out, "w") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    print(json.dumps({"timings": TIMINGS,
                      "clips": [{"file": r["file"], "score": r["total"],
                                 "duration": r["qa"]["duration"],
                                 "reframe": r["reframe"]} for r in results]},
                     ensure_ascii=False, indent=1))

# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("--model", default="small")
    ap.add_argument("--topn", type=int, default=3)
    ap.add_argument("--lang", default=None)
    ap.add_argument("--from-run", default=None,
                    help="re-render the clips listed in a previous run.json "
                         "with per-shot reframe (no transcribe/score)")
    ap.add_argument("--clips-dir", default=None)
    ap.add_argument("--qa-dir", default=None)
    ap.add_argument("--meta-out", default=None)
    args = ap.parse_args()

    if args.from_run:
        return rerun_from_run(args)
    src = os.path.abspath(args.input)
    meta = {"input": src, "stages": {}}

    with stage("ingest"):
        wav = ingest(src)
        info = probe(src)
        src_dur = float(info["format"]["duration"])
        vs = next(s for s in info["streams"] if s["codec_type"] == "video")
        vw, vh = vs["width"], vs["height"]
    meta["source_duration"] = round(src_dur, 2)
    log(f"source: {vw}x{vh}, {src_dur:.1f}s")

    with stage("transcribe"):
        try:
            tr = transcribe_local(wav, args.model)
        except Exception as e:
            log(f"local whisper failed ({e}); trying Gemini fallback")
            tr = transcribe_gemini(wav)
    meta["transcribe_engine"] = tr["engine"]
    meta["language"] = tr["language"]
    with open(os.path.join(WORK, "transcript.json"), "w") as f:
        json.dump(tr, f, ensure_ascii=False, indent=1)
    log(f"transcribed: engine={tr['engine']} lang={tr['language']} "
        f"words={len(tr['words'])} segments={len(tr['segments'])}")

    samples, sr = load_samples(wav)
    with stage("segment"):
        cands = build_candidates(tr, samples, sr)
    log(f"candidates: {len(cands)}")

    with stage("score"):
        engine = score_candidates(cands, lang=tr["language"], topn=args.topn)
    meta["scoring_engine"] = engine
    log(f"scoring engine: {engine}")
    with open(os.path.join(WORK, "candidates.json"), "w") as f:
        json.dump(cands, f, ensure_ascii=False, indent=1)

    picked = select_top(cands, args.topn)
    log(f"selected {len(picked)} clips")

    results = []
    with stage("render+qa"):
        for rank, c in enumerate(picked, 1):
            crop_x, method = detect_crop_x(src, c["start"], c["end"], vw, vh)
            out = os.path.join(CLIPS, f"clip{rank}-score{int(c['total'])}.mp4")
            ranges, _cap_info = render_clip(
                src, c, tr["words"], crop_x, out,
                crop_keypoints=[(0.0, crop_x),
                                (c["end"] - c["start"], crop_x)],
                vw=vw, vh=vh)
            qa = qa_clip(out)
            results.append({**c, "rank": rank, "file": out, "reframe": method,
                            "kept_ranges": len(ranges), "qa": qa})
            log(f"clip{rank}: {qa['duration']}s score={c['total']} "
                f"reframe={method} loud={qa['loudness_lufs']}")
    meta["timings"] = TIMINGS
    meta["clips"] = results
    with open(os.path.join(HERE, "run.json"), "w") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    print(json.dumps({"engine_transcribe": meta["transcribe_engine"],
                      "engine_score": engine, "timings": TIMINGS,
                      "clips": [{"file": r["file"], "score": r["total"],
                                 "duration": r["qa"]["duration"],
                                 "alasan": r["alasan"]} for r in results]},
                     ensure_ascii=False, indent=1))

if __name__ == "__main__":
    main()
