/* JuPreview fast path: play an MP4/MOV straight off disk through the
 * browser's WebCodecs VideoDecoder (the GPU's video engine where available).
 * No transcode, no upload: frames are read with File.slice, decoded, and
 * handed to the WebGL canvas. LPCM audio is played through Web Audio.
 *
 * The player mimics the bits of HTMLMediaElement the app uses:
 * paused, currentTime (get/set), duration, play(), pause(), and the
 * "play" / "pause" / "timeupdate" / "ended" / "error" events.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_QUEUE = 4;        // decoded frames held ahead of the clock
const AUDIO_AHEAD = 1.0;    // seconds of audio scheduled ahead

let sharedCtx = null;
function audioCtx() {
  if (!sharedCtx) {
    try { sharedCtx = new AudioContext(); } catch { sharedCtx = null; }
  }
  return sharedCtx;
}
// Any click or key unlocks audio for later playback.
for (const ev of ["pointerdown", "keydown"]) {
  window.addEventListener(ev, () => { const c = audioCtx(); if (c && c.state !== "running") c.resume().catch(() => {}); }, true);
}

/** Returns a VideoDecoder config if this browser can decode the clip, else null. */
export async function decoderConfig(info, { hardware = true } = {}) {
  const v = info.video;
  if (!("VideoDecoder" in window) || !v || v.unsupported) return null;
  const cfg = {
    codec: v.codec,
    codedWidth: v.width,
    codedHeight: v.height,
    hardwareAcceleration: hardware ? "prefer-hardware" : "no-preference",
    optimizeForLatency: true,
  };
  if (v.description) cfg.description = v.description;
  try {
    const r = await VideoDecoder.isConfigSupported(cfg);
    return r.supported ? cfg : null;
  } catch {
    return null;
  }
}

/* ── PCM → AudioBuffer ───────────────────────────────── */
function pcmToBuffer(ctx, a, bytes, skipFrames) {
  const dv = new DataView(bytes);
  const le = !a.bigEndian, B = a.bits / 8, bpf = a.bytesPerFrame;
  const frames = Math.floor(bytes.byteLength / bpf) - skipFrames;
  if (frames <= 0) return null;
  const buf = ctx.createBuffer(a.channels, frames, a.sampleRate);
  for (let ch = 0; ch < a.channels; ch++) {
    const out = buf.getChannelData(ch);
    let o = skipFrames * bpf + ch * B;
    for (let i = 0; i < frames; i++, o += bpf) {
      let x;
      if (a.float) x = B === 4 ? dv.getFloat32(o, le) : dv.getFloat64(o, le);
      else if (B === 2) x = dv.getInt16(o, le) / 32768;
      else if (B === 3) {
        const b0 = dv.getUint8(o), b1 = dv.getUint8(o + 1), b2 = dv.getUint8(o + 2);
        let n = le ? (b0 | (b1 << 8) | (b2 << 16)) : ((b0 << 16) | (b1 << 8) | b2);
        if (n & 0x800000) n -= 0x1000000;
        x = n / 8388608;
      } else if (B === 4) x = dv.getInt32(o, le) / 2147483648;
      else x = a.signed ? dv.getInt8(o) / 128 : (dv.getUint8(o) - 128) / 128;
      out[i] = x;
    }
  }
  return buf;
}

export class HwPlayer extends EventTarget {
  constructor(file, info, config) {
    super();
    this.file = file;
    this.v = info.video;
    this.a = info.audio && !info.audio.unsupported ? info.audio : null;
    this.silentReason = info.audio && info.audio.unsupported ? info.audio.family : null;
    this.config = config;
    this.duration = info.duration;
    this.videoWidth = this.v.width;
    this.videoHeight = this.v.height;
    this.paused = true;
    this.pos = 0;              // media time while paused (s)
    this.gen = 0;
    this.queue = [];
    this.current = null;
    this.needFrame = true;
    this.decoder = null;
    this.feedDone = false;
    this.sources = [];
    this.audioGen = 0;
    this.useAudioClock = false;
    this.lastTimeupdate = 0;
    this.frameDur = this.v.count ? this.v.duration / this.v.count : 40000;
    // Counters for the ?diag panel.
    this.stats = { fed: 0, out: 0, shown: 0, skipped: 0, format: "", coded: "", outTimes: [] };

    // Keyframe index (decode order) for seeking.
    this.keys = [];
    for (let i = 0; i < this.v.count; i++) if (this.v.key[i]) this.keys.push(i);
    this.seekTo(0);
  }

  /* ── clock ── */
  now() {
    return this.useAudioClock ? sharedCtx.currentTime : performance.now() / 1000;
  }
  get currentTime() {
    if (this.paused) return this.pos;
    return Math.max(0, Math.min(this.duration, this.anchorMedia + (this.now() - this.anchorClock)));
  }
  set currentTime(t) { this.seekTo(t); }

  /* ── transport ── */
  async play() {
    if (!this.paused) return;
    if (this.pos >= this.duration - 0.05) this.seekTo(0);
    this.useAudioClock = false;
    const ctx = this.a ? audioCtx() : null;
    if (ctx) {
      if (ctx.state !== "running") { try { await Promise.race([ctx.resume(), sleep(150)]); } catch {} }
      this.useAudioClock = ctx.state === "running";
    }
    this.anchorMedia = this.pos;
    this.anchorClock = this.now() + 0.05; // small lead so audio can be scheduled on time
    this.paused = false;
    if (this.useAudioClock) this.startAudio();
    this.dispatchEvent(new Event("play"));
  }
  pause() {
    if (this.paused) return;
    this.pos = this.currentTime;
    this.paused = true;
    this.stopAudio();
    this.dispatchEvent(new Event("pause"));
  }

  seekTo(t) {
    t = Math.max(0, Math.min(this.duration || 0, t || 0));
    const wasPlaying = !this.paused;
    if (wasPlaying) { this.stopAudio(); }
    this.pos = t;
    const gen = ++this.gen;
    for (const f of this.queue) f.close();
    this.queue = [];
    this.needFrame = true;
    try { this.decoder && this.decoder.state !== "closed" && this.decoder.close(); } catch {}
    this.decoder = new VideoDecoder({
      output: (f) => this.onFrame(f, gen),
      error: (e) => this.fail(e, gen),
    });
    this.decoder.configure(this.config);
    // Start from the last keyframe at or before t.
    const us = t * 1e6;
    let lo = 0, hi = this.keys.length - 1, k = 0;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (this.v.time[this.keys[m]] <= us + 1) { k = m; lo = m + 1; } else hi = m - 1;
    }
    this.next = this.keys[k] ?? 0;
    this.dropBefore = us - this.frameDur / 2;
    this.feedDone = false;
    this.feed(gen);
    if (wasPlaying) {
      this.anchorMedia = t;
      this.anchorClock = this.now() + 0.05;
      if (this.useAudioClock) this.startAudio();
    }
    this.dispatchEvent(new Event("timeupdate"));
  }

  /* ── decode ── */
  onFrame(f, gen) {
    if (gen !== this.gen) { f.close(); return; }
    const st = this.stats;
    st.out++;
    st.format = String(f.format);
    st.coded = `${f.codedWidth}x${f.codedHeight}`;
    st.outTimes.push(performance.now());
    if (st.outTimes.length > 60) st.outTimes.shift();
    if (f.timestamp < this.dropBefore) {
      // Pre-roll from the keyframe; keep only the newest as a stand-in.
      if (this.pending) this.pending.close();
      this.pending = f;
      return;
    }
    if (this.pending) { this.pending.close(); this.pending = null; }
    this.queue.push(f);
    if (this.queue.length > 1 && this.queue[this.queue.length - 2].timestamp > f.timestamp)
      this.queue.sort((a, b) => a.timestamp - b.timestamp);
  }

  async feed(gen) {
    const v = this.v;
    try {
      while (gen === this.gen && this.next < v.count) {
        if (this.queue.length >= MAX_QUEUE || this.decoder.decodeQueueSize > 3) { await sleep(5); continue; }
        const i = this.next++;
        this.stats.fed++;
        const data = await this.file.slice(v.offset[i], v.offset[i] + v.size[i]).arrayBuffer();
        if (gen !== this.gen) return;
        this.decoder.decode(new EncodedVideoChunk({
          type: v.key[i] ? "key" : "delta",
          timestamp: v.time[i],
          duration: v.dur[i],
          data,
        }));
      }
      if (gen === this.gen) {
        await this.decoder.flush();
        if (gen === this.gen && this.pending) {   // seek past the last frame
          this.queue.push(this.pending); this.pending = null;
        }
        if (gen === this.gen) this.feedDone = true;
      }
    } catch (e) {
      if (gen === this.gen) this.fail(e, gen);
    }
  }

  fail(e, gen) {
    if (gen !== this.gen) return;
    this.error = e;
    this.gen++;
    this.paused = true;
    this.stopAudio();
    this.dispatchEvent(new Event("error"));
  }

  /** Called every animation frame: returns the VideoFrame to show now. */
  frame() {
    const t = this.currentTime * 1e6;
    while (this.queue.length && (this.needFrame || this.queue[0].timestamp <= t + this.frameDur / 2)) {
      if (this.current) { this.current.close(); this.stats.skipped++; }
      this.current = this.queue.shift();
      this.needFrame = false;
      if (this.paused) break; // paused: show exactly the seek target
    }
    if (!this.paused) {
      if (this.currentTime >= this.duration - 0.001 && (this.feedDone || this.next >= this.v.count)) {
        this.pause();
        this.pos = this.duration;
        this.dispatchEvent(new Event("ended"));
      }
      const n = performance.now();
      if (n - this.lastTimeupdate > 250) { this.lastTimeupdate = n; this.dispatchEvent(new Event("timeupdate")); }
    }
    return this.current;
  }

  /* ── audio ── */
  startAudio() {
    const a = this.a, ctx = sharedCtx;
    if (!a || !ctx) return;
    const myGen = ++this.audioGen;
    const t0 = this.anchorMedia;
    let c = 0;
    while (c + 1 < a.chunks.length && a.chunks[c + 1].start <= t0) c++;
    const run = async () => {
      let first = true;
      while (myGen === this.audioGen && c < a.chunks.length) {
        const ch = a.chunks[c];
        const when = this.anchorClock + (ch.start - this.anchorMedia);
        if (when > ctx.currentTime + AUDIO_AHEAD) { await sleep(100); continue; }
        c++;
        if (!ch.bytes) continue;
        const bytes = await this.file.slice(ch.offset, ch.offset + ch.bytes).arrayBuffer();
        if (myGen !== this.audioGen) return;
        const skip = first ? Math.max(0, Math.floor((t0 - ch.start) * a.sampleRate)) : 0;
        first = false;
        const buf = pcmToBuffer(ctx, a, bytes, skip);
        if (!buf) continue;
        const start = this.anchorClock + (ch.start + skip / a.sampleRate - this.anchorMedia);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        const late = ctx.currentTime - start;
        if (late > 0) { if (late < buf.duration) src.start(0, late); }
        else src.start(start);
        this.sources.push(src);
        src.onended = () => { const k = this.sources.indexOf(src); if (k >= 0) this.sources.splice(k, 1); };
      }
    };
    run().catch(() => {});
  }
  stopAudio() {
    this.audioGen++;
    for (const s of this.sources) { try { s.stop(); } catch {} }
    this.sources = [];
  }

  destroy() {
    this.gen++;
    this.paused = true;
    this.stopAudio();
    try { this.decoder && this.decoder.state !== "closed" && this.decoder.close(); } catch {}
    for (const f of this.queue) f.close();
    this.queue = [];
    if (this.current) { this.current.close(); this.current = null; }
    if (this.pending) { this.pending.close(); this.pending = null; }
  }
}
