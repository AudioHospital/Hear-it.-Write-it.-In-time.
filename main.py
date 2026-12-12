"""Audio Hospital - Live Lyrics: FastAPI backend.

Run:  uvicorn main:app --port 8000
Storage is local disk (data/<job_id>/). Swap for object storage + PostgreSQL later.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response

import exporters
import transcriber

ROOT = Path(__file__).resolve().parent
DATA = Path(os.getenv("DATA_DIR", ROOT / "data"))
DATA.mkdir(parents=True, exist_ok=True)

MAX_MB = int(os.getenv("MAX_UPLOAD_MB", "100"))
ALLOWED = {".mp3", ".wav", ".m4a", ".flac", ".aac"}
RETENTION_DAYS = int(os.getenv("RETENTION_DAYS", "30"))  # 0 = keep until user deletes

app = FastAPI(title="Audio Hospital - Live Lyrics")
# CORS lets a separately hosted frontend (e.g. GitHub Pages) call this API.
# Set ALLOWED_ORIGINS="https://audiohospital.github.io" to restrict it (recommended).
_origins = [o.strip() for o in os.getenv("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
app.add_middleware(CORSMiddleware, allow_origins=_origins, allow_methods=["*"], allow_headers=["*"],
                   expose_headers=["Content-Disposition", "Accept-Ranges", "Content-Range"])
pool = ThreadPoolExecutor(max_workers=int(os.getenv("WORKERS", "1")))
_lock = threading.Lock()
JOBS: dict[str, dict] = {}


# ---------- persistence ----------
def jdir(job_id: str) -> Path:
    if not job_id.isalnum():
        raise HTTPException(400, "Bad job id")
    return DATA / job_id


def save_job(job: dict) -> None:
    d = jdir(job["id"])
    tmp = d / "job.json.tmp"
    tmp.write_text(json.dumps(job))
    tmp.replace(d / "job.json")


def load_job(job_id: str) -> dict:
    with _lock:
        if job_id in JOBS:
            return JOBS[job_id]
    f = jdir(job_id) / "job.json"
    if not f.exists():
        raise HTTPException(404, "Not found")
    job = json.loads(f.read_text())
    if job["status"] in ("queued", "processing"):  # server restarted mid-job
        job["status"] = "failed"
        job["error"] = "Processing was interrupted by a server restart. Re-upload to retry."
    with _lock:
        JOBS[job_id] = job
    return job


def purge_expired() -> None:
    if RETENTION_DAYS <= 0:
        return
    cutoff = time.time() - RETENTION_DAYS * 86400
    for d in DATA.iterdir():
        if d.is_dir() and d.stat().st_mtime < cutoff:
            shutil.rmtree(d, ignore_errors=True)


purge_expired()


# ---------- processing ----------
def probe(path: Path) -> dict:
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration:format_tags",
             "-of", "json", str(path)],
            capture_output=True, text=True, timeout=30, check=True)
        fmt = json.loads(out.stdout).get("format", {})
        tags = {k.lower(): v for k, v in (fmt.get("tags") or {}).items()}
        return {"duration": float(fmt["duration"]), "tags": tags}
    except Exception:
        return {}


def run_job(job_id: str, audio: Path, language: str | None) -> None:
    job = JOBS[job_id]
    try:
        job["status"] = "processing"
        job["stage"] = "Loading speech model"
        transcriber.get_model()
        job["stage"] = "Transcribing"

        def on_info(info: dict) -> None:
            job.update(info)

        for seg in transcriber.transcribe(str(audio), language, on_info):
            with _lock:
                job["segments"].append(seg)
            dur = job.get("duration") or 0
            if dur:
                job["progress"] = round(min(0.99, seg["end"] / dur), 3)
        job["progress"] = 1.0
        job["status"] = "done"
        job["stage"] = "Complete"
        if not job["segments"]:
            job["notice"] = "No vocals or speech were recognised in this file."
    except Exception as e:  # noqa: BLE001
        job["status"] = "failed"
        job["error"] = f"{type(e).__name__}: {e}"
    finally:
        job["updated"] = time.time()
        save_job(job)


# ---------- API ----------
@app.post("/api/jobs")
async def create_job(file: UploadFile = File(...), language: str = Form("")):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in ALLOWED:
        raise HTTPException(400, f"Unsupported type '{ext}'. Allowed: {', '.join(sorted(ALLOWED))}")
    job_id = uuid.uuid4().hex
    d = DATA / job_id
    d.mkdir(parents=True)
    audio = d / f"audio{ext}"
    size = 0
    with audio.open("wb") as out:
        while chunk := await file.read(1 << 20):
            size += len(chunk)
            if size > MAX_MB * 1024 * 1024:
                out.close()
                shutil.rmtree(d, ignore_errors=True)
                raise HTTPException(413, f"File exceeds {MAX_MB} MB limit")
            out.write(chunk)
    meta = probe(audio)
    if "duration" not in meta:  # not decodable as audio
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, "File could not be read as audio.")
    job = {
        "id": job_id, "filename": file.filename, "title": Path(file.filename).stem,
        "ext": ext, "size": size, "duration": meta["duration"], "tags": meta["tags"],
        "status": "queued", "stage": "Queued", "progress": 0.0,
        "segments": [], "user_edited": False, "created": time.time(), "updated": time.time(),
    }
    with _lock:
        JOBS[job_id] = job
    save_job(job)
    pool.submit(run_job, job_id, audio, language.strip() or None)
    return {"id": job_id}


@app.get("/api/jobs")
def list_jobs():
    items = []
    for d in DATA.iterdir():
        f = d / "job.json"
        if f.exists():
            try:
                j = load_job(d.name)
            except HTTPException:
                continue
            items.append({k: j.get(k) for k in ("id", "filename", "status", "duration", "created", "user_edited")})
    return sorted(items, key=lambda x: -(x["created"] or 0))


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = load_job(job_id)
    with _lock:
        return JSONResponse(json.loads(json.dumps(job)))


@app.put("/api/jobs/{job_id}/transcript")
async def save_transcript(job_id: str, body: dict):
    job = load_job(job_id)
    if job["status"] != "done":
        raise HTTPException(409, "Transcript can be saved once processing finishes.")
    segs = body.get("segments")
    if not isinstance(segs, list):
        raise HTTPException(400, "segments required")
    with _lock:
        job["segments"] = segs
        job["user_edited"] = True
        job["updated"] = time.time()
    save_job(job)
    return {"ok": True}


@app.get("/api/jobs/{job_id}/audio")
def get_audio(job_id: str):
    job = load_job(job_id)
    p = jdir(job_id) / f"audio{job['ext']}"
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p)  # supports HTTP range requests for seeking


@app.get("/api/jobs/{job_id}/export/{fmt}")
def export(job_id: str, fmt: str):
    job = load_job(job_id)
    name = Path(job["filename"]).stem
    if fmt == "docx":
        return Response(exporters.to_docx(job), media_type=
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                        headers={"Content-Disposition": f'attachment; filename="{name}.docx"'})
    if fmt not in exporters.FORMATS:
        raise HTTPException(400, "Unknown format")
    fn, mime = exporters.FORMATS[fmt]
    return Response(fn(job), media_type=mime,
                    headers={"Content-Disposition": f'attachment; filename="{name}.{fmt}"'})


@app.delete("/api/jobs/{job_id}")
def delete_job(job_id: str):
    d = jdir(job_id)
    with _lock:
        JOBS.pop(job_id, None)
    if d.exists():
        shutil.rmtree(d, ignore_errors=True)
    return {"ok": True}


@app.get("/api/health")
def health():
    return {"ok": True, "model": os.getenv("WHISPER_MODEL", "small"), "max_upload_mb": MAX_MB,
            "retention_days": RETENTION_DAYS}


# ---------- PWA / static files (flat folder: serve ONLY this whitelist, never source code) ----------
PUBLIC = {
    "index.html": "text/html", "styles.css": "text/css", "app.js": "text/javascript",
    "sw.js": "text/javascript", "local.js": "text/javascript", "worker.js": "text/javascript", "manifest.webmanifest": "application/manifest+json",
    "favicon.svg": "image/svg+xml", "icon-192.png": "image/png", "icon-512.png": "image/png",
    "icon-maskable-512.png": "image/png", "apple-touch-icon.png": "image/png",
}


@app.get("/")
def index():
    return FileResponse(ROOT / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/{name}")
def public_file(name: str):
    if name not in PUBLIC:
        raise HTTPException(404)
    # no-cache: browser revalidates; the service worker handles offline caching
    return FileResponse(ROOT / name, media_type=PUBLIC[name], headers={"Cache-Control": "no-cache"})
