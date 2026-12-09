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
import { demux, demuxReads, takeHead, forgetFile, setReadSim } from "./mp4demux.js";
import { HwPlayer, decoderConfig } from "./hwplayer.js";

/* ── DOM ─────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);
const els = {
  env: $("env"), clipList: $("clipList"), addBtn: $("addBtn"), clearBtn: $("clearBtn"),
  fileInput: $("fileInput"), cubeInput: $("cubeInput"),
  empty: $("empty"), prep: $("prep"), prepPct: $("prepPct"),
  prepWhat: $("prepWhat"), prepSpeed: $("prepSpeed"), cancelBtn: $("cancelBtn"),
  notice: $("notice"), transport: $("transport"),
  playBtn: $("playBtn"), tc: $("tc"), seek: $("seek"),
  lutLog: $("lutLog"), lut709: $("lut709"), lutName: $("lutName"),
  cubeBtn: $("cubeBtn"), anaBtn: $("anaBtn"), buildTag: $("buildTag"),
  canvas: $("glCanvas"), fallbackVideo: $("fallbackVideo"),
  viewport: $("viewport"),
  chipGL: $("chipGL"), chipHW: $("chipHW"), clipCount: $("clipCount"),
  prepFill: $("prepFill"), bandFill: $("bandFill"), infoList: $("infoList"),
  tagMode: $("tagMode"), tagFmt: $("tagFmt"), tagName: $("tagName"), tagPath: $("tagPath"),
};

const cores = Math.min(navigator.hardwareConcurrency || 4, 16);
const isolated = !!window.crossOriginIsolated;
const PREVIEW_HEIGHT = 540; // fallback preview height; 540 keeps scaling + encoding cheap
const ANAMORPHIC_FACTOR = 1.5; // horizontal desqueeze applied by the 1.5× button
const DEFAULT_LUT_URL = "luts/CinemaGamut_CanonLog3-to-BT709_WideDR_33_FF_Ver_2_0.cube";
const DEFAULT_LUT_LABEL = "Canon WideDR (official .cube)";
const FIRST_SEGMENT = +new URLSearchParams(location.search).get("first") || 1;   // seconds in the first segment: the first picture appears when it is done
const SEGMENT = 6;
const RAMP_SEGMENT = +new URLSearchParams(location.search).get("ramp") || 3;   // second segment
// ?full keeps every frame on the CPU path (no lite mode).
const FULL_RATE = new URLSearchParams(location.search).has("full");
// ?newcore tries the slim custom decoder build (FFmpeg 8 with browser SIMD,
// R5 / FX formats only) before it becomes the default.
const NEW_CORE = new URLSearchParams(location.search).has("newcore");   // force the custom build
const OLD_CORE = new URLSearchParams(location.search).has("oldcore");   // force the stock build
const NO_SLICE = new URLSearchParams(location.search).has("noslice");   // lite mode without slice threads
const NO_SKIPLF = new URLSearchParams(location.search).has("deblock");   // keep the deblocking filter
const NO_CACHE = new URLSearchParams(location.search).has("nocache");    // don't reuse or save prepared clips

/* ── prepared-clip cache ─────────────────────────────
 * Finished CPU previews are kept in the browser's private storage (OPFS),
 * keyed by file name, size and modified time, so opening the same clip again
 * (after a reload, or another day) is instant. Capped at CACHE_MAX bytes;
 * least recently used previews are dropped first. */
const CACHE_MAX = 1024 * 1024 * 1024;
const cacheDir = (async () => {
  if (NO_CACHE || !navigator.storage || !navigator.storage.getDirectory) return null;
  try { return await (await navigator.storage.getDirectory()).getDirectoryHandle("jp-cache", { create: true }); }
  catch { return null; }
})();
function cacheKey(f) {
  let h = 0;
  for (let i = 0; i < f.name.length; i++) h = (Math.imul(h, 31) + f.name.charCodeAt(i)) | 0;
  return `${f.size}-${f.lastModified}-${(h >>> 0).toString(36)}`;
}
async function cacheIndex(dir) {
  try { return JSON.parse(await (await (await dir.getFileHandle("index.json")).getFile()).text()); }
  catch { return {}; }
}
async function cacheWriteFile(dir, name, data) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await w.write(data);
  await w.close();
}
async function cacheLoad(clip) {
  const dir = await cacheDir;
  if (!dir) return false;
  const key = cacheKey(clip.file);
  try {
    const index = await cacheIndex(dir);
    const e = index[key];
    if (!e) return false;
    const buf = new Uint8Array(await (await (await dir.getFileHandle(key + ".bin")).getFile()).arrayBuffer());
    let o = 0;
    const segData = e.sizes.map((n) => { const d = buf.subarray(o, o + n); o += n; return d; });
    if (o !== buf.length) return false;
    Object.assign(clip, { segs: e.segs, segData, segDone: {}, segSpeed: {}, hasAudio: e.hasAudio,
      duration: e.duration || clip.duration, status: "ready", pct: 100, cached: "loaded", cacheBytes: buf.length });
    e.usedAt = Date.now();
    await cacheWriteFile(dir, "index.json", JSON.stringify(index));
    forgetFile(clip.file);   // the file itself isn't needed: stop reading its start
    return true;
  } catch { return false; }
}
async function cacheSave(clip) {
  const dir = await cacheDir;
  if (!dir || !clips.includes(clip) || !clip.segs || !clip.segData || clip.segData.length !== clip.segs.length) return;
  const key = cacheKey(clip.file);
  try {
    const sizes = clip.segData.map((d) => d.length);
    const bytes = sizes.reduce((a, b) => a + b, 0);
    const index = await cacheIndex(dir);
    // Make room: drop least recently used previews past the cap.
    let total = Object.values(index).reduce((a, e) => a + e.bytes, 0) + bytes;
    for (const [k, e] of Object.entries(index).sort((a, b) => a[1].usedAt - b[1].usedAt)) {
      if (total <= CACHE_MAX) break;
      try { await dir.removeEntry(k + ".bin"); } catch {}
      delete index[k];
      total -= e.bytes;
    }
    if (bytes > CACHE_MAX) return;
    await cacheWriteFile(dir, key + ".bin", new Blob(clip.segData));
    index[key] = { name: clip.file.name, segs: clip.segs, sizes, bytes, hasAudio: clip.hasAudio,
      duration: clip.duration, usedAt: Date.now() };
    await cacheWriteFile(dir, "index.json", JSON.stringify(index));
    clip.cached = "saved";
    clip.cacheBytes = bytes;
  } catch { /* storage full or blocked: just don't cache */ }
}
/* Delete every saved preview (also under ?nocache). Returns the bytes freed. */
async function cacheClear() {
  let bytes = 0;
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("jp-cache", { create: true });
    bytes = Object.values(await cacheIndex(dir)).reduce((a, e) => a + (e.bytes || 0), 0);
    const names = [];
    for await (const name of dir.keys()) names.push(name);
    for (const name of names) { try { await dir.removeEntry(name); } catch {} }
  } catch { /* no private storage in this browser */ }
  return bytes;
}
// ?cpu skips the browser's own player and the GPU path, so a laptop that can
// decode the footage itself behaves like one that can't (for testing).
const CPU_ONLY = new URLSearchParams(location.search).has("cpu");
const READ_TEST = new URLSearchParams(location.search).has("readtest");
/* Reading the file on the CPU path: whole 32 MB blocks one at a time on a fast
 * disk; on a slow source (a network share reads ~3 MB/s per stream even when
 * the network itself does 20 MB/s) 8 MB pieces, several read at once.
 * ?readers=1 keeps one read at a time, ?readers=N (2-16) always reads N
 * pieces at once, ?part=MB sets the piece size, ?slowread=ms,MBps makes every
 * read behave like a slow source (for testing). */
const READERS = Math.max(0, Math.min(16, Math.floor(+new URLSearchParams(location.search).get("readers") || 0)));
const PART_MB = Math.max(1, Math.min(32, +new URLSearchParams(location.search).get("part") || 8));
const READ_SIM = (() => {
  const v = new URLSearchParams(location.search).get("slowread");
  if (v === null) return null;
  const [ms, rate, cap, waits] = v.split(",").map(Number);
  return [ms >= 0 ? ms : 0, rate > 0 ? rate : 3, cap > 0 ? cap : 0, waits > 0 ? waits : 0];
})();
setReadSim(READ_SIM);
// ?plainread: helpers read pieces in one go (FileReaderSync, as up to 1.6.3)
// instead of as a stream. For diagnosis only.
const PLAIN_READ = new URLSearchParams(location.search).has("plainread");
/* ?skip (off by default since 1.6.6): on a slow source in lite mode, don't
 * read the frames lite mode never decodes. It halves the bytes, but each gap
 * costs one more read, and on the school share every read waits ~2 s for its
 * first byte with only ~8 waiting at once: 1.6.5 did this by default and made
 * 420 reads instead of 49, so a 22 s clip took 93 s instead of 59 s. */
const SKIP = new URLSearchParams(location.search).has("skip");
/* Frames lite mode never decodes: ones the file marks as not depended on
 * ('sdtp') that are also shown before a frame decoded earlier (B frames).
 * Returns sorted [offset, size, ...], or null. */
function skipList(clip) {
  const v = clip.info && clip.info.video;
  if (!SKIP || !v || !v.disposable || !v.offset) return null;
  const out = [];
  let shown = -Infinity;
  for (let i = 0; i < v.count; i++) {
    if (v.disposable[i] && v.time[i] < shown && v.size[i] >= 16) out.push([v.offset[i], v.size[i]]);
    shown = Math.max(shown, v.time[i]);
  }
  if (!out.length) return null;
  out.sort((a, b) => a[0] - b[0]);
  return Float64Array.from(out.flat());
}
/* ?readtest: time reads of a dropped file at several sizes, to tell a fixed
 * per-read cost (antivirus/DLP hooks) from plain disk throughput, and one
 * read stream from several at once. Runs as soon as a clip is dropped,
 * before anything else reads it. */
async function readTest(file, out = []) {
  // Read the whole slice as a stream rather than in one go.
  const streamed = async (blob) => {
    const rd = blob.stream().getReader();
    for (;;) if ((await rd.read()).done) return;
  };
  const time = async (label, start, len, parts = 1, stream = false) => {
    const t0 = performance.now();
    const step = Math.floor(len / parts);
    await Promise.all(Array.from({ length: parts }, (_, i) => { const b = file.slice(start + i * step, start + (i + 1) * step); return stream ? streamed(b) : b.arrayBuffer(); }));
    const ms = performance.now() - t0;
    out.push(label.padEnd(19) + (ms / 1000).toFixed(2) + "s · " + (len / 1e6 / (ms / 1000)).toFixed(0) + " MB/s");
  };
  const MB = 1024 * 1024, size = file.size;
  let p = Math.min(size / 4, 64 * MB);   // past what the decoder has touched yet
  // One read at a time vs several pieces at once (what a slow source needs).
  // Each test reads a fresh part of the file, so nothing comes from a cache.
  // Streamed reads (what the decoder uses since 1.6.4) and plain ones.
  // Lite reads on a slow source are many small pieces at once: 32 × 0.5 MB.
  const tests = [["64 KB", 64 * 1024, 1], ["32 MB", 32 * MB, 1], ["32 MB stream", 32 * MB, 1, true],
    ["4 × 8 MB stream", 32 * MB, 4, true], ["8 × 4 MB stream", 32 * MB, 8, true], ["32 × 0.5 MB stream", 16 * MB, 32, true],
    ["4 × 8 MB", 32 * MB, 4]];
  for (const [label, len, parts, stream] of tests) {
    if (p + len > size) p = 0;
    await time(label, p, len, parts, stream);
    p += len;
  }
  return out;
}
const CORE_NEXT = "vendor/core-next/", CORE_STOCK = "vendor/core/";
/* The custom build (7 MB, faster HEVC) handles what Canon R5 / Sony FX5
 * cameras record: HEVC or H.264 with AAC or PCM audio. Anything else, and any
 * clip the custom build fails on, uses the stock build. */
function coreFor(clip) {
  if (NEW_CORE) return CORE_NEXT;
  if (OLD_CORE || clip.coreFailed) return CORE_STOCK;
  const info = clip.info, v = info && info.video, a = info && info.audio;
  const videoOK = v && (v.family === "hevc" || v.family === "avc");
  const audioOK = !a || a.family === "mp4a" || a.family === "pcm";
  return videoOK && audioOK ? CORE_NEXT : CORE_STOCK;
}         // seconds per segment after that
// Debug switches: ?nohw turns the fast path off; ?wc forces it for any codec
// WebCodecs can handle (used for testing on machines without HEVC hardware).
const params = new URLSearchParams(location.search);
const HW_OFF = params.has("nohw");
const HW_ALL = params.has("wc");
// ?fast tries the WebCodecs fast path before the browser's own player.
const FAST_FIRST = params.has("fast") || HW_ALL;

/* ── notices ─────────────────────────────────────────── */
let noticeTimer = null;
els.notice.addEventListener("click", () => (els.notice.style.display = "none"));
function notify(msg, ms = 5000) {
  els.notice.textContent = msg;
  els.notice.style.display = "block";
  clearTimeout(noticeTimer);
  if (ms) noticeTimer = setTimeout(() => (els.notice.style.display = "none"), ms);
}

/* ── environment line ────────────────────────────────── */
function setChip(el, value, off, title) {
  el.querySelector("b").textContent = value;
  el.classList.toggle("off", !!off);
  if (title !== undefined) el.title = title;
}
function setEnv(extra) {
  setChip(els.env, isolated ? `${cores} thr` : "1 thr", !isolated,
    (isolated ? `Fallback decoder runs on ${cores} threads.` : "Single-threaded: reload the page once to enable threads.") +
    (extra ? " " + extra : ""));
  if (extra && /loading/.test(extra)) els.env.querySelector("b").textContent = "loading";
  if (extra && /failed/.test(extra)) setChip(els.env, "failed", true);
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
  const t0 = performance.now();
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const ms = performance.now() - t0;
  drawStats.n++;
  drawStats.ms = drawStats.ms * 0.9 + ms * 0.1;
  drawStats.max = Math.max(drawStats.max, ms);
  drawStats.times.push(t0);
  if (drawStats.times.length > 60) drawStats.times.shift();
}
const drawStats = { n: 0, ms: 0, max: 0, times: [] };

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
  paintTags();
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
    notify(`Loaded ${f.name} (${cube.N}×${cube.N}×${cube.N})`);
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
  paintTags();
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

function clipState(c) {
  const streaming = c.status === "working" && c.segData && c.segData.length;
  return c.status === "hw"      ? ["ok", "Instant", 100, "Decoded by this computer's graphics chip: no preparation needed"] :
         c.status === "ready"   ? ["ok", "Ready", 100] :
         c.status === "native"  ? ["ok", "Native", 100, "Plays natively in this browser"] :
         streaming              ? ["run", "Playable", c.pct] :
         c.status === "working" ? ["run", `Prep ${c.pct}%`, c.pct] :
         c.status === "queued"  ? ["wait", "Queued", 0] :
         c.status === "probing" ? ["wait", "Checking", 0] :
                                  ["bad", "Problem", 0, c.error];
}

function renderClips() {
  els.clipList.innerHTML = "";
  els.clipCount.textContent = clips.length ? `Clips ${clips.length}` : "Clips";
  for (const c of clips) {
    const [kind, label, pct, title] = clipState(c);
    const b = document.createElement("button");
    b.className = `clip ${kind}` + (c === activeClip ? " active" : "");
    const top = document.createElement("div");
    top.className = "top";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = c.file.name;
    name.title = c.file.name;
    const chip = document.createElement("span");
    chip.className = `chip ${kind}`;
    chip.textContent = label;
    if (title) chip.title = title;
    top.append(name, chip);
    const meter = document.createElement("div");
    meter.className = "meter";
    const fill = document.createElement("i");
    fill.style.width = (pct || 0) + "%";
    const meta = document.createElement("span");
    meta.textContent = fmtSize(c.file.size) + (c.status === "working" ? ` · ${c.pct}%` : "");
    meter.append(fill, meta);
    b.append(top, meter);
    b.addEventListener("click", () => selectClip(c));
    els.clipList.appendChild(b);
  }
  if (activeClip) { paintTags(); paintInfo(activeClip); }
}

/* ── viewport tags + clip info ───────────────────────── */
function fmtRate(v) {
  if (!v || !v.count || !v.duration) return "";
  const fps = v.count / (v.duration / 1e6);
  return (Math.abs(fps - Math.round(fps)) < 0.02 ? Math.round(fps) : fps.toFixed(2)) + "p";
}
function paintTags() {
  const c = activeClip;
  if (!c) return;
  els.tagMode.textContent = showing709
    ? "709 · " + (lutMode === 2 ? (cubeLoadedName ? "Cube" : "Canon LUT") : "Built-in")
    : "Log";
  const v = c.info && c.info.video && !c.info.video.unsupported ? c.info.video : null;
  const fmt = [];
  if (v) fmt.push(`${v.width}×${v.height}`);
  const r = fmtRate(v);
  if (r) fmt.push(r);
  if (desqueeze !== 1) fmt.push(`${desqueeze}× desqueeze`);
  els.tagFmt.textContent = fmt.join(" · ");
  els.tagFmt.style.visibility = fmt.length ? "" : "hidden";
  els.tagName.textContent = c.file.name;
  els.tagPath.textContent =
    c.status === "hw" ? "GPU · real time" :
    c.status === "native" ? "Browser" :
    c.status === "ready" ? "CPU · ready" :
    c.status === "working" && c.autoplay && c.wait > 0 ? (isFinite(c.wait) ? `Buffering · plays in ~${Math.ceil(c.wait)}s` : "Buffering") :
    c.status === "working" ? `CPU · ${c.pct}%` + (c.speed ? ` · ${c.speed.toFixed(1)}×` : "") :
    c.status === "failed" ? "Problem" : "Checking";
}
function paintInfo(c) {
  const rows = [];
  const v = c.info && c.info.video && !c.info.video.unsupported ? c.info.video : null;
  const a = c.info && c.info.audio;
  if (v) {
    const fam = { hevc: "HEVC", avc: "H.264", vp9: "VP9" }[v.family] || v.family;
    rows.push(["Codec", fam + (v.chroma ? ` ${v.chroma}` : "") + (v.bitDepth ? ` ${v.bitDepth}-bit` : "")]);
    rows.push(["Size", `${v.width}×${v.height}`]);
    const r = fmtRate(v);
    if (r) rows.push(["Rate", r]);
  } else if (c.info && c.info.video) {
    rows.push(["Codec", String(c.info.video.family || "unknown")]);
  }
  if (a) rows.push(["Audio", a.family === "pcm" ? `PCM ${a.bits}-bit ${a.channels}ch` : String(a.family)]);
  if (c.duration) rows.push(["Duration", fmtTime(c.duration)]);
  rows.push(["File", fmtSize(c.file.size)]);
  rows.push(["Decode",
    c.status === "hw" ? "GPU (WebCodecs)" :
    c.status === "native" ? "Browser" :
    c.status === "ready" || c.status === "working" ? "CPU (ffmpeg)" + (c.safeMode ? " safe" : "") + (c.lite ? " lite" : "") :
    c.status === "failed" ? "Failed" : "Checking"]);
  els.infoList.innerHTML = "";
  for (const [k, val] of rows) {
    const row = document.createElement("div");
    row.className = "row";
    const ks = document.createElement("span"), vs = document.createElement("span");
    ks.textContent = k; vs.textContent = val;
    row.append(ks, vs);
    els.infoList.appendChild(row);
  }
}

const playable = (c) =>
  c.status === "ready" || c.status === "native" || c.status === "hw" ||
  (c.status === "working" && c.segData && c.segData.length > 0);

function selectClip(c) {
  const changed = activeClip !== c;
  activeClip = c;
  document.body.classList.add("has-clip");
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
    els.prepFill.style.width = (c.pct || 0) + "%";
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
  p.addEventListener("play", () => setPlayLabel(true));
  p.addEventListener("pause", () => setPlayLabel(false));
  p.addEventListener("ended", () => setPlayLabel(false));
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
  if (fresh) {
    // A clip still being prepared waits until it can play to the end
    // without stopping, instead of starting and stalling.
    if (c.segData && c.status !== "ready") { c.autoplay = true; maybeAutoplay(c); }
    else target.play().catch(() => {});
  }
  if (glOK && rafId === null) draw();
}

/* Seconds of the clip already prepared (streamed clips). */
function preparedTo(c) {
  if (!c.segs || !c.segData) return 0;
  const k = c.segData.length;
  return k ? c.segs[k - 1][0] + c.segs[k - 1][1] : 0;
}
/* How long until playback could run to the end without stalling. */
function bufferWait(c, v) {
  if (c.status === "ready") return 0;
  const end = preparedTo(c), cur = v.currentTime || 0;
  if (!c.speed) return Infinity;
  const decodeLeft = (c.duration - end) / Math.max(c.speed, 0.05);
  const playLeft = c.duration - cur;
  // Footage arrives a segment at a time: hold enough to cover the time the
  // next segment takes to prepare, or playback catches up at its boundary.
  const next = c.segs && c.segData && c.segs[c.segData.length];
  const need = Math.max(1.5, next ? 0.9 * next[1] / Math.max(c.speed, 0.05) : 0);
  const ahead = end - cur;
  return Math.max(ahead >= need ? 0 : need - ahead, decodeLeft + 1 - playLeft);
}
function maybeAutoplay(c) {
  if (!c.autoplay || c !== activeClip || attachedClip !== c) return;
  const v = glOK ? video : els.fallbackVideo;
  c.wait = bufferWait(c, v);
  if (c.wait <= 0) {
    c.autoplay = false;
    c.wait = 0;
    if (c.playAt == null) c.playAt = (performance.now() - c.addedAt) / 1000;
    v.play().catch(() => {});
  }
  paintTags();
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
  maybeAutoplay(c);
}
// Segment joins can leave a few-millisecond hole; step over it instead of stalling.
for (const v of [video, els.fallbackVideo]) {
  v.addEventListener("waiting", () => {
    const b = v.buffered;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) > v.currentTime && b.start(i) - v.currentTime < 0.5) { v.currentTime = b.start(i) + 0.001; return; }
    }
    // Ran out of prepared footage: pause and resume once it can play through.
    const c = attachedClip;
    if (c && c.status === "working" && !v.paused && v.currentTime < c.duration - 0.2) {
      c.stalls = (c.stalls || 0) + 1;
      v.pause();
      c.autoplay = true;
      maybeAutoplay(c);
    }
  });
}

/* ── native playability probe ────────────────────────── */
async function hevcPossible(v) {
  try {
    if (window.MediaSource && MediaSource.isTypeSupported(`video/mp4; codecs="${v.codec}"`)) return true;
    if (!window.VideoDecoder) return true;   // can't tell: probe
    const base = { codec: v.codec, codedWidth: v.width, codedHeight: v.height, description: v.description };
    for (const hardwareAcceleration of ["no-preference", "prefer-hardware"]) {
      const r = await VideoDecoder.isConfigSupported({ ...base, hardwareAcceleration });
      if (r.supported) return true;
    }
    return false;
  } catch { return true; }
}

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

/* ── ffmpeg engines ──────────────────────────────────
 * One or more ffmpeg.wasm instances. With several, consecutive segments of a
 * clip are prepared side by side: HEVC frame threading stops scaling well
 * past a handful of threads, independent segments don't have that limit. */
const ENGINES = Math.max(1, Math.min(4,
  +params.get("engines") || 1));
const readStats = { n: 0, bytes: 0, ms: 0, max: 0, wait: 0 };   // CPU-path file reads, for ?diag
// Say so in the corner, so a test run with ?engines=2 can't be mistaken for
// a normal one.
if (ENGINES > 1) els.buildTag.textContent += " · " + ENGINES + " decoders";
/* Two decoders by default (since 1.6.8) on machines with 12+ threads, for
 * clips on a fast disk. Lite mode keeps only about 8 threads busy (an R5 frame
 * is 8 slices), so a second decoder on the next segment uses the rest: on
 * Juju's 16-thread laptop a 22.6 s clip from the desktop played after 5.2 s
 * instead of 10 s. Not for slow sources (the network share): there reading is
 * the limit, and two decoders read ~25% more (blocks at segment edges twice).
 * ?engines=1 keeps one. */
const AUTO_TWO = !params.has("engines") && !OLD_CORE && cores >= 12 && (navigator.deviceMemory || 8) >= 8;
let engines = [];          // { ff, ready, seg, segT, lastAdvance }
let enginesReady = null;
let currentJob = null;
let logTail = [];
let lastSpeed = "";
let jobStart = 0;

function paintPrep() {
  const j = currentJob;
  if (!j) return;
  els.prepPct.textContent = (j.pct || 0) + "%";
  els.prepFill.style.width = (j.pct || 0) + "%";
  const secs = jobStart ? Math.round((performance.now() - jobStart) / 1000) : 0;
  const bits = [];
  if (j.safeMode) bits.push("safe mode");
  bits.push(`${secs}s elapsed`);
  if (j.speed) bits.push(`${j.speed.toFixed(2)}× realtime`);
  else if (lastSpeed) bits.push(`${lastSpeed} realtime`);
  els.prepSpeed.textContent = bits.join(" · ");
}
let prepTimer = null;

function abs(p) { return new URL(p, window.location.href).href; }

/* Streamed jobs: % = finished segments + the parts in flight. */
function streamPct(j) {
  let done = 0;
  for (let i = 0; i < j.segs.length; i++) if (j.segDone[i] || i < j.segData.length) done += j.segs[i][1];
  for (const e of engines) if (e.job === j && e.seg) done += Math.min(e.segT, e.seg[1]);
  return Math.max(0, Math.min(99, Math.round((done / j.duration) * 100)));
}

function makeEngine(dir) {
  const e = { ff: new FFmpeg(), core: dir, seg: null, segT: 0, lastAdvance: performance.now(), job: null };
  e.ff.on("log", ({ message }) => {
    const rd = /^\[jp-read\] (\d+) (\d+)(?: (\d+))?(?: (-?\d+))?/.exec(message);
    if (message.startsWith("[jp-note]")) console.warn(message);
    if (rd) {
      readStats.n++; readStats.bytes += +rd[1]; readStats.ms += +rd[2]; readStats.max = Math.max(readStats.max, +rd[2]); readStats.wait += +(rd[3] ?? rd[2]);
      if (rd[4] !== undefined && +rd[4] >= 0) { readStats.firstN = (readStats.firstN || 0) + 1; readStats.first = (readStats.first || 0) + +rd[4]; }
      return;
    }
    const sk = /^\[jp-skip\] (\d+)/.exec(message);
    if (sk) { readStats.skipped = (readStats.skipped || 0) + +sk[1]; return; }
    const md = /^\[jp-mode\] parts (\d+) (\d+)(?: ([\d.]+))?/.exec(message);
    if (md) { readStats.mode = `${md[1]} at once, ${(+md[2] / 1048576).toFixed(0)} MB pieces` + (md[3] ? ` (switched: a block came in at ${md[3]} MB/s)` : ""); return; }
    const ml = /^\[jp-mode\] lat (\d+) (\d+)/.exec(message);
    if (ml) { readStats.mode = `whole 32 MB blocks, ${ml[1]} at once (reads wait ${(+ml[2] / 1000).toFixed(1)}s to start)`; return; }
    logTail.push(message);
    if (logTail.length > 40) logTail.shift();
    const sp = message.match(/speed=\s*([\d.]+)x/);
    if (sp) lastSpeed = sp[1] + "×";
    if (/frame=\s*\d+/.test(message)) e.lastAdvance = performance.now();
    const tm = message.match(/time=\s*(\d+):(\d+):([\d.]+)/);
    const j = e.job;
    if (tm && j && j.segs && e.seg) {
      e.segT = +tm[1] * 3600 + +tm[2] * 60 + +tm[3];
      j.pct = streamPct(j);
      renderClips();
    }
    if (j && j === activeClip) paintPrep();
  });
  e.ff.on("progress", ({ progress }) => {
    const j = e.job;
    if (!j || j.segs) return;   // streamed jobs track % from the log
    j.pct = Math.max(0, Math.min(100, Math.round((progress || 0) * 100)));
    if (j === activeClip) paintPrep();
    renderClips();
  });
  e.ready = e.ff.load({
    coreURL: abs(dir + "ffmpeg-core.js"),
    wasmURL: abs(dir + "ffmpeg-core.wasm"),
    workerURL: abs(dir + "ffmpeg-core.worker.js"),
    // Helper threads reading the file (one spare for jumps), shared out
    // between engines so a slow source isn't asked for more reads at once.
    // The first engine gets the full set; extra engines only run on a fast
    // disk (or in ?engines tests), where 4 each are plenty.
    jpReaders: Math.max(2, ENGINES > 1 ? Math.floor((READERS || 8) / ENGINES) : engines.length ? Math.floor((READERS || 8) / 2) : READERS || 8),
  });
  return e;
}

function initEngines(n = ENGINES, dir = OLD_CORE ? CORE_STOCK : CORE_NEXT) {
  if (!isolated) return Promise.reject(new Error("not isolated"));
  if (engines.length && engines[0].core !== dir) killEngines();   // switch build
  if (enginesReady && engines.length >= n) return enginesReady;
  if (!engines.length) setEnv(`loading decoder (${dir === CORE_NEXT ? 7 : 32} MB, first time only)…`);
  while (engines.length < n) engines.push(makeEngine(dir));
  enginesReady = Promise.all(engines.map((e) => e.ready))
    .then(() => setEnv(""))
    .catch((e) => {
      killEngines();
      setEnv("decoder failed to load");
      throw e;
    });
  return enginesReady;
}
const initEngine = () => initEngines();

function killEngines() {
  for (const e of engines) { try { e.ff.terminate(); } catch {} }
  engines = [];
  enginesReady = null;
}

function useSlices(clip, lite = clip.lite) {
  return !!lite && !NO_SLICE && !clip.safeMode && clip.core === CORE_NEXT;
}

/* Bytes of the file a segment decodes: from the keyframe it starts at to its
 * last frame (from the clip's index). Audio sits interleaved alongside. */
function segBytes(clip, seg) {
  const v = clip.info && clip.info.video;
  if (!v || !v.offset || !v.count) return null;
  const t0 = seg[0] * 1e6, t1 = (seg[0] + seg[1]) * 1e6;
  let kf = 0;
  for (let i = 0; i < v.count; i++) if (v.key[i] && v.time[i] <= t0) kf = i;
  let end = v.offset[kf];
  for (let i = kf; i < v.count; i++) {
    if (v.time[i] < t1) end = Math.max(end, v.offset[i] + v.size[i]);
    else if (v.key[i]) break;
  }
  return { s: v.offset[kf], e: end };
}

function encodeArgs(clip, inPath, out, seg, n = 1, lite = clip.lite) {
  // Frame-threaded HEVC decode scales almost linearly up to ~4 threads
  // (7.5 / 9.9 / 13.4 fps at 2 / 3 / 4 on 4 cores); with several engines the
  // cores are shared between them.
  const dec = clip.safeMode ? 1 :
    n > 1 ? Math.max(2, Math.floor(cores / n)) : Math.min(12, Math.max(4, cores));
  const enc = clip.safeMode ? 1 : 2;                  // x264 (never the bottleneck here)
  // Lite decodes a chain of I and P frames, each needing the one before, so
  // frame threads mostly wait. R5 frames are 8 independent slices, and the
  // custom build (FFmpeg master) can decode those side by side instead:
  // natively 1.8x faster than frame threads for lite, bit-identical output.
  const slices = useSlices(clip, lite);
  return [
    "-filter_threads", "1",
    "-thread_type", slices ? "slice" : "frame",
    "-threads", String(slices ? Math.min(dec, 8) : dec),
    // Lite: decode only I and P frames (~8 fps picture, ~20% less work), used
    // for the first segment and wherever this machine can't keep up otherwise.
    ...(lite ? ["-skip_frame", "noref"] : []),
    // Skip deblocking: the R5 stream barely uses it (output is bit-identical),
    // but with slice threads the frame-wide filter pass still costs ~10-20%.
    // Other cameras' clips may look slightly blockier, which is fine here.
    ...(NO_SKIPLF ? [] : ["-skip_loop_filter", "all"]),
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
    // Short first segments: the first picture comes after 1 s of footage is
    // prepared, and playback can start once the next few seconds are ready.
    const want = out.length === 0 ? FIRST_SEGMENT : out.length === 1 ? RAMP_SEGMENT : SEGMENT;
    const len = Math.min(want, duration - s);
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
  // Stream in segments when we know the duration and the browser has MSE.
  const stream = clip.duration > 0 && "MediaSource" in window &&
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01F,mp4a.40.2"');
  if (stream && !clip.segs) {
    clip.segs = planSegments(clip.duration);
    clip.segData = [];
    clip.segDone = {};
    clip.segSpeed = {};
  }
  let n = clip.safeMode || !clip.segs ? 1 : Math.min(ENGINES, clip.segs.length);
  const tLoad = performance.now();
  clip.core = coreFor(clip);
  await initEngines(n, clip.core);
  clip.engineWait = clip.engineWait ?? (performance.now() - tLoad) / 1000;
  clip.queuedAt = clip.queuedAt ?? tLoad;
  // The start of the file was read when the clip was opened: hand it over
  // so the decoder doesn't wait ~2 s to read it again on slow-read laptops.
  // How fast it came in decides how the rest is read, and whether a second
  // decoder helps (see AUTO_TWO).
  let head = null;
  try { head = await takeHead(clip.file); } catch {}
  if (head) clip.headRead = head;
  if (AUTO_TWO && n === 1 && !clip.safeMode && clip.segs && clip.segs.length > 1 && head && !head.slow && READERS !== 1) {
    n = 2;
    // Don't hold up the first segment while the second engine loads: it
    // joins when ready (see setup).
    initEngines(n, clip.core).catch(() => {});
  }
  clip.engines = n;
  const pool = engines.slice(0, n);
  currentJob = clip;
  clip.status = "working";
  clip.pct = clip.pct || 0;
  clip.abort = false;
  lastSpeed = "";
  jobStart = performance.now();
  logTail = [];
  for (const e of pool) { e.lastAdvance = jobStart; e.job = clip; e.seg = null; }
  clearInterval(prepTimer);
  prepTimer = setInterval(() => {
    if (currentJob !== clip) return;
    if (currentJob === activeClip) paintPrep();
    // Watchdog: an engine with no frame progress for 30s has deadlocked.
    if (pool.some((e) => e.seg && performance.now() - e.lastAdvance > 30000)) {
      clip.stalled = true;
      clip.abort = true;
      killEngines();
    }
  }, 1000);
  renderClips();
  if (clip === activeClip) selectClip(clip);

  const inPath = "/input/" + clip.file.name;
  const mode = READERS === 1 ? "big" : READERS > 1 || (head && head.slow) ? "parts" : "auto";
  readStats.mode = mode === "big" ? "whole 32 MB blocks, one at a time (?readers=1)" :
    mode === "auto" ? "whole 32 MB blocks, one at a time (pieces if reads turn out slow)" : readStats.mode;
  const jpRead = { mode, part: PART_MB * 1048576, sim: READ_SIM, plain: PLAIN_READ,
    skip: skipList(clip), lite: !FULL_RATE && (clip.lite === undefined || clip.lite),
    lat: head ? head.firstByte : -1, multi: pool.length > 1 };
  const setups = new Map();
  const setup = (e) => {
    if (!setups.has(e)) setups.set(e, (async () => {
      await e.ready;
      try { await e.ff.unmount("/input"); } catch {}   // left over if a clip was dropped mid-setup
      try { await e.ff.createDir("/input"); } catch {}
      await e.ff.mount("WORKERFS", { files: [clip.file], jpRead, ...(head ? { jpHead: head.data } : {}) }, "/input");
    })());
    return setups.get(e);
  };
  await setup(pool[0]);
  try {
    if (clip.segs) {
      let next = clip.segData.length;
      const flush = () => {
        while (clip.segDone[clip.segData.length]) {
          const k = clip.segData.length, data = clip.segDone[k];
          delete clip.segDone[k];
          if (k === 0) {
            clip.hasAudio = hasBytes(data.subarray(0, 4096), "mp4a");
            clip.firstPicture = (performance.now() - clip.addedAt) / 1000;
          }
          clip.segData.push(data);
          if (clip === activeClip) {
            if (clip.segData.length === 1 && attachedClip !== clip) selectClip(clip); // first picture
            else pumpAppend(clip);
          }
        }
      };
      const work = async (e, slot) => {
        try { await setup(e); } catch { return; }
        while (!clip.abort) {
          while (next < clip.segs.length && clip.segDone[next]) next++;
          if (next >= clip.segs.length) return;
          const i = next++;
          const seg = clip.segs[i];
          if (i === 0 && clip.lite === undefined) clip.lite = !FULL_RATE;
          const lite = clip.lite;
          e.seg = seg; e.segT = 0; e.lastAdvance = performance.now();
          const t0 = performance.now();
          const out = `seg${i}.mp4`;
          // Tell the file readers which bytes this segment needs.
          // With several engines, also the segment this engine will likely
          // do next (the others take the ones in between).
          const range = segBytes(clip, seg);
          const then = n > 1 && clip.segs[i + n] ? segBytes(clip, clip.segs[i + n]) : null;
          if (range) try { await e.ff.writeFile("/.jp-hint", JSON.stringify({ ...range, lite: !!lite, ...(then ? { ns: then.s, ne: then.e } : {}) })); } catch {}
          const ret = await e.ff.exec(encodeArgs(clip, inPath, out, seg, n, lite));
          (clip.segLog = clip.segLog || []).push({ i, engine: slot, len: seg[1], lite, sl: useSlices(clip, lite), sec: (performance.now() - t0) / 1000 });
          // Combined speed across engines decides the next segments' mode:
          // stay in lite unless full frame rate would still beat real time.
          clip.segSpeed[slot] = seg[1] / ((performance.now() - t0) / 1000);
          clip.speed = Object.values(clip.segSpeed).reduce((a, b) => a + b, 0);
          // Full rate decodes 3x the frames; with slice threads lite runs ~2.2x
          // faster than full natively, otherwise ~1.2x.
          const fullCost = useSlices(clip, true) ? 2.2 : 1.2;
          if (!FULL_RATE) clip.lite = lite ? clip.speed / fullCost < 1.05 : clip.speed < 1.0;
          if (ret !== 0) throw new Error("decode failed");
          const data = await e.ff.readFile(out);
          try { await e.ff.deleteFile(out); } catch {}
          if (!data || !data.length) throw new Error("empty output");
          e.seg = null;
          clip.segDone[i] = data;
          flush();
          clip.pct = streamPct(clip);
          renderClips();
        }
      };
      try {
        await Promise.all(pool.map((e, slot) => work(e, slot)));
      } catch (err) {
        clip.abort = true;
        throw err;
      }
      if (clip.abort) throw new Error("aborted");
      clip.pct = 100;
      clip.status = "ready";
      clip.readyAt = (performance.now() - clip.addedAt) / 1000;
      cacheSave(clip);
      if (clip === activeClip) pumpAppend(clip);
    } else {
      const ff = pool[0].ff;
      const ret = await ff.exec(encodeArgs(clip, inPath, "out.mp4", null));
      if (ret !== 0) throw new Error("decode failed");
      const data = await ff.readFile("out.mp4");
      if (!data || !data.length) throw new Error("empty output");
      clip.blob = new Blob([data.buffer], { type: "video/mp4" });
      clip.playUrl = URL.createObjectURL(clip.blob);
      clip.status = "ready";
    }
  } catch (e) {
    if (clip.stalled && !clip.safeMode) {
      // Multithreaded decode deadlocked. Retry this clip once, single-threaded
      // (streamed clips carry on from the segments already prepared).
      clip.stalled = false;
      clip.safeMode = true;
      clip.status = "queued";
      notify("Multithreaded decode stalled on this machine — retrying in safe mode (slower, but reliable).", 8000);
    } else if (clip.status !== "cancelled") {
      clip.status = "failed";
      if (clip.core === CORE_NEXT && !NEW_CORE && !clip.coreFailed && !clip.stalled) {
        // The custom build couldn't handle this file: try the stock one.
        clip.coreFailed = true;
        clip.status = "queued";   // carries on from segments already prepared
      }
      if (clip.status === "failed") {
      const tail = logTail.join("\n");
      const memoryHit = /out of memory|abort|memory access|table index|null function/i.test(tail);
      const big = clip.file.size > 1_100_000_000; // ~1.1 GB+
      clip.error = clip.stalled
        ? "Decoding stalled even in safe mode. This machine/browser can't get through this file — a Premiere-exported H.264 proxy will play instantly here instead."
        : (memoryHit || big)
        ? "Too large for the browser's memory ceiling — very long / multi-GB clips can exceed it. Try a shorter section. Other clips are unaffected."
        : "Couldn't decode this file. It may use a codec the engine doesn't include.";
      }
    }
  } finally {
    clearInterval(prepTimer);
    if (clip.status === "failed" || clip.status === "cancelled" || clip.status === "queued") {
      // Failure, cancel, or stall-retry: wasm instances may be aborted or
      // already terminated. Tear them down so the next job builds fresh ones.
      killEngines();
    } else {
      for (const e of pool) {
        e.job = null; e.seg = null;
        try { await e.ff.deleteFile("out.mp4"); } catch {}
        try { await e.ff.unmount("/input"); } catch {}
      }
    }
    currentJob = null;
  }
  renderClips();
  if (clip === activeClip) {
    if (attachedClip === clip && clip.status === "ready") pumpAppend(clip); // already playing — don't restart it
    else selectClip(clip);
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
  c.abort = true;
  killEngines();
  currentJob = null;
  c.status = "failed";
  c.error = "Cancelled.";
  renderClips();
  if (c === activeClip) selectClip(c);
  pump();
});

/* ── adding files ────────────────────────────────────── */
async function classify(clip) {
  let info = null;
  const t0 = performance.now();
  try { info = await demux(clip.file); } catch { /* not MP4/MOV, or unreadable index */ }
  clip.probeTime = (performance.now() - t0) / 1000;
  clip.info = info;
  clip.duration = info ? info.duration : 0;
  const v = info && info.video;

  if (CPU_ONLY && isolated) { if (!(await cacheLoad(clip))) clip.status = "queued"; return; }

  // ?fast: try the WebCodecs fast path before the browser's own player.
  const hwFirst = v && !v.unsupported && glOK && !HW_OFF && FAST_FIRST &&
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
  // The browser's own player first: where it can decode the clip (Chrome on
  // Intel Gen11+ handles Canon HEVC 4:2:2), its media pipeline reads and
  // paces the file far better than anything a page can do.
  // Chrome and Edge only play HEVC through the machine's own decoder. If the
  // browser already says it has none, skip the probe: on slow-read laptops
  // it can cost several seconds before preparation even starts.
  const t1 = performance.now();
  const noHevc = v && v.family === "hevc" && !(await hevcPossible(v));
  const nativeUrl = noHevc ? null : await probeNative(clip.file);
  clip.nativeCheck = (noHevc ? "skipped (browser has no HEVC decoder)" : nativeUrl ? "plays" : "can't play") + " · " + ((performance.now() - t1) / 1000).toFixed(1) + "s";
  if (nativeUrl) {
    clip.playUrl = nativeUrl;
    clip.status = "native";
    forgetFile(clip.file);   // the browser reads the file itself
    return;
  }
  if (!hwFirst && v && !v.unsupported && glOK && !HW_OFF && (await tryHw())) return;
  if (await cacheLoad(clip)) return;   // prepared before: instant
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
    const clip = { id: nextId++, file: f, status: "probing", pct: 0, playUrl: null, blob: null, addedAt: performance.now() };
    clips.push(clip);
    fresh.push(clip);
  }
  renderClips();
  if (!activeClip) selectClip(fresh[0]);

  for (const clip of fresh) {
    if (READ_TEST) { clip.readTest = []; await readTest(clip.file, clip.readTest); clip.readTestDone = true; clip.addedAt = performance.now(); }
    await classify(clip);
    renderClips();
    if (clip === activeClip) selectClip(clip);
    if (clip.status === "queued") pump();   // start preparing now, not after every file is checked
  }
}

els.addBtn.addEventListener("click", () => els.fileInput.click());

/* Clear cache: forget saved previews and prepare the selected clip again as
 * if it had just been dropped, so the same file can be timed twice. The
 * decoder stays loaded; Windows may also still hold the file in memory, so a
 * second run can read faster than the first. */
els.clearBtn.addEventListener("click", async () => {
  els.clearBtn.disabled = true;
  try {
    const bytes = await cacheClear();
    const old = activeClip;
    if (!old) { notify(`Saved previews cleared (${(bytes / 1e6).toFixed(0)} MB).`); return; }
    if (currentJob === old) {
      old.status = "cancelled";
      old.abort = true;
      killEngines();
      currentJob = null;
    }
    stopPlayback();
    if (hwPlayer && hwPlayer.clip === old) destroyHw();
    if (old.playUrl) URL.revokeObjectURL(old.playUrl);
    forgetFile(old.file);
    const fresh = { id: nextId++, file: old.file, status: "probing", pct: 0, playUrl: null, blob: null, addedAt: performance.now() };
    clips[clips.indexOf(old)] = fresh;
    Object.assign(readStats, { n: 0, bytes: 0, ms: 0, max: 0, wait: 0, mode: "", firstN: 0, first: 0, skipped: 0 });
    demuxReads.n = 0;
    demuxReads.ms = 0;
    selectClip(fresh);
    notify(`Saved previews cleared (${(bytes / 1e6).toFixed(0)} MB). Preparing this clip again from the start.`);
    if (READ_TEST) { fresh.readTest = []; await readTest(fresh.file, fresh.readTest); fresh.readTestDone = true; fresh.addedAt = performance.now(); }
    await classify(fresh);
    renderClips();
    if (fresh === activeClip) selectClip(fresh);
    if (fresh.status === "queued") pump();
  } finally {
    els.clearBtn.disabled = false;
  }
});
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
  if (activeClip) activeClip.autoplay = false;   // the person decides now
  const v = player();
  v.paused ? v.play().catch(() => {}) : v.pause();
});
function setPlayLabel(playing) { els.playBtn.textContent = playing ? "❚❚ Pause" : "▶ Play"; }
for (const v of [video, els.fallbackVideo]) {
  v.addEventListener("play", () => setPlayLabel(true));
  v.addEventListener("pause", () => setPlayLabel(false));
}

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
  const pct = v.duration ? Math.min(100, (v.currentTime / v.duration) * 100) : 0;
  els.bandFill.style.width = pct + "%";
  // timecode rides just right of the leading edge, but never off the end
  const w = els.tc.offsetWidth + 16;
  els.tc.style.left = `min(calc(${pct}% + 8px), calc(100% - ${w}px))`;
}
video.addEventListener("timeupdate", tick);
video.addEventListener("loadedmetadata", tick);
els.fallbackVideo.addEventListener("timeupdate", tick);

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

// Show graphics acceleration / GPU decode state in the header chips so it's obvious per-machine.
const accel = accelerationState();
setChip(els.chipGL, accel.on ? "On" : "Off", !accel.on, accel.on
  ? `Browser graphics acceleration is on (${accel.renderer}).`
  : `Browser graphics acceleration is off${accel.renderer ? ` (drawing with ${accel.renderer})` : ""}. Previews will be slow.`);
hevcHardwareCheck().then((ok) => {
  setChip(els.chipHW, ok ? "HEVC 422" : "Off", !ok, ok
    ? "This computer can decode Canon HEVC 4:2:2 in hardware: camera clips play instantly."
    : "No hardware decoder for Canon HEVC 4:2:2 here: camera clips are prepared by the slower in-browser decoder.");
  if (!accel.on) {
    const where = /Edg\//.test(navigator.userAgent) ? "edge://settings/system" : "chrome://settings/system";
    notify(`Graphics acceleration is off in this browser, so previews will be slow. To fix it: open ${where}, turn on "Use graphics acceleration when available", then click Relaunch. If the setting is locked, ask IT to enable it. (Click to dismiss.)`, 0);
  } else if (!ok && /Edg\//.test(navigator.userAgent) && !HW_OFF) {
    notify("Edge can't decode Canon HEVC here, so camera clips take the slower path. Installing \"HEVC Video Extensions\" from the Microsoft Store (or using Chrome) usually fixes this. (Click to dismiss.)", 0);
  }
});

/* Is the browser drawing with the GPU? WebGL falls back to a software renderer
   (SwiftShader, Microsoft Basic Render Driver, llvmpipe) when acceleration is off. */
function accelerationState() {
  if (!glOK) return { on: false, renderer: "" };
  let renderer = "";
  try {
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    renderer = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
  } catch {}
  const software = /swiftshader|basic render|llvmpipe|softpipe|software/i.test(renderer);
  const short = renderer.replace(/^ANGLE \((.*)\)$/, "$1").split(",").slice(0, 2).join(",").trim();
  return { on: !software, renderer: software ? "software rendering" : short || "GPU" };
}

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

/* ── ?diag: live numbers for troubleshooting slow playback on a given machine ── */
if (params.has("diag")) {
  const box = document.createElement("div");
  box.id = "diag";
  document.body.appendChild(box);
  const fps = (times) => {
    const recent = times.filter((t) => performance.now() - t < 2000);
    return recent.length > 1 ? ((recent.length - 1) / ((recent[recent.length - 1] - recent[0]) / 1000)).toFixed(1) : "0";
  };
  let renderer = "";
  try {
    const ext = glOK && gl.getExtension("WEBGL_debug_renderer_info");
    renderer = glOK ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : "no WebGL2";
  } catch {}
  const nativeResult = new Map();
  setInterval(() => {
    const c = activeClip;
    const lines = [
      "JuPreview diag (select text to copy)",
      "browser:  " + (navigator.userAgent.match(/(Edg|Chrome)\/[\d.]+/g) || [navigator.userAgent]).join(" "),
      "gpu:      " + renderer,
      "threads:  " + cores + (isolated ? " (isolated)" : " (not isolated)"),
      "engine:   " + (!engines.length ? "not loaded" : engines[0].core === CORE_NEXT ? "custom build (core-next)" : "stock ffmpeg.wasm 0.12"),
      ...(CPU_ONLY ? ["mode:     CPU only (?cpu)"] : []),
    ];
    if (c) {
      const v = c.info && c.info.video;
      lines.push("clip:     " + c.file.name + " · " + c.status);
      if (c.speed) lines.push("cpu path: " + c.speed.toFixed(2) + "x real time · " + (c.lite ? "lite (I+P frames)" : "full frame rate") + " · " + (useSlices(c) ? Math.min(8, Math.min(12, Math.max(4, cores))) + " slice threads" : Math.min(12, Math.max(4, cores)) + " frame threads"));
      if (v) lines.push("codec:    " + v.codec + " · " + v.width + "x" + v.height + (v.chroma ? " · " + v.chroma + " " + v.bitDepth + "-bit" : ""));
      if (c.hwConfig) lines.push("decoder:  " + c.hwConfig.hardwareAcceleration);
      if (!nativeResult.has(c) && c.status !== "working" && c.status !== "probing") {   // don't compete with the decoder for the disk
        nativeResult.set(c, "testing…");
        probeNative(c.file).then((u) => { nativeResult.set(c, u ? "yes" : "no"); if (u) URL.revokeObjectURL(u); });
      }
      lines.push("<video> can play it: " + (nativeResult.get(c) || "test after prep"));
      if (c.nativeCheck) lines.push("native:   " + c.nativeCheck);
      if (c.cached) lines.push("cache:    " + (c.cached === "loaded" ? "opened from saved preview" : "preview saved") + " (" + (c.cacheBytes / 1e6).toFixed(1) + " MB)");
      if (c.probeTime != null) lines.push("open:     index read in " + c.probeTime.toFixed(1) + "s (" + demuxReads.n + " reads so far, " + (demuxReads.ms / Math.max(1, demuxReads.n) / 1000).toFixed(1) + "s avg)");
      if (c.headRead) { const h = c.headRead; lines.push("start:    " + (h.bytes / 1048576).toFixed(0) + " MB in " + (h.ms / 1000).toFixed(1) + "s · " + (h.rate / 1000).toFixed(1) + " MB/s" + (h.firstByte >= 0 ? " (first byte " + h.firstByte.toFixed(0) + " ms, then " + (h.flow / 1000).toFixed(1) + " MB/s)" : "") + (h.complete ? "" : " · stopped early, decoder reads the rest") + (h.slow ? " · slow source" : "")); }
      if (READ_TEST && c.readTest) lines.push("read test (size: time, speed):", ...c.readTest.map((l) => "  " + l), ...(c.readTestDone ? [] : ["  running… (the clip is checked after this)"]));
    }
    if (c && c.segs) {
      const v = glOK ? video : els.fallbackVideo;
      const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
      const ne = c.engines || ENGINES;
      const dec = c.safeMode ? 1 : (ne > 1 ? Math.max(2, Math.floor(cores / ne)) : Math.min(12, Math.max(4, cores)));
      lines.push(
        "cpu detail:",
        "  engines:       " + ne + " × " + dec + " decode threads" + (c.safeMode ? " (safe mode)" : "") + " · cores reported " + (navigator.hardwareConcurrency || "?") + (navigator.deviceMemory ? " · RAM ≥" + navigator.deviceMemory + " GB" : ""),
        "  engine load:   " + (c.engineWait != null ? c.engineWait.toFixed(1) + "s" : "-") + "   first picture " + (c.firstPicture ? c.firstPicture.toFixed(1) + "s" : "-") + "   plays " + (c.playAt != null ? c.playAt.toFixed(1) + "s" : "-") + "   all ready " + (c.readyAt ? c.readyAt.toFixed(1) + "s" : "-"),
        "  prepared:      " + preparedTo(c).toFixed(1) + " / " + c.duration.toFixed(1) + "s · playhead " + (v.currentTime || 0).toFixed(1) + "s" + (c.autoplay ? " · buffering, wait " + (isFinite(c.wait) ? c.wait.toFixed(1) + "s" : "?") : ""),
        "  stalls:        " + (c.stalls || 0) + (q ? "   dropped frames " + q.droppedVideoFrames + " / " + q.totalVideoFrames : ""),
        "  reading:       " + (readStats.mode || "-"),
        "  disk reads:    " + readStats.n + (readStats.n ? " · " + (readStats.bytes / 1048576).toFixed(0) + " MB · " + (readStats.ms / readStats.n).toFixed(0) + " ms avg, " + readStats.max + " max" + (readStats.firstN ? " (first byte " + (readStats.first / readStats.firstN).toFixed(0) + " ms)" : "") + " · " + (readStats.bytes / 1e6 / Math.max(readStats.ms / 1000, 0.001)).toFixed(1) + " MB/s per read" + (c.readyAt ? " · " + (readStats.bytes / 1e6 / c.readyAt).toFixed(1) + " MB/s overall" : "") : ""),
        ...(readStats.skipped ? ["  not read:      " + (readStats.skipped / 1048576).toFixed(0) + " MB of frames lite mode skips"] : []),
        "  decoder waited for disk: " + (readStats.wait / 1000).toFixed(1) + "s",
        "  segments (#, engine, length, mode, time, speed):",
        ...(c.segLog || []).slice(-8).map((g) => "    " + String(g.i).padStart(2) + "  e" + g.engine + "  " + g.len.toFixed(1) + "s  " + (g.lite ? (g.sl ? "lite/sl" : "lite") : "full") + "  " + g.sec.toFixed(1) + "s  " + (g.len / g.sec).toFixed(2) + "x"),
      );
    }
    if (hwPlayer) {
      const st = hwPlayer.stats;
      lines.push(
        "fast path:",
        "  decoded fps:   " + fps(st.outTimes) + "   (needs " + (1e6 / hwPlayer.frameDur).toFixed(0) + ")",
        "  fed / out:     " + st.fed + " / " + st.out + "   decoder queue " + (hwPlayer.decoder ? hwPlayer.decoder.decodeQueueSize : "-"),
        "  held frames:   " + hwPlayer.queue.length,
        "  file reads:    " + st.reads + (st.reads ? " · " + (st.readMs / st.reads).toFixed(0) + " ms each · " + (st.readBytes / 1e6 / Math.max(st.readMs / 1000, 0.001)).toFixed(0) + " MB/s" : ""),
        "  frame format:  " + st.format + " " + st.coded,
        "  clock:         " + hwPlayer.currentTime.toFixed(2) + "s · " + (hwPlayer.paused ? "paused" : "playing") + (hwPlayer.useAudioClock ? " · audio clock" : ""),
      );
    }
    lines.push(
      "drawing:",
      "  drawn fps:     " + fps(drawStats.times),
      "  upload ms:     " + drawStats.ms.toFixed(1) + " avg · " + drawStats.max.toFixed(0) + " max",
    );
    box.textContent = lines.join("\n");
  }, 500);
}

// Read-only handle for troubleshooting from the browser console.
window.__jupreview = { get player() { return player(); }, get clips() { return clips; } };
