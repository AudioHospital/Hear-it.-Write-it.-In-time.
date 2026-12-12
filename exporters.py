"""Export generation: TXT, SRT, VTT, LRC, DOCX. Pure functions over the transcript model.

Transcript model:
  segments: [{id, start, end, words: [{w, start, end, p, status, edited}]}]
"""
from __future__ import annotations

import io


def line_text(seg: dict) -> str:
    return " ".join(w["w"] for w in seg["words"]).strip()


def _ts(t: float, sep: str) -> str:
    t = max(0.0, t)
    ms = int(round(t * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{ms:03d}"


def _lrc_ts(t: float) -> str:
    cs = int(round(max(0.0, t) * 100))
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{m:02d}:{s:02d}.{cs:02d}"


def _lines(transcript: dict):
    for seg in transcript["segments"]:
        text = line_text(seg)
        if text:
            yield seg, text


def to_txt(tr: dict) -> str:
    return "\n".join(t for _, t in _lines(tr)) + "\n"


def to_srt(tr: dict) -> str:
    out = []
    for i, (seg, text) in enumerate(_lines(tr), 1):
        out.append(f"{i}\n{_ts(seg['start'], ',')} --> {_ts(seg['end'], ',')}\n{text}\n")
    return "\n".join(out)


def to_vtt(tr: dict) -> str:
    out = ["WEBVTT\n"]
    for seg, text in _lines(tr):
        out.append(f"{_ts(seg['start'], '.')} --> {_ts(seg['end'], '.')}\n{text}\n")
    return "\n".join(out)


def to_lrc(tr: dict) -> str:
    head = []
    if tr.get("title"):
        head.append(f"[ti:{tr['title']}]")
    head.append("[by:Audio Hospital - Live Lyrics]")
    body = [f"[{_lrc_ts(seg['start'])}]{text}" for seg, text in _lines(tr)]
    return "\n".join(head + body) + "\n"


def to_docx(tr: dict) -> bytes:
    from docx import Document

    doc = Document()
    doc.add_heading(tr.get("title") or "Transcription", level=1)
    doc.add_paragraph("Transcribed with Audio Hospital - Live Lyrics. Verify against the recording.")
    for seg, text in _lines(tr):
        p = doc.add_paragraph()
        r = p.add_run(f"[{_lrc_ts(seg['start'])}] ")
        r.italic = True
        p.add_run(text)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


FORMATS = {
    "txt": (to_txt, "text/plain; charset=utf-8"),
    "srt": (to_srt, "application/x-subrip; charset=utf-8"),
    "vtt": (to_vtt, "text/vtt; charset=utf-8"),
    "lrc": (to_lrc, "text/plain; charset=utf-8"),
}
