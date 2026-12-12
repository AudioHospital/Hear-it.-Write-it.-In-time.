"use strict";
const $ = (id) => document.getElementById(id);
/* Backend base URL. Empty = same origin (server serves this page). On static hosts such as
   GitHub Pages there is no backend, so the user sets the address of their own server. */
const getBase = () => { try { return (localStorage.getItem("ah-server") || "").replace(/\/+$/, ""); } catch { return ""; } };
const apiUrl = (p) => getBase() + "/api" + p;
const api = (p, o) => fetch(apiUrl(p), o);
/* Engine: "local" = Whisper in this browser; "server" = Python backend. Jobs remember their own engine by id. */
const isLocalId = (id) => id[0] === "l";
const getPref = (k, d) => { try { return localStorage.getItem(k) || d; } catch { return d; } };
const setPref = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };
async function pickEngine() {
  const pref = getPref("ah-engine", "auto");
  if (pref === "local") return "local";
  if (pref === "server") return "server";
  if (getBase()) return "server";
  try { const r = await fetch("api/health", { signal: AbortSignal.timeout(1500) }); if (r.ok && (await r.json()).ok) return "server"; } catch { /* none */ }
  return "local";
}
async function errMsg(r) {
  try { const j = await r.json(); if (j.detail) return j.detail; } catch { /* not JSON */ }
  if (r.status === 413) return "File is too large for this server (it has an upload limit, and a proxy in front of it may have a smaller one).";
  if (r.status === 404 || r.status === 405 || r.status === 501)
    return "No transcription server found at this address. This page is static; point it at a running Audio Hospital server (Server settings below).";
  return `Server error ${r.status}`;
}

const S = {
  job: null, segs: [], mode: "full", sel: null, dirty: false,
  undo: [], redo: [], audio: null, localUrl: null, stopAt: null,
  poll: null, peaks: null, lines: [], activeSeg: -1, activeWord: null,
};

/* ---------- utils ---------- */
const fmt = (t) => {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
};
const clone = (o) => JSON.parse(JSON.stringify(o));
const lineText = (seg) => seg.words.map((w) => w.w).join(" ");

/* ---------- routing ---------- */
window.addEventListener("hashchange", route);
function route() {
  const m = location.hash.match(/^#\/job\/(\w+)/);
  stopPolling();
  if (S.audio) { S.audio.pause(); }
  if (m) openJob(m[1]); else showHome();
}
function showHome() {
  $("home").hidden = false; $("work").hidden = true;
  $("bottomNav").hidden = true; document.body.classList.remove("in-work");
  loadRecent();
}

/* ---------- home ---------- */
let picked = null;
function pick(f) {
  picked = f;
  $("dropTitle").textContent = f ? f.name : "Drop an audio file here";
  $("dropSub").textContent = f ? `${(f.size / 1048576).toFixed(1)} MB — ready` : "MP3 · WAV · M4A · FLAC · AAC  or  browse";
  $("start").disabled = !f;
  $("homeErr").hidden = true;
}
$("file").onchange = (e) => pick(e.target.files[0] || null);
const drop = $("drop");
["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => { if (e.dataTransfer.files[0]) pick(e.dataTransfer.files[0]); });
drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("file").click(); } });

$("start").onclick = async () => {
  const fd = new FormData();
  fd.append("file", picked);
  fd.append("language", $("lang").value);
  $("start").disabled = true; $("start").textContent = "Decoding audio…";
  try {
    let id;
    if ((await pickEngine()) === "local") {
      if (!Local.supported()) throw new Error("This browser can't run the on-device engine (needs Web Workers, IndexedDB and Web Audio).");
      id = await Local.create(picked, $("lang").value, getPref("ah-model", "base"));
    } else {
      $("start").textContent = "Uploading…";
      const r = await api("/jobs", { method: "POST", body: fd });
      if (!r.ok) throw new Error(await errMsg(r));
      id = (await r.json()).id;
    }
    pick(null);
    location.hash = `#/job/${id}`;
  } catch (e) {
    $("homeErr").textContent = "Could not start: " + (e instanceof TypeError ? "can't reach the server at " + (getBase() || "this site") + ". Check the Server address below." : e.message); $("homeErr").hidden = false; $("serverBox").open = true;
  } finally {
    $("start").textContent = "Start transcription"; $("start").disabled = !picked;
  }
};

/* Server settings */
$("serverUrl").value = getBase();
$("engineSel").value = getPref("ah-engine", "auto"); $("modelSel").value = getPref("ah-model", "base");
$("engineSel").onchange = (e) => { setPref("ah-engine", e.target.value); showEngine(); };
$("modelSel").onchange = (e) => { setPref("ah-model", e.target.value); showEngine(); };
async function showEngine() {
  const eng = await pickEngine();
  $("engineNote").textContent = eng === "local"
    ? `Engine: on this device (Whisper ${getPref("ah-model", "base")}). Audio never leaves your browser. First run downloads the model once.`
    : `Engine: server ${getBase() || "(this site)"}.`;
}
showEngine();
$("serverSave").onclick = async () => {
  const v = $("serverUrl").value.trim().replace(/\/+$/, "");
  const out = $("serverMsg"); out.className = "note"; out.textContent = "Checking…";
  try {
    const r = await fetch(v + "/api/health"); const j = await r.json();
    if (!j.ok) throw 0;
    try { localStorage.setItem("ah-server", v); } catch { /* ignore */ }
    out.textContent = `Connected. Model: ${j.model}, max upload ${j.max_upload_mb} MB.`; loadRecent(); showEngine();
  } catch { out.className = "err"; out.textContent = "Could not reach an Audio Hospital server at that address (it must be https, and allow this site via CORS)."; }
};


async function loadRecent() {
  try {
    let items = [];
    try { items = await (await api("/jobs")).json(); } catch { /* no server */ }
    try { if (window.Local) items = items.concat(await Local.list()); } catch { /* ignore */ }
    items.sort((a, b) => (b.created || 0) - (a.created || 0));
    const box = $("recent"); box.textContent = "";
    if (!items.length) { box.innerHTML = '<span class="muted">None yet.</span>'; return; }
    for (const j of items.slice(0, 10)) {
      const a = document.createElement("a"); a.href = `#/job/${j.id}`;
      const n = document.createElement("span"); n.textContent = j.filename;
      const s = document.createElement("small");
      s.textContent = `${j.status}${j.user_edited ? " · edited" : ""} · ${fmt(j.duration)}`;
      a.append(n, s); box.append(a);
    }
  } catch { /* offline */ }
}

/* ---------- workspace ---------- */
async function openJob(id) {
  $("home").hidden = true; $("work").hidden = false;
  $("bottomNav").hidden = false; document.body.classList.add("in-work");
  S.sel = null; S.undo = []; S.redo = []; S.dirty = false; S.peaks = null;
  let r;
  if (isLocalId(id)) {
    const j = await Local.get(id);
    r = j ? { ok: true, json: async () => j } : { ok: false };
  } else {
    try { r = await api(`/jobs/${id}`); } catch { r = null; }
  }
  if (!r) { $("work").hidden = true; $("home").hidden = false; $("bottomNav").hidden = true;
    $("homeErr").textContent = "You are offline — this file can't be opened until you reconnect."; $("homeErr").hidden = false; return; }
  if (!r.ok) { location.hash = "#/"; return; }
  S.job = await r.json();
  S.segs = S.job.segments;
  restoreDraft();
  await setupAudio(id);
  renderAll(); updateHeader();
  if (S.job.status === "queued" || S.job.status === "processing") startPolling();
}

async function setupAudio(id) {
  if (S.audio) { S.audio.pause(); S.audio.src = ""; }
  const a = new Audio();
  a.preload = "auto";
  a.src = isLocalId(id) ? await Local.audioUrl(id) : apiUrl(`/jobs/${id}/audio`);
  a.playbackRate = parseFloat($("speed").value);
  a.volume = parseFloat($("vol").value);
  a.onloadedmetadata = () => { $("dur").textContent = fmt(a.duration); };
  a.onplay = a.onpause = a.onended = () => { $("play").textContent = a.paused ? "▶" : "❚❚"; };
  S.audio = a; bindMediaSession();
  $("cur").textContent = "0:00.0"; $("dur").textContent = fmt(S.job.duration);
  buildWaveform(id);
}

function startPolling() {
  stopPolling();
  S.poll = setInterval(async () => {
    let j;
    try {
      if (isLocalId(S.job.id)) j = await Local.get(S.job.id);
      else { const r = await api(`/jobs/${S.job.id}`); if (!r.ok) return; j = await r.json(); }
    } catch { return; }
    if (!j) return;
        S.job = j;
    // Never replace segments the user has already changed.
    if (!S.dirty && !j.user_edited) S.segs = j.segments;
    renderAll(); updateHeader();
    if (j.status === "done" || j.status === "failed") stopPolling();
  }, 1500);
}
function stopPolling() { if (S.poll) clearInterval(S.poll); S.poll = null; }

function updateHeader() {
  const j = S.job;
  $("fname").textContent = j.filename;
  const bits = [fmt(j.duration), `${(j.size / 1048576).toFixed(1)} MB`, j.ext.slice(1).toUpperCase()];
  if (j.language) bits.push(`lang ${j.language}${j.language_probability ? ` (${Math.round(j.language_probability * 100)}%)` : ""}`);
  if (j.engine) bits.push(j.engine);
  if (j.tags && (j.tags.artist || j.tags.title)) bits.push([j.tags.artist, j.tags.title].filter(Boolean).join(" – "));
  $("meta").textContent = bits.join(" · ");
  const st = $("status"); st.className = "status"; st.textContent = "";
  if (j.status === "failed") {
    st.classList.add("fail"); st.textContent = j.error || "Transcription failed.";
  } else if (j.status !== "done") {
    const t = document.createElement("span"); t.textContent = `${j.stage || "Working"}… ${Math.round((j.progress || 0) * 100)}% — lines appear as they are recognised.`;
    const p = document.createElement("div"); p.className = "prog"; p.innerHTML = `<i style="width:${(j.progress || 0) * 100}%"></i>`;
    st.append(t, p);
  } else if (j.notice) {
    st.textContent = j.notice;
  } else if (j.local) {
    st.textContent = "Transcribed on this device. This engine gives no per-word confidence, so words are marked probable; red-dashed words have suspicious timing. Review before use.";
  }
  const editable = j.status === "done" && S.mode !== "live";
  document.body.classList.toggle("noedit", !editable);
  $("saveBtn").disabled = !(S.dirty && j.status === "done");
  $("bUndo").disabled = !S.undo.length; $("bRedo").disabled = !S.redo.length;
}

/* ---------- lyrics rendering ---------- */
function renderAll() {
  const box = $("lyrics"); box.textContent = ""; S.lines = [];
  if (!S.segs.length) {
    const e = document.createElement("div"); e.className = "empty";
    e.textContent = S.job.status === "done" ? "No lyrics were recognised." :
      S.job.status === "failed" ? "No transcription available." : "Listening… the first lines will appear shortly.";
    box.append(e); return;
  }
  S.segs.forEach((seg, si) => {
    const line = document.createElement("div"); line.className = "line";
    const ts = document.createElement("button"); ts.className = "ts"; ts.textContent = fmt(seg.start);
    ts.title = "Jump to this line"; ts.onclick = () => playRange(seg.start, null);
    const words = document.createElement("div"); words.className = "words";
    seg.words.forEach((w, wi) => {
      const sp = document.createElement("span");
      sp.className = `w ${w.status}`; sp.textContent = w.w;
      sp.title = `${fmt(w.start)} · ${w.edited ? "edited" : "confidence " + Math.round(w.p * 100) + "%"}`;
      sp.onclick = () => { select(si, wi); S.audio.currentTime = w.start; };
      words.append(sp, document.createTextNode(" "));
      w._el = sp;
    });
    if (seg.timingEstimated) {
      const t = document.createElement("span"); t.className = "warn"; t.textContent = "⚠ timing estimated";
      words.append(t);
    }
    line.append(ts, words); box.append(line);
    S.lines.push(line);
  });
  S.activeSeg = -1; S.activeWord = null;
  if (S.sel) markSel();
  tick(true);
}

/* ---------- playback sync ---------- */
function tick(force) {
  const a = S.audio;
  if (a) {
    const t = a.currentTime;
    $("cur").textContent = fmt(t);
    if (S.stopAt !== null && t >= S.stopAt) { a.pause(); S.stopAt = null; }
    let si = -1;
    for (let i = 0; i < S.segs.length; i++) {
      if (S.segs[i].start <= t + 0.05) si = i; else break;
    }
    // a line stays "active" until the next one starts, except after a long gap
    if (si >= 0 && t > S.segs[si].end + 3) si = -1;
    if (si !== S.activeSeg || force) {
      if (S.lines[S.activeSeg]) S.lines[S.activeSeg].classList.remove("active");
      S.activeSeg = si;
      if (S.lines[si]) {
        S.lines[si].classList.add("active");
        if ($("follow").checked && !a.paused) S.lines[si].scrollIntoView({ block: "center", behavior: "smooth" });
      }
      S.lines.forEach((l, i) => {
        l.classList.toggle("past", i < si);
        // Live mode: only reveal lines playback has reached (never ahead of audio)
        l.style.display = S.mode === "live" && S.segs[i].start > t + 0.05 ? "none" : "";
      });
    }
    let cw = null;
    if (si >= 0) for (const w of S.segs[si].words) if (w.start <= t && t < w.end + 0.02) cw = w;
    if (cw !== S.activeWord) {
      if (S.activeWord && S.activeWord._el) S.activeWord._el.classList.remove("now");
      S.activeWord = cw;
      if (cw && cw._el) cw._el.classList.add("now");
    }
    if (S.mode === "live" && !force) {
      S.lines.forEach((l, i) => { l.style.display = S.segs[i].start > t + 0.05 ? "none" : ""; });
    }
    drawWave();
  }
}
(function loop() { if (S.audio && S.job) tick(false); requestAnimationFrame(loop); })();

function playRange(start, end) {
  S.audio.currentTime = Math.max(0, start);
  S.stopAt = end;
  S.audio.play();
}

/* ---------- transport ---------- */
$("play").onclick = () => (S.audio.paused ? S.audio.play() : S.audio.pause());
$("restart").onclick = () => { S.audio.currentTime = 0; S.audio.play(); };
$("speed").onchange = (e) => { S.audio.playbackRate = parseFloat(e.target.value); };
$("vol").oninput = (e) => { S.audio.volume = parseFloat(e.target.value); };
document.addEventListener("keydown", (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  if (e.code === "Space" && !typing && !$("work").hidden) { e.preventDefault(); $("play").click(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !typing) {
    e.preventDefault(); e.shiftKey ? redo() : undo();
  }
});
$("modes").onclick = (e) => { if (e.target.dataset.mode) setMode(e.target.dataset.mode); };
$("bottomNav").onclick = (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.nav === "home") location.hash = "#/"; else setMode(b.dataset.nav);
};
function setMode(m) {
  S.mode = m;
  [...$("modes").children].forEach((b) => b.classList.toggle("on", b.dataset.mode === m));
  [...$("bottomNav").children].forEach((b) => b.classList.toggle("on", b.dataset.nav === m));
  if (m !== "review") $("inspector").classList.remove("open");
  if (m === "live") S.lines.forEach((l, i) => l.style.display = S.segs[i].start > S.audio.currentTime + 0.05 ? "none" : "");
  else S.lines.forEach((l) => (l.style.display = ""));
  updateHeader();
}

/* ---------- waveform ---------- */
async function buildWaveform(id) {
  $("waveNote").textContent = "";
  try {
    if (S.job.peaks) { S.peaks = Float32Array.from(S.job.peaks); return; }   // precomputed: no second decode
    if (S.job.size > 60 * 1048576) throw new Error("large");
    const buf = isLocalId(id) ? await (await Local.audioBlob(id)).arrayBuffer() : await (await fetch(apiUrl(`/jobs/${id}/audio`))).arrayBuffer();
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const dec = await ctx.decodeAudioData(buf);
    const ch = dec.getChannelData(0), N = 1400, step = Math.floor(ch.length / N) || 1;
    const peaks = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      let m = 0; const s = i * step;
      for (let j = 0; j < step; j += 8) m = Math.max(m, Math.abs(ch[s + j] || 0));
      peaks[i] = m;
    }
    S.peaks = peaks; ctx.close();
  } catch {
    S.peaks = null; $("waveNote").textContent = "waveform unavailable — showing progress only";
  }
}
function drawWave() {
  const c = $("wave"), dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  if (!w) return;
  if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
  const g = c.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const dur = S.audio.duration || S.job.duration || 1, pos = (S.audio.currentTime / dur) * w;
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue("--accent"), dim = "#3a3d44";
  if (S.peaks) {
    const n = S.peaks.length;
    for (let x = 0; x < w; x += 2) {
      const p = S.peaks[Math.floor((x / w) * n)], bh = Math.max(1, p * h * 0.95);
      g.fillStyle = x < pos ? accent : dim; g.fillRect(x, (h - bh) / 2, 1.2, bh);
    }
  } else {
    g.fillStyle = dim; g.fillRect(0, h / 2 - 1, w, 2); g.fillStyle = accent; g.fillRect(0, h / 2 - 1, pos, 2);
  }
  g.fillStyle = "#fff"; g.fillRect(pos, 0, 1, h);
}
$("wave").onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  S.audio.currentTime = ((e.clientX - r.left) / r.width) * (S.audio.duration || S.job.duration);
};

/* ---------- editing ---------- */
const canEdit = () => S.job.status === "done" && S.mode !== "live";
function commit(fn) {
  if (!canEdit()) return;
  S.undo.push(clone(S.segs)); if (S.undo.length > 100) S.undo.shift();
  S.redo = [];
  fn();
  S.dirty = true; saveDraft(); renderAll(); updateHeader(); syncInspector();
}
function undo() { if (!S.undo.length) return; S.redo.push(clone(S.segs)); S.segs = S.undo.pop(); S.dirty = true; saveDraft(); renderAll(); updateHeader(); syncInspector(); }
function redo() { if (!S.redo.length) return; S.undo.push(clone(S.segs)); S.segs = S.redo.pop(); S.dirty = true; saveDraft(); renderAll(); updateHeader(); syncInspector(); }
$("bUndo").onclick = undo; $("bRedo").onclick = redo;

function select(si, wi) {
  S.sel = { si, wi }; markSel(); syncInspector();
  if (canEdit() && matchMedia("(max-width:900px)").matches) $("inspector").classList.add("open");
}
$("sheetClose").onclick = () => $("inspector").classList.remove("open");
function markSel() {
  document.querySelectorAll(".w.sel").forEach((e) => e.classList.remove("sel"));
  const w = S.sel && S.segs[S.sel.si] && S.segs[S.sel.si].words[S.sel.wi];
  if (w && w._el) w._el.classList.add("sel");
}
function syncInspector() {
  const seg = S.sel && S.segs[S.sel.si], w = seg && seg.words[S.sel.wi];
  $("inspBody").hidden = !w; $("inspHint").hidden = !!w;
  if (!w) return;
  $("wordInput").value = w.w; $("lineInput").value = lineText(seg);
  $("bUncertain").textContent = w.status === "unclear" ? "Clear uncertainty" : "Mark uncertain";
  $("timingNote").textContent = seg.timingEstimated ? "Timing for this line was re-estimated after an edit." : "";
}
function clampSel() {
  if (!S.sel) return;
  const seg = S.segs[S.sel.si];
  if (!seg || !seg.words[S.sel.wi]) S.sel = null;
}

$("wordInput").addEventListener("keydown", (e) => { if (e.key === "Enter") applyWord(); });
$("wordInput").addEventListener("change", applyWord);
function applyWord() {
  if (!S.sel) return;
  const val = $("wordInput").value.trim();
  const { si, wi } = S.sel; const cur = S.segs[si].words[wi];
  if (val === cur.w) return;
  commit(() => {
    const seg = S.segs[si];
    if (!val) { seg.words.splice(wi, 1); }
    else {
      const parts = val.split(/\s+/), span = (cur.end - cur.start) / parts.length;
      const repl = parts.map((t, i) => ({ w: t, start: +(cur.start + i * span).toFixed(3), end: +(cur.start + (i + 1) * span).toFixed(3), p: 1, status: "edited", edited: true }));
      seg.words.splice(wi, 1, ...repl);
      if (parts.length > 1) seg.timingEstimated = true;
    }
    cleanup(si); clampSel();
  });
}
function cleanup(si) {
  if (!S.segs[si].words.length) { S.segs.splice(si, 1); S.sel = null; return; }
  const ws = S.segs[si].words; S.segs[si].start = ws[0].start; S.segs[si].end = ws[ws.length - 1].end;
}
$("bDel").onclick = () => { if (!S.sel) return; const { si, wi } = S.sel; commit(() => { S.segs[si].words.splice(wi, 1); cleanup(si); clampSel(); }); };
$("bAdd").onclick = () => {
  if (!S.sel) return; const { si, wi } = S.sel;
  commit(() => {
    const ws = S.segs[si].words, cur = ws[wi], mid = +((cur.start + cur.end) / 2).toFixed(3);
    const nw = { w: "…", start: mid, end: cur.end, p: 1, status: "edited", edited: true };
    cur.end = mid; ws.splice(wi + 1, 0, nw); S.sel = { si, wi: wi + 1 };
  });
  $("wordInput").focus(); $("wordInput").select();
};
$("bUncertain").onclick = () => {
  if (!S.sel) return; const { si, wi } = S.sel;
  commit(() => {
    const w = S.segs[si].words[wi];
    if (w.status === "unclear") { w.status = w.edited ? "edited" : (w.status0 || "probable"); }
    else { w.status0 = w.status; w.status = "unclear"; }
  });
};
$("bReplay").onclick = () => { const w = S.segs[S.sel.si].words[S.sel.wi]; playRange(w.start - 1.5, w.end + 1); };
$("bLineReplay").onclick = () => { const s = S.segs[S.sel.si]; playRange(s.start, s.end + 0.2); };
$("bLineApply").onclick = () => {
  if (!S.sel) return; const si = S.sel.si, seg = S.segs[si];
  const parts = $("lineInput").value.trim().split(/\s+/).filter(Boolean);
  if (parts.join(" ") === lineText(seg)) return;
  commit(() => {
    if (!parts.length) { S.segs.splice(si, 1); S.sel = null; return; }
    const old = seg.words;
    if (parts.length === old.length) {
      parts.forEach((t, i) => { if (t !== old[i].w) Object.assign(old[i], { w: t, status: "edited", edited: true, p: 1 }); });
    } else {
      const span = (seg.end - seg.start) / parts.length;
      seg.words = parts.map((t, i) => ({ w: t, start: +(seg.start + i * span).toFixed(3), end: +(seg.start + (i + 1) * span).toFixed(3), p: 1, status: "edited", edited: true }));
      seg.timingEstimated = true;
    }
    S.sel = { si, wi: Math.min(S.sel.wi, parts.length - 1) };
  });
};

/* ---------- save / draft / export / copy / delete ---------- */
const draftKey = () => `ah-draft-${S.job.id}`;
function saveDraft() { try { localStorage.setItem(draftKey(), JSON.stringify(S.segs)); } catch { /* ignore */ } }
function clearDraft() { try { localStorage.removeItem(draftKey()); } catch { /* ignore */ } }
function restoreDraft() {
  if (S.job.status !== "done") return;
  try {
    const d = localStorage.getItem(draftKey());
    if (d) { S.segs = JSON.parse(d); S.dirty = true; }
  } catch { /* ignore */ }
}
async function save() {
  const clean = S.segs.map((s) => ({ ...s, words: s.words.map(({ _el, ...w }) => w) }));
  if (isLocalId(S.job.id)) {
    await Local.save(S.job.id, clean); S.dirty = false; S.job.user_edited = true; clearDraft(); updateHeader(); return true;
  }
  const r = await api(`/jobs/${S.job.id}/transcript`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ segments: clean }) });
  if (!r.ok) { alert("Save failed: " + (await errMsg(r))); return false; }
  S.dirty = false; S.job.user_edited = true; clearDraft(); updateHeader(); return true;
}
$("saveBtn").onclick = save;
$("exportSel").onchange = async (e) => {
  const f = e.target.value; e.target.value = ""; if (!f) return;
  if (S.job.status !== "done") { alert("Export is available once transcription finishes."); return; }
  if (S.dirty && !(await save())) return;
  if (isLocalId(S.job.id)) Local.exportFile({ ...S.job, segments: S.segs.map((x) => ({ ...x, words: x.words.map(({ _el, ...w }) => w) })) }, f);
  else location.href = apiUrl(`/jobs/${S.job.id}/export/${f}`);
};
$("copyBtn").onclick = async () => {
  const t = S.segs.map(lineText).join("\n");
  try { await navigator.clipboard.writeText(t); $("copyBtn").textContent = "Copied"; }
  catch { $("copyBtn").textContent = "Copy failed"; }
  setTimeout(() => ($("copyBtn").textContent = "Copy"), 1400);
};
$("delJob").onclick = async () => {
  if (!confirm("Delete the audio file and transcript from the server? This cannot be undone.")) return;
  if (isLocalId(S.job.id)) await Local.del(S.job.id); else await api(`/jobs/${S.job.id}`, { method: "DELETE" });
  clearDraft(); location.hash = "#/";
};
window.addEventListener("beforeunload", (e) => { /* draft is autosaved locally; warn only if unsaved to server */
  if (S.dirty) { e.preventDefault(); e.returnValue = ""; }
});

/* ---------- PWA: service worker, install prompt, offline banner, media session ---------- */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}
let deferredInstall = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstall = e; $("installBtn").hidden = false; });
window.addEventListener("appinstalled", () => { deferredInstall = null; $("installBtn").hidden = true; });
$("installBtn").onclick = async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; $("installBtn").hidden = true;
};
const setOffline = () => { $("offline").hidden = navigator.onLine; };
window.addEventListener("online", setOffline); window.addEventListener("offline", setOffline); setOffline();

function bindMediaSession() {
  if (!("mediaSession" in navigator) || !S.audio) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: S.job.title || S.job.filename, artist: (S.job.tags && S.job.tags.artist) || "Audio Hospital",
    artwork: [{ src: "icon-512.png", sizes: "512x512", type: "image/png" }] });
  const a = S.audio;
  navigator.mediaSession.setActionHandler("play", () => a.play());
  navigator.mediaSession.setActionHandler("pause", () => a.pause());
  navigator.mediaSession.setActionHandler("seekbackward", () => { a.currentTime = Math.max(0, a.currentTime - 10); });
  navigator.mediaSession.setActionHandler("seekforward", () => { a.currentTime += 10; });
  navigator.mediaSession.setActionHandler("seekto", (d) => { a.currentTime = d.seekTime; });
}

route();
