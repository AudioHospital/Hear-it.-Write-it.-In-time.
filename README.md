# Audio Hospital — Live Lyrics

Hear it. Write it. In time.

Upload a song; the app transcribes the vocals with word-level timestamps and shows the lyrics synchronised to playback. Uncertain words are flagged, never invented.

## Setup

Requirements: Python 3.10+, `ffmpeg` (provides `ffprobe`) on PATH.

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --port 8000
# open http://localhost:8000
```

Speech recognition is **faster-whisper** running locally. No API key is needed, but the first run downloads the model (internet access to Hugging Face required once).

| Env var | Default | Meaning |
|---|---|---|
| `WHISPER_MODEL` | `small` | `tiny`, `base`, `small`, `medium`, `large-v3`. Larger = more accurate, slower. Use `large-v3` on a GPU for best lyric accuracy. |
| `WHISPER_DEVICE` / `WHISPER_COMPUTE` | `auto` / `default` | e.g. `cuda` / `float16` |
| `WHISPER_VAD` | `0` | Set `1` to enable voice-activity filtering (can clip sung vocals). |
| `CONFIRMED_MIN` / `PROBABLE_MIN` | `0.75` / `0.45` | Word-probability thresholds for confirmed / probable / unclear. |
| `MAX_UPLOAD_MB` | `100` | Upload limit. |
| `RETENTION_DAYS` | `30` | Files older than this are deleted at startup. `0` keeps until the user deletes. |
| `DATA_DIR` | `./data` | Where uploads and transcripts live. |

## What works (Stages 1, 2 and 4)

- Drag-and-drop / browse upload; MP3, WAV, M4A, FLAC, AAC; type, size and decodability validation.
- Player: play/pause, restart, seek (waveform click), speed, volume, timestamp, metadata.
- Background transcription; lines appear as recognised, tied to their original audio timestamps. Honest progress.
- Word-level timestamps, current-line and current-word highlighting, auto-scroll (toggleable, manual scroll is free), click a word or timestamp to jump.
- Confidence tiers: confirmed / probable / unclear.
- Editing: edit word, edit line, add, remove, mark uncertain, replay around word or line, undo/redo. Edited timing is flagged "estimated" when a line's word count changes. Edits autosave to the browser and are saved to the server with **Save**; they are never overwritten by automatic transcription.
- Export: TXT, DOCX, SRT, VTT, LRC; copy to clipboard. Unsaved edits are saved before export.
- Delete a file and its transcript at any time.

## Honest limitations

- **Live mode is not yet streaming recognition.** The whole file is transcribed in the background; Live mode reveals only lines the playhead has reached. True real-time transcription of a playing source (microphone, tab audio, WebSocket streaming) is Stage 3/5 and **not implemented**. Spotify/YouTube capture is not claimed or supported.
- Whisper is built for speech. Rap/singing over loud instrumentals can produce errors or omissions; that is what the confidence flags are for. Word timestamps come from Whisper's own alignment, not a dedicated forced aligner.
- Ad-lib / background-vocal detection, vocal separation (e.g. Demucs) and noise reduction are not implemented.
- Storage is local disk with no accounts. Files are private only in the sense that no public listing/route exists; anyone who can reach the server and knows a job ID can fetch it. Add authentication before any shared deployment. PostgreSQL / object storage are not used yet.
- Waveform is skipped for files over 60 MB. Long files transcribe slowly on CPU.
- Only transcribe audio you are authorised to use; the app does not grant redistribution rights over lyrics.

## Install as an app (PWA)

Open the site in Chrome on Android (or desktop) and use **Install app** or the browser menu. Installed, it runs full-screen with its own icon, lock-screen media controls, and an offline app shell. PWAs require **HTTPS** (localhost is exempt), so put it behind a TLS proxy such as Caddy or nginx when deploying. Transcription itself always needs the server; offline you can open the app but not upload or load files.

## On-device engine (no server needed)

With no server configured, the app transcribes **in the browser** using Whisper (`onnx-community/whisper-{tiny,base,small}_timestamped` via transformers.js 3.8.1, loaded from jsDelivr / Hugging Face). Works on GitHub Pages, fully private (audio never leaves the device), and files/transcripts persist in IndexedDB. Pick the quality under **Engine settings**; `Auto` uses a server if one answers, otherwise the device.

Trade-offs, stated plainly:
- First run downloads the model (roughly 60-250 MB depending on quality), then it is cached by the browser.
- Uses WebGPU when available, otherwise slower WASM/CPU. Long songs on phones can take minutes.
- Audio is processed in 28-second windows, so a word straddling a boundary can be clipped; near-silent windows are skipped to avoid hallucinated lyrics.
- This engine reports **no per-word confidence**, so words show as "probable". Words with degenerate timing (under 30 ms or over 6 s) are flagged "unclear" as a heuristic, not a measurement. Use the server engine when you need real confidence scores.
- The `small` model id and WebGPU path were not testable in the build sandbox; if a model fails to load you get an error message instead of fake output.

## Hosting on GitHub Pages (frontend only)

GitHub Pages serves static files only, so it cannot run the Python server, but the on-device engine works there as-is. For higher accuracy you can also run the backend elsewhere (your own machine with an HTTPS tunnel, a VPS, Render, Fly.io, a GPU box...):

1. Deploy the backend over **https** with `ALLOWED_ORIGINS=https://<user>.github.io` set.
2. Open the Pages site, expand **Server settings**, enter the backend URL, **Save & test**.

Note: GitHub Pages is public, but the backend you point it at holds the uploaded audio, so add authentication before exposing it.

## Layout (flat — no subfolders)

```
main.py                 API, jobs, validation, persistence, serves the files below
transcriber.py          faster-whisper wrapper + confidence tiers
exporters.py            TXT / SRT / VTT / LRC / DOCX
index.html styles.css app.js    frontend (no build step)
local.js worker.js              on-device engine (IndexedDB, Whisper worker, client exports)
sw.js manifest.webmanifest      PWA service worker + manifest
favicon.svg icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png
requirements.txt .gitignore README.md
```

Only the whitelisted frontend files are served; source files are not exposed. A `data/` folder is created at runtime (git-ignored) for uploads and transcripts. Bump `CACHE` in `sw.js` when you want to force clients to drop the old shell.

Next: Stage 3 (WebSocket streaming), auth + Postgres, vocal separation.
