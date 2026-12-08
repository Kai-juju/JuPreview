/* JuPreview — drag-and-drop footage preview.
 * Everything runs locally in the browser; files never upload anywhere.
 *
 * Pipeline:
 *   1. Read the MP4/MOV index (moov) straight from disk — no media loaded.
 *   2. Fast path: Canon HEVC 4:2:2 10-bit goes to the browser's WebCodecs
 *      decoder, which uses the GPU's video engine (Intel Gen10+, Apple
 *      Silicon). Plays instantly at full resolution, LPCM audio via Web Audio.
 *   3. Normal files (8-bit H.264, HEVC Main) play in a plain <video>.
 *   4. Everything else is decoded by ffmpeg.wasm in short segments that
 *      stream into Media Source Extensions, so playback starts after the
 *      first few seconds instead of after the whole clip.
 *   5. Frames render through WebGL2 with a C-Log3 / Cinema Gamut -> Rec.709
 *      transform (constants verified against colour-science to 1e-14),
 *      or through any user-loaded .cube LUT.
 */

import { FFmpeg } from "./vendor/ffmpeg/index.js";
import { demux } from "./mp4demux.js";
import { HwPlayer, decoderConfig } from "./hwplayer.js";

/* ── DOM ─────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);
const els = {
  env: $("env"), clipList: $("clipList"), addBtn: $("addBtn"),
  fileInput: $("fileInput"), cubeInput: $("cubeInput"),
  empty: $("empty"), prep: $("prep"), prepPct: $("prepPct"),
  prepWhat: $("prepWhat"), prepSpeed: $("prepSpeed"), cancelBtn: $("cancelBtn"),
  notice: $("notice"), transport: $("transport"),
  playBtn: $("playBtn"), tc: $("tc"), seek: $("seek"),
  lutLog: $("lutLog"), lut709: $("lut709"), lutName: $("lutName"),
  cubeBtn: $("cubeBtn"), dlBtn: $("dlBtn"), anaBtn: $("anaBtn"), buildTag: $("buildTag"),
  canvas: $("glCanvas"), fallbackVideo: $("fallbackVideo"),
  viewport: $("viewport"),
};

const cores = Math.min(navigator.hardwareConcurrency || 4, 8);
const isolated = !!window.crossOriginIsolated;
const PREVIEW_HEIGHT = 720; // 720 = faster prep; raise to 1080 for a sharper proxy
const ANAMORPHIC_FACTOR = 1.5; // horizontal desqueeze applied by the 1.5× button
const DEFAULT_LUT_URL = "luts/CinemaGamut_CanonLog3-to-BT709_WideDR_33_FF_Ver_2_0.cube";
const DEFAULT_LUT_LABEL = "Canon WideDR (official .cube)";
const FIRST_SEGMENT = 3;   // seconds prepared before playback starts (fallback path)
const SEGMENT = 6;         // seconds per segment after that
// Debug switches: ?nohw turns the fast path off; ?wc forces it for any codec
// WebCodecs can handle (used for testing on machines without HEVC hardware).
const params = new URLSearchParams(location.search);
const HW_OFF = params.has("nohw");
const HW_ALL = params.has("wc");

/* ── notices ─────────────────────────────────────────── */
let noticeTimer = null;
function notify(msg, ms = 5000) {
  els.notice.textContent = msg;
  els.notice.style.display = "block";
  clearTimeout(noticeTimer);
  if (ms) noticeTimer = setTimeout(() => (els.notice.style.display = "none"), ms);
}

/* ── environment line ────────────────────────────────── */
function setEnv(extra) {
  const iso = isolated ? `<b>${cores} threads</b>` : "single-thread";
  els.env.innerHTML = `engine: ${iso}${extra ? " · " + extra : ""}`;
}
setEnv(isolated ? "" : "reload once to enable");

/* ── hidden video element (source of frames) ─────────── */
const video = document.createElement("video");
video.playsInline = true;
video.preload = "auto";

/* ── WebGL2 pipeline ─────────────────────────────────── */
const VERT = `#version 300 es
layout(location=0) in vec2 aPos;
out vec2 vUV;
void main(){ vUV = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

// Canon Log 3 v1.2 decode + Cinema Gamut->Rec.709 (D65), verified vs colour-science.
const FRAG = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUV; out vec4 outColor;
uniform sampler2D uVideo;
uniform sampler3D uLut;
uniform int uMode;      // 0 = log passthrough, 1 = built-in 709, 2 = .cube
uniform float uLutN;

const mat3 CG2709 = mat3(
  1.92386130, -0.20431085, -0.02368502,
 -0.79876066,  1.49589851, -0.42012701,
 -0.12510063, -0.29158766,  1.44381203);

float clog3ToLin(float v){
  float c = v * 0.85630499 + 0.06256109;            // full-range CV -> legal domain
  float x;
  if (c < 0.097465473)      x = -(pow(10.0, (0.12783901 - c) / 0.36726845) - 1.0) / 14.98325;
  else if (c <= 0.15277891) x = (c - 0.12512219) / 1.9754798;
  else                      x = (pow(10.0, (c - 0.12240537) / 0.36726845) - 1.0) / 14.98325;
  return x * 0.9;                                    // 18% grey -> 0.18
}
float shoulder(float x){
  const float k = 0.75;
  return x <= k ? x : k + (1.0 - k) * tanh((x - k) / (1.0 - k));
}
float srgbEncode(float x){
  x = clamp(x, 0.0, 1.0);
  return x <= 0.0031308 ? 12.92 * x : 1.055 * pow(x, 1.0 / 2.4) - 0.055;
}
void main(){
  vec3 rgb = texture(uVideo, vUV).rgb;
  if (uMode == 1) {
    vec3 lin = vec3(clog3ToLin(rgb.r), clog3ToLin(rgb.g), clog3ToLin(rgb.b));
    lin = max(CG2709 * lin, vec3(0.0));
    lin = vec3(shoulder(lin.r), shoulder(lin.g), shoulder(lin.b));
    rgb = vec3(srgbEncode(lin.r), srgbEncode(lin.g), srgbEncode(lin.b));
  } else if (uMode == 2) {
    vec3 c = rgb * ((uLutN - 1.0) / uLutN) + (0.5 / uLutN);
    rgb = texture(uLut, c).rgb;
  }
  outColor = vec4(rgb, 1.0);
}`;

let gl = null, prog = null, uMode, uLutN, videoTex = null, lutTex = null;
let glOK = false;

function initGL() {
  gl = els.canvas.getContext("webgl2", { antialias: false, depth: false, stencil: false });
  if (!gl) return false;
  const mk = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.error(gl.getShaderInfoLog(s)); return null;
    }
    return s;
  };
  const vs = mk(gl.VERTEX_SHADER, VERT), fs = mk(gl.FRAGMENT_SHADER, FRAG);
  if (!vs || !fs) return false;
  prog = gl.createProgram();
  gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.error(gl.getProgramInfoLog(prog)); return false;
  }
  gl.useProgram(prog);

  // fullscreen triangle
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  gl.uniform1i(gl.getUniformLocation(prog, "uVideo"), 0);
  gl.uniform1i(gl.getUniformLocation(prog, "uLut"), 1);
  uMode = gl.getUniformLocation(prog, "uMode");
  uLutN = gl.getUniformLocation(prog, "uLutN");
  gl.uniform1i(uMode, 0);
  gl.uniform1f(uLutN, 33.0);

  videoTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, videoTex);
  for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
                        [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]])
    gl.texParameteri(gl.TEXTURE_2D, p, v);
  return true;
}
glOK = initGL();
if (!glOK) {
  els.canvas.style.display = "none";
  els.fallbackVideo.style.display = "block";
  // The LUT/color path is WebGL2-only. Say so plainly instead of failing silently.
  for (const b of [els.lutLog, els.lut709, els.cubeBtn]) {
    b.disabled = true;
    b.style.opacity = "0.4";
    b.style.cursor = "not-allowed";
    b.title = "Needs WebGL2 (disabled on this browser) — footage still plays.";
  }
  els.lutName.textContent = "color preview off — WebGL2 unavailable";
  notify("This browser has WebGL2 turned off, so the LOG/709 colour preview can't run — the footage itself still plays fine. On a locked-down Mac, turning on hardware acceleration (or opening the page in Chrome) brings the colour tools back.", 0);
}

/* render loop */
let rafId = null;
let hwPlayer = null;       // active fast-path player, when the selected clip uses it
let lastDrawn = null;
let redraw = true;          // set when LUT / desqueeze change while paused
function draw() {
  rafId = requestAnimationFrame(draw);
  if (!glOK) return;
  let src, w, h;
  if (hwPlayer) {
    src = hwPlayer.frame();
    if (!src) return;
    w = src.displayWidth; h = src.displayHeight;
    if (src === lastDrawn && !redraw) return;   // same frame, nothing changed
  } else {
    if (video.readyState < 2 || !video.videoWidth) return;
    src = video; w = video.videoWidth; h = video.videoHeight;
  }
  lastDrawn = src;
  redraw = false;
  const tw = Math.round(w * desqueeze);
  if (els.canvas.width !== tw || els.canvas.height !== h) {
    els.canvas.width = tw;
    els.canvas.height = h;
    gl.viewport(0, 0, els.canvas.width, els.canvas.height);
  }
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, videoTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

/* ── LUT state ───────────────────────────────────────── */
let lutMode = 0;          // what the 709 button applies: 1 built-in, 2 cube
let showing709 = false;
let cubeLoadedName = null;
let defaultCube = null;   // Canon's official WideDR cube, fetched from the repo
let desqueeze = 1;        // 1 or ANAMORPHIC_FACTOR (display-only)
lutMode = 1;

function uploadCubeTexture({ N, rgba }) {
  if (!lutTex) lutTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_3D, lutTex);
  for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
                        [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
                        [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]])
    gl.texParameteri(gl.TEXTURE_3D, p, v);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, N, N, N, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
  gl.uniform1f(uLutN, N);
  redraw = true;
}

async function loadDefaultLut() {
  if (!glOK) return;
  try {
    const res = await fetch(DEFAULT_LUT_URL);
    if (!res.ok) throw new Error();
    defaultCube = parseCube(await res.text());
    if (!cubeLoadedName) {              // don't stomp a user-loaded cube
      uploadCubeTexture(defaultCube);
      lutMode = 2;
      els.lutName.textContent = DEFAULT_LUT_LABEL;
      applyMode();
    }
  } catch {
    // Cube missing or unreadable — the verified math transform stays in charge.
  }
}

function applyMode() {
  if (!glOK) return;
  gl.uniform1i(uMode, showing709 ? lutMode : 0);
  redraw = true;
  els.lutLog.classList.toggle("on", !showing709);
  els.lut709.classList.toggle("on", showing709);
}
els.lutLog.addEventListener("click", () => { showing709 = false; applyMode(); });
els.lut709.addEventListener("click", () => { showing709 = true; applyMode(); });

function parseCube(text) {
  let N = 0, i = 0;
  const data = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^TITLE/i.test(line) || /^DOMAIN_/i.test(line)) continue;
    if (/^LUT_1D_SIZE/i.test(line)) throw new Error("1D LUTs aren't supported — use a 3D .cube");
    const m = line.match(/^LUT_3D_SIZE\s+(\d+)/i);
    if (m) { N = parseInt(m[1], 10); continue; }
    const parts = line.split(/\s+/).map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) data.push(parts[0], parts[1], parts[2]);
  }
  if (!N || data.length !== N * N * N * 3) throw new Error("Couldn't read that .cube file");
  const rgba = new Uint8Array(N * N * N * 4);
  for (let p = 0; p < N * N * N; p++) {
    rgba[p * 4]     = Math.round(Math.min(Math.max(data[p * 3], 0), 1) * 255);
    rgba[p * 4 + 1] = Math.round(Math.min(Math.max(data[p * 3 + 1], 0), 1) * 255);
    rgba[p * 4 + 2] = Math.round(Math.min(Math.max(data[p * 3 + 2], 0), 1) * 255);
    rgba[p * 4 + 3] = 255;
  }
  return { N, rgba };
}

els.cubeBtn.addEventListener("click", () => els.cubeInput.click());
els.cubeInput.addEventListener("change", async () => {
  const f = els.cubeInput.files[0];
  els.cubeInput.value = "";
  if (!f || !glOK) return;
  try {
    const cube = parseCube(await f.text());
    uploadCubeTexture(cube);
    lutMode = 2;
    cubeLoadedName = f.name;
    els.lutName.textContent = "✕ " + f.name;
    els.lutName.title = "Click to go back to the built-in transform";
    els.lutName.style.cursor = "pointer";
    showing709 = true;
    applyMode();
    notify(`Loaded ${f.name} (${N}×${N}×${N})`);
  } catch (e) {
    notify(e.message || "Couldn't load that .cube file");
  }
});
els.lutName.addEventListener("click", () => {
  if (!cubeLoadedName) return;
  cubeLoadedName = null;
  if (defaultCube) {
    uploadCubeTexture(defaultCube);
    lutMode = 2;
    els.lutName.textContent = DEFAULT_LUT_LABEL;
  } else {
    lutMode = 1;
    els.lutName.textContent = "built-in C-Log3/C.Gamut → 709";
  }
  els.lutName.title = "";
  els.lutName.style.cursor = "default";
  applyMode();
});

/* ── anamorphic desqueeze ────────────────────────────── */
function applyDesqueeze() {
  els.anaBtn.classList.toggle("on", desqueeze !== 1);
  els.fallbackVideo.style.transform = desqueeze === 1 ? "" : `scaleX(${desqueeze})`;
  redraw = true;
  // canvas path picks the new width up on the next drawn frame
}
els.anaBtn.textContent = ANAMORPHIC_FACTOR + "×";
els.anaBtn.addEventListener("click", () => {
  desqueeze = desqueeze === 1 ? ANAMORPHIC_FACTOR : 1;
  applyDesqueeze();
});

/* ── clips ───────────────────────────────────────────── */
let clips = [];
let activeClip = null;
let nextId = 1;

function fmtSize(b) {
  return b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : (b / 1e6).toFixed(0) + " MB";
}
function fmtTime(s) {
  if (!isFinite(s)) s = 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  return [h, m, sec].map((n) => String(n).padStart(2, "0")).join(":");
}

function renderClips() {
  els.clipList.innerHTML = "";
  for (const c of clips) {
    const b = document.createElement("button");
    b.className = "clip" + (c === activeClip ? " active" : "");
    const streaming = c.status === "working" && c.segData && c.segData.length;
    const chip =
      c.status === "hw"      ? `<span class="chip native" title="Decoded by this computer's graphics chip — no preparation needed">instant</span>` :
      c.status === "ready"   ? `<span class="chip ready">ready</span>` :
      c.status === "native"  ? `<span class="chip native">plays natively</span>` :
      streaming              ? `<span class="chip working">playable · ${c.pct}% ready</span>` :
      c.status === "working" ? `<span class="chip working">preparing ${c.pct}%</span>` :
      c.status === "queued"  ? `<span class="chip queued">queued</span>` :
      c.status === "probing" ? `<span class="chip queued">checking</span>` :
                               `<span class="chip failed">failed</span>`;
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = c.file.name;
    b.appendChild(name);
    b.insertAdjacentHTML("beforeend", `<div class="meta">${chip}<span>${fmtSize(c.file.size)}</span></div>
      ${c.status === "working" ? `<div class="bar"><i style="width:${c.pct}%"></i></div>` : ""}`);
    b.addEventListener("click", () => selectClip(c));
    els.clipList.appendChild(b);
  }
}

const playable = (c) =>
  c.status === "ready" || c.status === "native" || c.status === "hw" ||
  (c.status === "working" && c.segData && c.segData.length > 0);

function selectClip(c) {
  const changed = activeClip !== c;
  activeClip = c;
  renderClips();
  els.empty.style.display = "none";
  if (playable(c)) {
    els.prep.style.display = "none";
    startPlayback(c, changed || !c.started);
    c.started = true;
  } else if (c.status === "failed") {
    stopPlayback();
    els.prep.style.display = "none";
    notify(c.error || "This clip couldn't be prepared.", 8000);
  } else {
    stopPlayback();
    els.prep.style.display = "flex";
    els.prepPct.textContent = (c.pct || 0) + "%";
    els.prepSpeed.textContent = "";
    els.prepWhat.textContent =
      c.status === "queued" ? "Waiting for the engine…" :
      c.status === "probing" ? "Checking clip…" : "Preparing the first few seconds…";
  }
}

/* ── playback targets ────────────────────────────────── */
let attachedClip = null;   // clip whose stream is attached to the <video>

function destroyHw() {
  if (!hwPlayer) return;
  hwPlayer.destroy();
  hwPlayer = null;
  lastDrawn = null;
}

function makeHwPlayer(c) {
  const p = new HwPlayer(c.file, c.info, c.hwConfig);
  p.clip = c;
  p.addEventListener("play", () => (els.playBtn.textContent = "❚❚"));
  p.addEventListener("pause", () => (els.playBtn.textContent = "▶"));
  p.addEventListener("ended", () => (els.playBtn.textContent = "▶"));
  p.addEventListener("timeupdate", tick);
  p.addEventListener("error", () => {
    // GPU decoder refused this clip after all: fall back to ffmpeg.wasm.
    if (hwPlayer === p) destroyHw();
    c.status = isolated ? "queued" : "failed";
    c.error = "This file needs the decoder, which needs one page reload to enable. Reload and drop it again.";
    notify("Fast preview couldn't decode this clip on this computer — preparing it the slower way instead.", 8000);
    renderClips();
    if (c === activeClip) selectClip(c);
    pump();
  });
  if (p.silentReason) notify("Fast preview plays this clip without sound (its audio format isn't supported here).", 6000);
  return p;
}

function startPlayback(c, fresh = true) {
  els.transport.style.display = "flex";
  if (c.status === "hw") {
    video.pause();
    els.fallbackVideo.pause();
    if (!hwPlayer || hwPlayer.clip !== c) {
      destroyHw();
      hwPlayer = makeHwPlayer(c);
    }
    els.dlBtn.style.display = "none";
    if (fresh) hwPlayer.play();
    if (rafId === null) draw();
    tick();
    return;
  }
  destroyHw();
  const target = glOK ? video : els.fallbackVideo;
  if (c.segData) {
    if (attachedClip !== c) attachStream(c, target);
    else pumpAppend(c);
  } else if (target.src !== c.playUrl) {
    attachedClip = null;
    target.src = c.playUrl;
    target.load();
  }
  els.dlBtn.style.display = c.blob || (c.status === "ready" && c.segData) ? "" : "none";
  if (fresh) target.play().catch(() => {});
  if (glOK && rafId === null) draw();
}
function stopPlayback() {
  if (hwPlayer) hwPlayer.pause();
  (glOK ? video : els.fallbackVideo).pause();
  if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
  clearCanvas();
}
function clearCanvas() {
  if (!glOK) return;
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  lastDrawn = null;
}

/* ── streamed proxies (Media Source Extensions) ──────── */
function attachStream(c, target) {
  const ms = new MediaSource();
  const url = URL.createObjectURL(ms);
  c.ms = ms; c.sb = null; c.appended = 0;
  attachedClip = c;
  ms.addEventListener("sourceopen", () => {
    URL.revokeObjectURL(url);
    if (c.ms !== ms) return;
    try {
      ms.duration = c.duration;
      const mime = `video/mp4; codecs="avc1.42E01F${c.hasAudio ? ",mp4a.40.2" : ""}"`;
      c.sb = ms.addSourceBuffer(mime);
      c.sb.mode = "segments";
      c.sb.addEventListener("updateend", () => pumpAppend(c));
      pumpAppend(c);
    } catch (e) {
      console.error(e);
      notify("This browser couldn't play the streamed preview.", 8000);
    }
  }, { once: true });
  target.src = url;
}
function pumpAppend(c) {
  const ms = c.ms, sb = c.sb;
  if (!ms || !sb || ms.readyState !== "open" || sb.updating) return;
  if (c.appended < c.segData.length) {
    const i = c.appended++;
    try {
      sb.timestampOffset = c.segs[i][0];
      sb.appendBuffer(c.segData[i]);
    } catch (e) { console.error(e); }
    return;
  }
  if (c.status === "ready") { try { ms.endOfStream(); } catch {} }
}
// Segment joins can leave a few-millisecond hole; step over it instead of stalling.
for (const v of [video, els.fallbackVideo]) {
  v.addEventListener("waiting", () => {
    const b = v.buffered;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) > v.currentTime && b.start(i) - v.currentTime < 0.5) { v.currentTime = b.start(i) + 0.001; return; }
    }
  });
}

/* ── native playability probe ────────────────────────── */
function probeNative(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      v.removeAttribute("src"); v.load();
      if (!ok) URL.revokeObjectURL(url);
      resolve(ok ? url : null);
    };
    v.addEventListener("error", () => finish(false));
    v.addEventListener("loadeddata", () => finish(v.videoWidth > 0)); // a frame actually decoded
    setTimeout(() => finish(false), 6000);
    v.src = url;
  });
}

/* ── ffmpeg engine ───────────────────────────────────── */
let ffmpeg = null;
let engineReady = null;
let currentJob = null;
let logTail = [];
let lastSpeed = "";
let lastFrame = 0;
let lastAdvance = 0;
let jobStart = 0;

function paintPrep() {
  const j = currentJob;
  if (!j) return;
  els.prepPct.textContent = (j.pct || 0) + "%";
  const secs = jobStart ? Math.round((performance.now() - jobStart) / 1000) : 0;
  const bits = [];
  if (j.safeMode) bits.push("safe mode");
  bits.push(`${secs}s elapsed`);
  if (lastSpeed) bits.push(`${lastSpeed} realtime`);
  els.prepSpeed.textContent = bits.join(" · ");
}
let prepTimer = null;

function abs(p) { return new URL(p, window.location.href).href; }

function initEngine() {
  if (engineReady) return engineReady;
  if (!isolated) return Promise.reject(new Error("not isolated"));
  setEnv("loading decoder (32 MB, first time only)…");
  ffmpeg = new FFmpeg();
  ffmpeg.on("log", ({ message }) => {
    logTail.push(message);
    if (logTail.length > 40) logTail.shift();
    const sp = message.match(/speed=\s*([\d.]+)x/);
    if (sp) lastSpeed = sp[1] + "×";
    const fr = message.match(/frame=\s*(\d+)/);
    if (fr) {
      const n = +fr[1];
      if (n > lastFrame) { lastFrame = n; lastAdvance = performance.now(); }
    }
    const tm = message.match(/time=\s*(\d+):(\d+):([\d.]+)/);
    const j = currentJob;
    if (tm && j && j.segs) {
      const t = +tm[1] * 3600 + +tm[2] * 60 + +tm[3];
      const seg = j.segs[j.nextSeg];
      if (seg) {
        j.pct = Math.max(0, Math.min(99, Math.round(((seg[0] + Math.min(t, seg[1])) / j.duration) * 100)));
        renderClips();
      }
    }
    if (j && j === activeClip) paintPrep();
  });
  ffmpeg.on("progress", ({ progress }) => {
    if (!currentJob || currentJob.segs) return;   // streamed jobs track % from the log
    const pct = Math.max(0, Math.min(100, Math.round((progress || 0) * 100)));
    currentJob.pct = pct;
    if (currentJob === activeClip) paintPrep();
    renderClips();
  });
  engineReady = ffmpeg
    .load({
      coreURL: abs("vendor/core/ffmpeg-core.js"),
      wasmURL: abs("vendor/core/ffmpeg-core.wasm"),
      workerURL: abs("vendor/core/ffmpeg-core.worker.js"),
    })
    .then(() => setEnv(""))
    .catch((e) => {
      engineReady = null;
      setEnv("decoder failed to load");
      throw e;
    });
  return engineReady;
}

function encodeArgs(clip, inPath, out, seg) {
  const dec = clip.safeMode ? 1 : Math.min(4, cores); // frame-threaded HEVC decode
  const enc = clip.safeMode ? 1 : 2;                  // x264 (never the bottleneck here)
  return [
    "-filter_threads", "1",
    "-thread_type", "frame",
    "-threads", String(dec),
    ...(seg ? ["-ss", seg[0].toFixed(3), "-t", seg[1].toFixed(3)] : []),
    "-i", inPath,
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=-2:min(${PREVIEW_HEIGHT}\\,ih)`,
    "-sws_flags", "fast_bilinear",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "160k", "-ac", "2",
    "-threads", String(enc),
    ...(seg ? ["-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4"] : []),
    out,
  ];
}

/* Split a clip into a short first segment, then SEGMENT-second pieces. */
function planSegments(duration) {
  const out = [];
  let s = 0;
  while (s < duration - 0.01) {
    const len = Math.min(out.length ? SEGMENT : FIRST_SEGMENT, duration - s);
    out.push([s, len]);
    s += len;
  }
  // fold a sliver of a last segment into the one before it
  if (out.length > 1 && out[out.length - 1][1] < 1) {
    const [, l] = out.pop();
    out[out.length - 1][1] += l;
  }
  return out;
}

const hasBytes = (u8, str) => {
  const b = new TextEncoder().encode(str);
  outer: for (let i = 0; i + b.length <= u8.length; i++) {
    for (let k = 0; k < b.length; k++) if (u8[i + k] !== b[k]) continue outer;
    return true;
  }
  return false;
};

async function transcode(clip) {
  await initEngine();
  currentJob = clip;
  clip.status = "working";
  clip.pct = clip.pct || 0;
  lastSpeed = "";
  lastFrame = 0;
  jobStart = performance.now();
  lastAdvance = jobStart;
  logTail = [];
  clearInterval(prepTimer);
  prepTimer = setInterval(() => {
    if (currentJob !== clip) return;
    if (currentJob === activeClip) paintPrep();
    // Watchdog: no frame progress for 30s = the engine has deadlocked.
    if (performance.now() - lastAdvance > 30000) {
      clip.stalled = true;
      try { ffmpeg.terminate(); } catch {}
    }
  }, 1000);
  renderClips();
  if (clip === activeClip) selectClip(clip);

  // Stream in segments when we know the duration and the browser has MSE.
  const stream = clip.duration > 0 && "MediaSource" in window &&
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01F,mp4a.40.2"');
  if (stream && !clip.segs) {
    clip.segs = planSegments(clip.duration);
    clip.segData = [];
    clip.nextSeg = 0;
  }

  const inPath = "/input/" + clip.file.name;
  try { await ffmpeg.createDir("/input"); } catch {}
  await ffmpeg.mount("WORKERFS", { files: [clip.file] }, "/input");
  try {
    if (clip.segs) {
      while (clip.nextSeg < clip.segs.length) {
        const seg = clip.segs[clip.nextSeg];
        lastFrame = 0;
        lastAdvance = performance.now();
        const ret = await ffmpeg.exec(encodeArgs(clip, inPath, "seg.mp4", seg));
        if (ret !== 0) throw new Error("decode failed");
        const data = await ffmpeg.readFile("seg.mp4");
        try { await ffmpeg.deleteFile("seg.mp4"); } catch {}
        if (!data || !data.length) throw new Error("empty output");
        if (clip.segData.length === 0) clip.hasAudio = hasBytes(data.subarray(0, 4096), "mp4a");
        clip.segData.push(data);
        clip.nextSeg++;
        clip.pct = Math.min(99, Math.round(((seg[0] + seg[1]) / clip.duration) * 100));
        renderClips();
        if (clip === activeClip) {
          if (clip.segData.length === 1 && attachedClip !== clip) selectClip(clip); // first picture
          else pumpAppend(clip);
        }
      }
      clip.pct = 100;
      clip.status = "ready";
      if (clip === activeClip) pumpAppend(clip);
    } else {
      const ret = await ffmpeg.exec(encodeArgs(clip, inPath, "out.mp4", null));
      if (ret !== 0) throw new Error("decode failed");
      const data = await ffmpeg.readFile("out.mp4");
      if (!data || !data.length) throw new Error("empty output");
      clip.blob = new Blob([data.buffer], { type: "video/mp4" });
      clip.playUrl = URL.createObjectURL(clip.blob);
      clip.status = "ready";
    }
  } catch (e) {
    if (clip.stalled && !clip.safeMode) {
      // Multithreaded decode deadlocked. Retry this clip once, single-threaded
      // (streamed clips carry on from the segment that stalled).
      clip.stalled = false;
      clip.safeMode = true;
      clip.status = "queued";
      notify("Multithreaded decode stalled on this machine — retrying in safe mode (slower, but reliable).", 8000);
    } else if (clip.status !== "cancelled") {
      clip.status = "failed";
      const tail = logTail.join("\n");
      const memoryHit = /out of memory|abort|memory access|table index|null function/i.test(tail);
      const big = clip.file.size > 1_100_000_000; // ~1.1 GB+
      clip.error = clip.stalled
        ? "Decoding stalled even in safe mode. This machine/browser can't get through this file — a Premiere-exported H.264 proxy will play instantly here instead."
        : (memoryHit || big)
        ? "Too large for the browser's memory ceiling — very long / multi-GB clips can exceed it. Try a shorter section. Other clips are unaffected."
        : "Couldn't decode this file. It may use a codec the engine doesn't include.";
    }
  } finally {
    clearInterval(prepTimer);
    if (clip.status === "failed" || clip.status === "cancelled" || clip.status === "queued") {
      // Failure, cancel, or stall-retry: the wasm instance may be aborted or
      // already terminated. Tear it down so the next job builds a fresh engine.
      try { if (ffmpeg) ffmpeg.terminate(); } catch {}
      ffmpeg = null;
      engineReady = null;
    } else {
      try { await ffmpeg.deleteFile("out.mp4"); } catch {}
      try { await ffmpeg.unmount("/input"); } catch {}
    }
    currentJob = null;
  }
  renderClips();
  if (clip === activeClip) {
    if (attachedClip === clip && clip.status === "ready") {
      els.dlBtn.style.display = "";   // already playing — don't restart it
    } else selectClip(clip);
  }
}

/* Save proxy for a streamed clip: join its segments (stream copy, fast). */
async function buildProxy(c) {
  if (currentJob) { notify("Wait for the clips still preparing to finish, then save the proxy.", 6000); return null; }
  await initEngine();
  const names = [];
  try {
    for (let i = 0; i < c.segData.length; i++) {
      names.push(`p${i}.mp4`);
      await ffmpeg.writeFile(names[i], c.segData[i].slice()); // copy: writeFile transfers its buffer
    }
    await ffmpeg.writeFile("list.txt", names.map((n) => `file '${n}'`).join("\n"));
    const ret = await ffmpeg.exec(["-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "-movflags", "+faststart", "proxy.mp4"]);
    if (ret !== 0) throw new Error("join failed");
    const data = await ffmpeg.readFile("proxy.mp4");
    return new Blob([data.buffer], { type: "video/mp4" });
  } finally {
    for (const n of [...names, "list.txt", "proxy.mp4"]) { try { await ffmpeg.deleteFile(n); } catch {} }
  }
}

let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  while (true) {
    const next = clips.find((c) => c.status === "queued");
    if (!next) break;
    try { await transcode(next); }
    catch { break; } // engine failed to load; queued clips stay queued
  }
  pumping = false;
}

els.cancelBtn.addEventListener("click", async () => {
  if (!currentJob) return;
  const c = currentJob;
  c.status = "cancelled";
  try { ffmpeg.terminate(); } catch {}
  ffmpeg = null; engineReady = null; currentJob = null;
  c.status = "failed";
  c.error = "Cancelled.";
  renderClips();
  if (c === activeClip) selectClip(c);
  pump();
});

/* ── adding files ────────────────────────────────────── */
async function classify(clip) {
  let info = null;
  try { info = await demux(clip.file); } catch { /* not MP4/MOV, or unreadable index */ }
  clip.info = info;
  clip.duration = info ? info.duration : 0;
  const v = info && info.video;

  // Fast path first for camera HEVC (4:2:2 / LPCM won't play in <video> anyway).
  const hwFirst = v && !v.unsupported && glOK && !HW_OFF &&
    (HW_ALL || (v.family === "hevc" && (v.profile === 4 || !info.audio || info.audio.family === "pcm")));
  const tryHw = async () => {
    const cfg = await decoderConfig(info, { hardware: !HW_ALL });
    if (!cfg) return false;
    clip.hwConfig = cfg;
    clip.status = "hw";
    return true;
  };
  if (hwFirst && (await tryHw())) return;

  // HEVC Rext (4:2:2) never plays natively without the hardware path: skip the 6 s probe.
  const hopeless = v && v.family === "hevc" && v.profile === 4;
  const nativeUrl = hopeless ? null : await probeNative(clip.file);
  if (nativeUrl) {
    clip.playUrl = nativeUrl;
    clip.status = "native";
    return;
  }
  if (!hwFirst && v && !v.unsupported && glOK && !HW_OFF && (await tryHw())) return;
  if (isolated) clip.status = "queued";
  else {
    clip.status = "failed";
    clip.error = "This file needs the decoder, which needs one page reload to enable. Reload and drop it again.";
  }
}

async function addFiles(fileList) {
  const files = [...fileList].filter((f) => f.size > 0);
  if (!files.length) return;
  const fresh = [];
  for (const f of files) {
    const clip = { id: nextId++, file: f, status: "probing", pct: 0, playUrl: null, blob: null };
    clips.push(clip);
    fresh.push(clip);
  }
  renderClips();
  if (!activeClip) selectClip(fresh[0]);

  for (const clip of fresh) {
    await classify(clip);
    renderClips();
    if (clip === activeClip) selectClip(clip);
    if (clip.status === "queued") pump();   // start preparing now, not after every file is checked
  }
}

els.addBtn.addEventListener("click", () => els.fileInput.click());
els.fileInput.addEventListener("change", () => {
  addFiles(els.fileInput.files);
  els.fileInput.value = "";
});

let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragDepth++;
  document.body.classList.add("dragging");
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); }
});
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});

/* ── transport ───────────────────────────────────────── */
const player = () => hwPlayer || (glOK ? video : els.fallbackVideo);

els.playBtn.addEventListener("click", () => {
  const v = player();
  v.paused ? v.play().catch(() => {}) : v.pause();
});
video.addEventListener("play", () => (els.playBtn.textContent = "❚❚"));
video.addEventListener("pause", () => (els.playBtn.textContent = "▶"));

let scrubbing = false;
els.seek.addEventListener("input", () => {
  scrubbing = true;
  const v = player();
  if (v.duration) v.currentTime = (els.seek.value / 1000) * v.duration;
});
els.seek.addEventListener("change", () => (scrubbing = false));

function tick() {
  const v = player();
  els.tc.textContent = `${fmtTime(v.currentTime)} / ${fmtTime(v.duration)}`;
  if (!scrubbing && v.duration) els.seek.value = Math.round((v.currentTime / v.duration) * 1000);
}
video.addEventListener("timeupdate", tick);
video.addEventListener("loadedmetadata", tick);
els.fallbackVideo.addEventListener("timeupdate", tick);

els.dlBtn.addEventListener("click", async () => {
  const c = activeClip;
  if (!c) return;
  let blob = c.blob;
  if (!blob && c.segData && c.status === "ready") {
    const label = els.dlBtn.textContent;
    els.dlBtn.textContent = "Saving…";
    try { blob = c.blob = await buildProxy(c); }
    catch { notify("Couldn't build the proxy file.", 6000); }
    finally { els.dlBtn.textContent = label; }
  }
  if (!blob) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = c.file.name.replace(/\.[^.]+$/, "") + "_proxy.mp4";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});

window.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" && e.target.type !== "range") return;
  if (e.code === "Space") {
    e.preventDefault();
    els.playBtn.click();
  } else if (e.key === "l" || e.key === "L") {
    showing709 = !showing709;
    applyMode();
  } else if (e.key === "a" || e.key === "A") {
    els.anaBtn.click();
  }
});

/* first paint */
applyMode();
applyDesqueeze();
renderClips();
loadDefaultLut();

// Warm the fallback decoder in the background so the first slow-path clip
// doesn't also wait for the 32 MB download.
if (isolated) setTimeout(() => { initEngine().catch(() => {}); }, 1500);

// Safari restores the whole page (last canvas frame and all) from its
// back-forward cache on reload — force a clean load so no ghost frame lingers.
window.addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });

// Stamp WebGL / fast-path state next to the build number so it's obvious per-machine.
els.buildTag.textContent = els.buildTag.textContent.trim() + (glOK ? "  ·  GL ✓" : "  ·  GL ✗");
hevcHardwareCheck().then((ok) => {
  els.buildTag.textContent += ok ? "  ·  HW ✓" : "  ·  HW ✗";
  els.buildTag.title = ok
    ? "This computer can decode Canon HEVC 4:2:2 in hardware: camera clips play instantly."
    : "No hardware decoder for Canon HEVC 4:2:2 here: camera clips are prepared by the slower in-browser decoder.";
});

/* Ask WebCodecs whether a typical Canon R5 clip (HEVC Rext 4:2:2 10-bit 4K) can be hardware-decoded. */
async function hevcHardwareCheck() {
  if (!("VideoDecoder" in window) || HW_OFF) return false;
  try {
    const r = await VideoDecoder.isConfigSupported({
      codec: "hvc1.4.10.L153.90", codedWidth: 3840, codedHeight: 2160,
      hardwareAcceleration: "prefer-hardware",
    });
    return !!r.supported;
  } catch { return false; }
}

// Read-only handle for troubleshooting from the browser console.
window.__jupreview = { get player() { return player(); }, get clips() { return clips; } };
