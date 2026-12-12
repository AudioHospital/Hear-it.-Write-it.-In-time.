/* In-browser speech recognition worker (Whisper via transformers.js, ONNX). Module worker.
   Audio is processed in ~28 s windows so results stream out progressively with real timestamps.
   Nothing leaves the device except the one-time model download from Hugging Face. */
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/+esm";

env.allowLocalModels = false;

const SR = 16000, WIN = 28 * SR;
let pipe = null, loaded = "", device = "";

async function load(model, post) {
  if (pipe && loaded === model) return;
  const files = {};
  const progress_callback = (p) => {
    if (p.status === "progress" && p.file) {
      files[p.file] = p;
      let l = 0, t = 0;
      for (const f of Object.values(files)) { l += f.loaded || 0; t += f.total || 0; }
      if (t) post({ type: "download", progress: l / t });
    }
  };
  const dtype = { encoder_model: "fp32", decoder_model_merged: "q4" };
  const make = (dev) => pipeline("automatic-speech-recognition", model, { dtype, device: dev, progress_callback });
  pipe = null;
  if (self.navigator && navigator.gpu) {
    try { pipe = await make("webgpu"); device = "webgpu"; } catch { pipe = null; }
  }
  if (!pipe) { pipe = await make("wasm"); device = "wasm"; }
  loaded = model;
}

function rms(a) { let s = 0; for (let i = 0; i < a.length; i += 4) s += a[i] * a[i]; return Math.sqrt(s / (a.length / 4 || 1)); }

function toLines(words) {
  const lines = []; let cur = [];
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && (w.start - prev.end > 0.7 || cur.length >= 9 || /[.!?]$/.test(prev.w))) { lines.push(cur); cur = []; }
    cur.push(w);
  }
  if (cur.length) lines.push(cur);
  return lines;
}

async function transcribeWindow(slice, language) {
  const opts = { return_timestamps: "word", task: "transcribe" };
  if (language) opts.language = language;
  return pipe(slice, opts);
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type !== "run") return;
  const post = (d) => self.postMessage({ id: m.id, ...d });
  try {
    post({ type: "stage", stage: "Loading speech model" });
    await load(m.model, post);
    post({ type: "device", device });
    post({ type: "stage", stage: "Transcribing" });
    const audio = m.audio, total = audio.length;
    for (let off = 0; off < total; off += WIN) {
      const slice = audio.subarray(off, Math.min(total, off + WIN));
      const t0 = off / SR;
      let words = [];
      if (rms(slice) > 0.002) { // skip near-silence: avoids hallucinated lyrics
        let out;
        try { out = await transcribeWindow(slice, m.language); }
        catch (err) {
          if (device !== "webgpu") throw err;
          // GPU inference failed: fall back to the CPU/WASM backend and retry this window.
          pipe = await pipeline("automatic-speech-recognition", m.model, { dtype: { encoder_model: "fp32", decoder_model_merged: "q4" }, device: "wasm" });
          device = "wasm"; loaded = m.model;
          out = await transcribeWindow(slice, m.language);
        }
        for (const c of out.chunks || []) {
          const text = (c.text || "").trim();
          if (!text) continue;
          const s = (c.timestamp[0] ?? 0) + t0;
          let en = (c.timestamp[1] ?? c.timestamp[0] + 0.3) + t0;
          if (!(en > s)) en = s + 0.05;
          // No per-word probability exists in this engine; flag degenerate timings as unclear.
          const degenerate = en - s < 0.03 || en - s > 6;
          words.push({ w: text, start: +s.toFixed(3), end: +en.toFixed(3), p: degenerate ? 0.2 : 0.6, status: degenerate ? "unclear" : "probable", edited: false });
        }
      }
      post({ type: "lines", lines: toLines(words), progress: Math.min(1, (off + WIN) / total) });
    }
    post({ type: "done" });
  } catch (err) {
    post({ type: "error", error: String(err && err.message ? err.message : err) });
  }
};
