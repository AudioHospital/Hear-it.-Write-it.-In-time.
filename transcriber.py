"""Speech recognition + word timestamps via faster-whisper (local, no API key).

Segments are yielded progressively so the UI can show results as soon as they exist,
each tied to its ORIGINAL audio timestamps. Nothing is invented: low-confidence words
are classified, never replaced.
"""
from __future__ import annotations

import os
import threading
from typing import Callable, Iterator

CONFIRMED_MIN = float(os.getenv("CONFIRMED_MIN", "0.75"))
PROBABLE_MIN = float(os.getenv("PROBABLE_MIN", "0.45"))

_model = None
_model_lock = threading.Lock()


def classify(p: float) -> str:
    if p >= CONFIRMED_MIN:
        return "confirmed"
    if p >= PROBABLE_MIN:
        return "probable"
    return "unclear"


def get_model():
    global _model
    with _model_lock:
        if _model is None:
            from faster_whisper import WhisperModel

            name = os.getenv("WHISPER_MODEL", "small")
            device = os.getenv("WHISPER_DEVICE", "auto")
            compute = os.getenv("WHISPER_COMPUTE", "default")
            _model = WhisperModel(name, device=device, compute_type=compute)
        return _model


def transcribe(path: str, language: str | None, on_info: Callable[[dict], None]) -> Iterator[dict]:
    model = get_model()
    segments, info = model.transcribe(
        path,
        language=language or None,
        word_timestamps=True,
        # VAD can clip sung/rapped vocals over loud instrumentals, so it is opt-in.
        vad_filter=os.getenv("WHISPER_VAD", "0") == "1",
        condition_on_previous_text=False,  # reduces repetition loops/hallucinated lyrics
        beam_size=5,
    )
    on_info({
        "language": info.language,
        "language_probability": round(float(info.language_probability), 3),
        "duration": round(float(info.duration), 2),
    })
    for i, seg in enumerate(segments):
        words = []
        for w in seg.words or []:
            text = w.word.strip()
            if not text:
                continue
            p = float(w.probability)
            words.append({
                "w": text,
                "start": round(float(w.start), 3),
                "end": round(float(w.end), 3),
                "p": round(p, 3),
                "status": classify(p),
                "edited": False,
            })
        if not words:
            continue
        yield {"id": i, "start": words[0]["start"], "end": words[-1]["end"], "words": words}
