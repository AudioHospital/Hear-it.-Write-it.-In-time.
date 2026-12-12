/* In-browser engine: IndexedDB storage, Whisper worker control, client-side exports.
   Used when no transcription server is configured (e.g. GitHub Pages). Exposes window.Local. */
(function () {
  "use strict";
  const LANG = { en: "english", es: "spanish", fr: "french", de: "german", pt: "portuguese", it: "italian", af: "afrikaans", sw: "swahili" };
  const MODELS = { tiny: "onnx-community/whisper-tiny_timestamped", base: "onnx-community/whisper-base_timestamped", small: "onnx-community/whisper-small_timestamped" };
  const MEM = {};      // live jobs while processing
  let worker = null, chain = Promise.resolve();
  const clone = (o) => JSON.parse(JSON.stringify(o));

  /* ---------- IndexedDB ---------- */
  let dbp = null;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open("audio-hospital", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("jobs", { keyPath: "id" });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => {
    const t = d.transaction("jobs", mode), q = fn(t.objectStore("jobs"));
    t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error); }); };
  const getRec = (id) => tx("readonly", (s) => s.get(id));
  const putRec = (rec) => tx("readwrite", (s) => s.put(rec));

  /* ---------- audio decode ---------- */
  const MAX_LOCAL_MB = 150;
  async function decode(file) {
    if (file.size > MAX_LOCAL_MB * 1048576)
      throw new Error(`This file is ${(file.size / 1048576).toFixed(0)} MB, too large to decode on-device (limit ${MAX_LOCAL_MB} MB). Convert to a smaller MP3 or use the server engine.`);
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    let dec;
    try {
      dec = await ctx.decodeAudioData(await file.arrayBuffer());
    } catch (e) {
      throw new Error("Could not decode this file. It may be too large for this device's memory or use an unsupported codec. Try a compressed MP3 (under ~10 minutes) or use the server engine.");
    } finally { ctx.close(); }
    try {
      const SR = 16000, n = Math.ceil(dec.duration * SR);
      const off = new OfflineAudioContext(1, n, SR);   // mixes down to mono + resamples
      const src = off.createBufferSource(); src.buffer = dec; src.connect(off.destination); src.start();
      const out = await off.startRendering();
      return { pcm: out.getChannelData(0).slice(), duration: dec.duration };
    } catch (e) {
      throw new Error("Ran out of memory while preparing this audio. Try a shorter or smaller file, or use the server engine.");
    }
  }
  function peaksOf(pcm, N = 1400) {
    const step = Math.floor(pcm.length / N) || 1, out = new Array(N);
    for (let i = 0; i < N; i++) { let m = 0; const s = i * step; for (let j = 0; j < step; j += 8) m = Math.max(m, Math.abs(pcm[s + j] || 0)); out[i] = +m.toFixed(3); }
    return out;
  }

  /* ---------- worker ---------- */
  function getWorker() {
    if (worker) return worker;
    worker = new Worker("worker.js", { type: "module" });
    worker.onmessage = (e) => {
      const m = e.data, job = MEM[m.id]; if (!job) return;
      if (m.type === "download") { job.stage = `Downloading speech model ${Math.round(m.progress * 100)}% (first run only)`; }
      else if (m.type === "stage") job.stage = m.stage;
      else if (m.type === "device") job.engine = m.device === "webgpu" ? "browser (WebGPU)" : "browser (CPU/WASM)";
      else if (m.type === "lines") {
        job.stage = "Transcribing";
        for (const ws of m.lines) { job.segments.push({ id: job.segments.length, start: ws[0].start, end: ws[ws.length - 1].end, words: ws }); }
        job.progress = Math.min(0.99, m.progress);
      } else if (m.type === "done") { finish(job, "done"); }
      else if (m.type === "error") { job.error = m.error; finish(job, "failed"); }
    };
    worker.onerror = (e) => { Object.values(MEM).forEach((j) => { j.error = "Speech engine failed to start: " + (e.message || "worker error") + ". Your browser may not support module workers."; finish(j, "failed"); }); };
    return worker;
  }
  async function finish(job, status) {
    job.status = status; job.updated = Date.now() / 1000;
    if (status === "done") { job.progress = 1; job.stage = "Complete"; if (!job.segments.length) job.notice = "No vocals or speech were recognised in this file."; }
    const rec = await getRec(job.id).catch(() => null);
    if (rec) { rec.job = clone(job); await putRec(rec); }
    delete MEM[job.id];
    if (job._resolve) job._resolve();
  }

  /* ---------- API ---------- */
  async function create(file, language, modelKey) {
    const { pcm, duration } = await decode(file);
    const peaks = peaksOf(pcm);
    const id = "l" + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const ext = (file.name.match(/\.[^.]+$/) || [""])[0].toLowerCase();
    const job = { id, filename: file.name, title: file.name.replace(/\.[^.]+$/, ""), ext, size: file.size, duration, tags: {},
      status: "queued", stage: "Queued", progress: 0, segments: [], user_edited: false, created: Date.now() / 1000, updated: Date.now() / 1000,
      local: true, peaks, engine: "browser", language: language || "", model: modelKey };
    await putRec({ id, job: clone(job), blob: file });
    MEM[id] = job;
    const run = () => new Promise((resolve) => {
      job._resolve = resolve; job.status = "processing"; job.stage = "Loading speech model";
      getWorker().postMessage({ type: "run", id, audio: pcm, language: LANG[language] || null, model: MODELS[modelKey] || MODELS.base }, [pcm.buffer]);
    });
    chain = chain.then(run, run);
    return id;
  }
  async function get(id) {
    if (MEM[id]) { const j = clone(Object.fromEntries(Object.entries(MEM[id]).filter(([k]) => k[0] !== "_"))); return j; }
    const rec = await getRec(id); if (!rec) return null;
    const j = rec.job;
    if (j.status === "queued" || j.status === "processing") { j.status = "failed"; j.error = "Processing was interrupted (page closed or refreshed). Upload again to retry."; }
    return j;
  }
  async function list() {
    const d = await db();
    const all = await new Promise((res) => { const r = d.transaction("jobs").objectStore("jobs").getAll(); r.onsuccess = () => res(r.result); });
    return all.map((r) => MEM[r.id] || r.job).sort((a, b) => b.created - a.created);
  }
  async function save(id, segments) {
    const rec = await getRec(id); if (!rec) throw new Error("File no longer exists");
    rec.job.segments = segments; rec.job.user_edited = true; rec.job.updated = Date.now() / 1000;
    await putRec(rec);
  }
  async function del(id) { await tx("readwrite", (s) => s.delete(id)); delete MEM[id]; }
  async function audioBlob(id) { const rec = await getRec(id); return rec && rec.blob; }
  const urls = {};
  async function audioUrl(id) { if (!urls[id]) { const b = await audioBlob(id); urls[id] = URL.createObjectURL(b); } return urls[id]; }

  /* ---------- exports (mirror backend/exporters.py) ---------- */
  const lt = (s) => s.words.map((w) => w.w).join(" ").trim();
  const lines = (job) => job.segments.filter((s) => lt(s));
  function ts(t, sep) { const ms = Math.round(Math.max(0, t) * 1000); const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60, x = ms % 1000;
    const p = (n, w = 2) => String(n).padStart(w, "0"); return `${p(h)}:${p(m)}:${p(s)}${sep}${p(x, 3)}`; }
  function lrc(t) { const cs = Math.round(Math.max(0, t) * 100); const m = Math.floor(cs / 6000), s = Math.floor(cs / 100) % 60, c = cs % 100;
    const p = (n) => String(n).padStart(2, "0"); return `${p(m)}:${p(s)}.${p(c)}`; }
  const FMT = {
    txt: (j) => lines(j).map(lt).join("\n") + "\n",
    srt: (j) => lines(j).map((s, i) => `${i + 1}\n${ts(s.start, ",")} --> ${ts(s.end, ",")}\n${lt(s)}\n`).join("\n"),
    vtt: (j) => "WEBVTT\n\n" + lines(j).map((s) => `${ts(s.start, ".")} --> ${ts(s.end, ".")}\n${lt(s)}\n`).join("\n"),
    lrc: (j) => `[ti:${j.title}]\n[by:Audio Hospital - Live Lyrics]\n` + lines(j).map((s) => `[${lrc(s.start)}]${lt(s)}`).join("\n") + "\n",
  };
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

  // Minimal DOCX: a ZIP (stored, no compression) of three XML parts.
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (b) => { let c = ~0; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return ~c >>> 0; };
  function zip(files) {
    const enc = new TextEncoder(), parts = [], central = []; let off = 0;
    for (const [name, text] of files) {
      const n = enc.encode(name), d = enc.encode(text), crc = crc32(d);
      const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, crc, true);
      h.setUint32(18, d.length, true); h.setUint32(22, d.length, true); h.setUint16(26, n.length, true);
      parts.push(new Uint8Array(h.buffer), n, d);
      const c = new DataView(new ArrayBuffer(46)); c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true);
      c.setUint32(16, crc, true); c.setUint32(20, d.length, true); c.setUint32(24, d.length, true); c.setUint16(28, n.length, true); c.setUint32(42, off, true);
      central.push(new Uint8Array(c.buffer), n); off += 30 + n.length + d.length;
    }
    const csize = central.reduce((a, b) => a + b.length, 0);
    const e = new DataView(new ArrayBuffer(22)); e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, csize, true); e.setUint32(16, off, true);
    return new Blob([...parts, ...central, new Uint8Array(e.buffer)]);
  }
  function docx(j) {
    const para = (t, o = "") => `<w:p>${o}<w:r><w:t xml:space="preserve">${esc(t)}</w:t></w:r></w:p>`;
    const body = para(j.title || "Transcription", '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>') +
      para("Transcribed with Audio Hospital - Live Lyrics. Verify against the recording.") +
      lines(j).map((s) => para(`[${lrc(s.start)}] ${lt(s)}`)).join("");
    return zip([
      ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
      ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
      ["word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`],
    ]);
  }
  function exportFile(job, fmt) {
    const name = job.filename.replace(/\.[^.]+$/, "");
    const blob = fmt === "docx" ? docx(job) : new Blob([FMT[fmt](job)], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${name}.${fmt}`;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  window.Local = { create, get, list, save, del, audioUrl, audioBlob, exportFile, FMT, supported: () => !!(window.Worker && window.indexedDB && (window.AudioContext || window.webkitAudioContext)) };
})();
