/* Minimal MP4 / MOV reader for JuPreview's fast (hardware) path.
 *
 * Reads only the box headers and the `moov` index of a local File, using
 * File.slice — the media data itself is never loaded up front, so a multi-GB
 * clip costs a few hundred KB of reads to open. Returns the sample tables the
 * WebCodecs player needs to fetch and decode frames on demand.
 */

const td = new TextDecoder("latin1");
const fourcc = (dv, o) => td.decode(new Uint8Array(dv.buffer, dv.byteOffset + o, 4));

/* On some laptops every read of a dropped file costs ~2 s regardless of size,
 * so the start of the file is read once as a whole 32 MB block (the index for
 * camera files, plus the first seconds of picture, which the CPU decoder is
 * handed instead of reading it again), and the last 2 MB once for files with
 * the index at the end. Small header reads are served from those.
 *
 * The start is read as a stream, so the index (the first few hundred KB of a
 * camera file) can be parsed as soon as it arrives. On a slow source (a
 * network share) the decoder takes over before the 32 MB is in and reads the
 * rest several pieces at once; see takeHead. */
const HEAD = 32 * 1024 * 1024, TAIL = 2 * 1024 * 1024;
// A slow source is one that trickles once it has started: local disks on
// some laptops wait ~2 s for the first byte of every read, then deliver fast;
// a network share starts quickly and then gives ~10 MB/s per read stream.
const SLOW_FLOW = 40000;   // bytes per ms (40 MB/s) after the first byte
const heads = new Map(), tails = new WeakMap();   // heads: a few most recent files only
let readSim = null;  // test switch ?slowread=ms,MBps: make reads behave like a slow source
export function setReadSim(sim) { readSim = sim; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function startHead(file) {
  const size = Math.min(file.size, HEAD);
  const h = { size, buf: new Uint8Array(size), have: 0, done: false, cancelled: false, reader: null,
    t0: performance.now(), tFirst: 0, firstBytes: 0, tEnd: 0, waiters: [] };
  const wake = () => { const w = h.waiters; h.waiters = []; for (const f of w) f(); };
  h.run = (async () => {
    try {
      const reader = h.reader = file.slice(0, size).stream().getReader();
      while (!h.cancelled) {
        const { done, value } = await reader.read();
        if (done || h.cancelled) break;
        const n = Math.min(value.byteLength, size - h.have);
        if (readSim) {
          const due = h.t0 + readSim[0] + (h.have + n) / (readSim[1] * 1000);
          if (due > performance.now()) await sleep(due - performance.now());
        }
        if (!h.tFirst) { h.tFirst = performance.now(); h.firstBytes = n; }
        h.buf.set(n === value.byteLength ? value : value.subarray(0, n), h.have);
        h.have += n;
        wake();
      }
    } catch { /* unreadable: readers fall back to a direct read */ }
    h.done = true;
    h.tEnd = performance.now();
    demuxReads.n++; demuxReads.ms += h.tEnd - h.t0;
    wake();
  })();
  return h;
}
function cancelHead(h) {
  h.cancelled = true;
  try { if (h.reader) h.reader.cancel(); } catch {}
}
const until = (h, end) => new Promise((resolve) => {
  const check = () => (h.have >= end || h.done ? resolve() : h.waiters.push(check));
  check();
});
/* The start of the file, for the CPU decoder, and how fast it came in. If it
 * is still arriving at a good pace, wait for the rest; on a slow source stop
 * here and hand over what has arrived (the decoder reads the rest itself,
 * several pieces at once). slow: the source reads slower than 8 MB/s. */
export async function takeHead(file) {
  const h = heads.get(file);
  if (!h) return null;
  heads.delete(file);
  // Pace after the first byte, in bytes per ms.
  const flow = (now) => (h.have - h.firstBytes) / Math.max(1, now - h.tFirst);
  let slow = false;
  while (!h.done) {
    const now = performance.now();
    if (h.tFirst && now - h.tFirst > 250 && flow(now) < SLOW_FLOW) {
      slow = true;
      // More than 1.5 s still to come at this pace: let the decoder read the rest, several pieces at once.
      if ((h.size - h.have) / Math.max(flow(now), 1) > 1500) { cancelHead(h); break; }
    }
    await Promise.race([h.run, sleep(50)]);
  }
  const end = h.done && !h.cancelled ? h.tEnd : performance.now();
  const rate = h.have / Math.max(1, end - h.t0);   // bytes per ms, first byte wait included
  const complete = h.have === h.size;
  if (complete && h.tFirst && h.have - h.firstBytes >= 4 * 1024 * 1024) slow = flow(end) < SLOW_FLOW;
  return { data: complete ? h.buf.buffer : h.buf.slice(0, h.have).buffer, complete, bytes: h.have,
    ms: end - h.t0, rate, firstByte: h.tFirst ? h.tFirst - h.t0 : -1, flow: h.tFirst ? flow(end) : 0,
    slow: !complete || slow };
}
/* Forget what was read from a file, so it is read again from scratch. */
export function forgetFile(file) {
  const h = heads.get(file);
  if (h) cancelHead(h);
  heads.delete(file);
  tails.delete(file);
}
export const demuxReads = { n: 0, ms: 0 };
async function rawRead(file, start, end) {
  const t0 = performance.now();
  const buf = await file.slice(start, end).arrayBuffer();
  if (readSim) await sleep(readSim[0] + (end - start) / (readSim[1] * 1000) - (performance.now() - t0));
  demuxReads.n++; demuxReads.ms += performance.now() - t0;
  return buf;
}
async function readRange(file, start, len) {
  if (start + len <= HEAD) {
    let h = heads.get(file);
    if (!h) {
      heads.set(file, h = startHead(file));
      for (const [k, old] of heads) if (heads.size > 3) { cancelHead(old); heads.delete(k); }   // cap memory
    }
    await until(h, start + len);
    if (start + len <= h.have) return new DataView(h.buf.buffer, start, len);
  }
  // Index at the end (re-wrapped files): read the last 2 MB once as well.
  const tailStart = Math.max(0, file.size - TAIL);
  if (start >= tailStart && start + len <= file.size) {
    let tail = tails.get(file);
    if (!tail) tails.set(file, tail = rawRead(file, tailStart, file.size));
    return new DataView(await tail, start - tailStart, len);
  }
  return new DataView(await rawRead(file, start, start + len));
}

/* Walk sibling boxes inside dv[start, end). Yields {type, start, size, hdr}. */
function* boxes(dv, start = 0, end = dv.byteLength) {
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = fourcc(dv, p + 4);
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; }
    else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) return;
    yield { type, start: p, size, hdr, body: p + hdr, end: p + size };
    p += size;
  }
}
const child = (dv, box, type) => {
  for (const b of boxes(dv, box.body, box.end)) if (b.type === type) return b;
  return null;
};
const path = (dv, box, ...types) => {
  let b = box;
  for (const t of types) { b = b && child(dv, b, t); }
  return b;
};

/* Locate moov at the top level (start or end of file) without reading mdat. */
async function findMoov(file) {
  let p = 0;
  while (p + 8 <= file.size) {
    const h = await readRange(file, p, 16);
    let size = h.getUint32(0);
    const type = fourcc(h, 4);
    if (size === 1) size = Number(h.getBigUint64(8));
    else if (size === 0) size = file.size - p;
    if (size < 8) break;
    if (type === "moov") {
      if (size > 256 * 1024 * 1024) throw new Error("index too large");
      return readRange(file, p, size);
    }
    if (type === "moof") throw new Error("fragmented MP4 not supported");
    p += size;
  }
  throw new Error("no moov");
}

/* ── codec strings ───────────────────────────────────── */
function hex(n) { return n.toString(16).toUpperCase(); }

function hevcCodec(entry, dv, b) {
  const o = b.body;
  const b1 = dv.getUint8(o + 1);
  const space = b1 >> 6, tier = (b1 >> 5) & 1, profile = b1 & 31;
  let compat = dv.getUint32(o + 2), rev = 0;
  for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
  rev >>>= 0;
  const cons = [];
  for (let i = 0; i < 6; i++) cons.push(dv.getUint8(o + 6 + i));
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  const level = dv.getUint8(o + 12);
  let s = `${entry}.${["", "A", "B", "C"][space]}${profile}.${hex(rev)}.${tier ? "H" : "L"}${level}`;
  for (const c of cons) s += "." + hex(c);
  const chroma = ["4:0:0", "4:2:0", "4:2:2", "4:4:4"][dv.getUint8(o + 16) & 3];
  const bitDepth = (dv.getUint8(o + 17) & 7) + 8;
  return { codec: s, profile, chroma, bitDepth };
}
function avcCodec(entry, dv, b) {
  const o = b.body;
  const h2 = (n) => n.toString(16).padStart(2, "0").toUpperCase();
  return { codec: `${entry}.${h2(dv.getUint8(o + 1))}${h2(dv.getUint8(o + 2))}${h2(dv.getUint8(o + 3))}`, profile: dv.getUint8(o + 1) };
}
function vp9Codec(dv, b) {
  const o = b.body + 4; // FullBox
  const p2 = (n) => String(n).padStart(2, "0");
  return { codec: `vp09.${p2(dv.getUint8(o))}.${p2(dv.getUint8(o + 1))}.${p2(dv.getUint8(o + 2) >> 4)}`, profile: dv.getUint8(o) };
}

/* ── sample tables ───────────────────────────────────── */
function readStts(dv, b) {
  const n = dv.getUint32(b.body + 4), out = [];
  for (let i = 0; i < n; i++) out.push([dv.getUint32(b.body + 8 + i * 8), dv.getUint32(b.body + 12 + i * 8)]);
  return out;
}
function readStsc(dv, b) {
  const n = dv.getUint32(b.body + 4), out = [];
  for (let i = 0; i < n; i++) {
    const o = b.body + 8 + i * 12;
    out.push([dv.getUint32(o), dv.getUint32(o + 4)]); // firstChunk (1-based), samplesPerChunk
  }
  return out;
}
function readChunkOffsets(dv, stbl) {
  const co = child(dv, stbl, "stco"), co64 = child(dv, stbl, "co64");
  const out = [];
  if (co) {
    const n = dv.getUint32(co.body + 4);
    for (let i = 0; i < n; i++) out.push(dv.getUint32(co.body + 8 + i * 4));
  } else if (co64) {
    const n = dv.getUint32(co64.body + 4);
    for (let i = 0; i < n; i++) out.push(Number(dv.getBigUint64(co64.body + 8 + i * 8)));
  }
  return out;
}
/* Expand stsc into per-chunk sample counts. */
function samplesPerChunk(stsc, nChunks) {
  const out = new Array(nChunks);
  for (let i = 0; i < stsc.length; i++) {
    const first = stsc[i][0] - 1;
    const last = i + 1 < stsc.length ? stsc[i + 1][0] - 1 : nChunks;
    for (let c = first; c < last && c < nChunks; c++) out[c] = stsc[i][1];
  }
  return out;
}

function parseVideoTrack(dv, stbl, timescale, entryBox) {
  const entry = entryBox.type;
  const vbox = { body: entryBox.body + 78, end: entryBox.end };
  let cfg = null, description = null;
  const hvcC = child(dv, vbox, "hvcC"), avcC = child(dv, vbox, "avcC"), vpcC = child(dv, vbox, "vpcC");
  if ((entry === "hvc1" || entry === "hev1") && hvcC) {
    cfg = hevcCodec(entry, dv, hvcC);
    description = new Uint8Array(dv.buffer.slice(dv.byteOffset + hvcC.body, dv.byteOffset + hvcC.end));
    cfg.family = "hevc";
  } else if ((entry === "avc1" || entry === "avc3") && avcC) {
    cfg = avcCodec(entry, dv, avcC);
    description = new Uint8Array(dv.buffer.slice(dv.byteOffset + avcC.body, dv.byteOffset + avcC.end));
    cfg.family = "avc";
  } else if (entry === "vp09" && vpcC) {
    cfg = vp9Codec(dv, vpcC);
    cfg.family = "vp9";
  } else {
    return { family: entry, unsupported: true };
  }
  const width = dv.getUint16(entryBox.body + 24), height = dv.getUint16(entryBox.body + 26);

  // sizes
  const stsz = child(dv, stbl, "stsz");
  const fixed = dv.getUint32(stsz.body + 4), count = dv.getUint32(stsz.body + 8);
  const size = new Uint32Array(count);
  for (let i = 0; i < count; i++) size[i] = fixed || dv.getUint32(stsz.body + 12 + i * 4);
  // offsets
  const chunks = readChunkOffsets(dv, stbl);
  const spc = samplesPerChunk(readStsc(dv, child(dv, stbl, "stsc")), chunks.length);
  const offset = new Float64Array(count);
  let s = 0;
  for (let c = 0; c < chunks.length && s < count; c++) {
    let p = chunks[c];
    for (let k = 0; k < spc[c] && s < count; k++, s++) { offset[s] = p; p += size[s]; }
  }
  // decode times
  const dts = new Float64Array(count), dur = new Float64Array(count);
  s = 0; let t = 0;
  for (const [n, d] of readStts(dv, child(dv, stbl, "stts"))) {
    for (let k = 0; k < n && s < count; k++, s++) { dts[s] = t; dur[s] = d; t += d; }
  }
  // composition offsets
  const cts = Float64Array.from(dts);
  const ctts = child(dv, stbl, "ctts");
  if (ctts) {
    const v = dv.getUint8(ctts.body), n = dv.getUint32(ctts.body + 4);
    s = 0;
    for (let i = 0; i < n; i++) {
      const c = dv.getUint32(ctts.body + 8 + i * 8);
      const off = v === 1 ? dv.getInt32(ctts.body + 12 + i * 8) : dv.getUint32(ctts.body + 12 + i * 8);
      for (let k = 0; k < c && s < count; k++, s++) cts[s] += off;
    }
  }
  // keyframes
  const key = new Uint8Array(count);
  const stss = child(dv, stbl, "stss");
  if (stss) {
    const n = dv.getUint32(stss.body + 4);
    for (let i = 0; i < n; i++) { const k = dv.getUint32(stss.body + 8 + i * 4) - 1; if (k < count) key[k] = 1; }
  } else key.fill(1);

  // Frames no other frame depends on ('sdtp', which Canon cameras write):
  // lite mode never decodes them, so on a slow source they needn't be read.
  let disposable = null;
  const sdtp = child(dv, stbl, "sdtp");
  if (sdtp && sdtp.end - sdtp.body - 4 >= count) {
    disposable = new Uint8Array(count);
    for (let i = 0; i < count; i++) disposable[i] = ((dv.getUint8(sdtp.body + 4 + i) >> 2) & 3) === 2 ? 1 : 0;
  }

  // Normalise to microseconds, first presented frame at 0.
  let minCts = Infinity;
  for (let i = 0; i < count; i++) minCts = Math.min(minCts, cts[i]);
  const us = 1e6 / timescale;
  const time = new Float64Array(count), durUs = new Float64Array(count);
  for (let i = 0; i < count; i++) { time[i] = (cts[i] - minCts) * us; durUs[i] = dur[i] * us; }

  return {
    ...cfg, description, width, height, count, size, offset, time, dur: durUs, key, disposable,
    duration: (t * us),
  };
}

const PCM_ENTRIES = new Set(["sowt", "twos", "lpcm", "ipcm", "fpcm", "in24", "in32", "fl32", "fl64", "raw "]);

function parseAudioTrack(dv, stbl, timescale, entryBox) {
  const entry = entryBox.type;
  if (!PCM_ENTRIES.has(entry)) return { family: entry, unsupported: true };
  const o = entryBox.body;
  const version = dv.getUint16(o + 8);
  let channels = dv.getUint16(o + 16);
  let bits = dv.getUint16(o + 18);
  let sampleRate = dv.getUint32(o + 24) / 65536;
  let float = false, bigEndian = true, signed = true, kidsAt = o + 28;

  const iso = entry === "ipcm" || entry === "fpcm";
  if (version === 1 && !iso) kidsAt = o + 44;
  if (version === 2) {
    sampleRate = dv.getFloat64(o + 32);
    channels = dv.getUint32(o + 40);
    bits = dv.getUint32(o + 48);
    const flags = dv.getUint32(o + 52);
    float = !!(flags & 1); bigEndian = !!(flags & 2); signed = !!(flags & 4);
    kidsAt = o + 64;
  }
  const kids = { body: kidsAt, end: entryBox.end };
  switch (entry) {
    case "sowt": bigEndian = false; break;
    case "twos": bigEndian = true; signed = bits !== 8; break;
    case "in24": bits = 24; break;
    case "in32": bits = 32; break;
    case "fl32": bits = 32; float = true; break;
    case "fl64": bits = 64; float = true; break;
    case "raw ": bits = 8; signed = false; break;
    case "ipcm": case "fpcm": {
      const pcmC = child(dv, kids, "pcmC");
      if (pcmC) { bigEndian = !(dv.getUint8(pcmC.body + 4) & 1); bits = dv.getUint8(pcmC.body + 5); }
      float = entry === "fpcm";
      const srat = child(dv, kids, "srat");
      if (srat) sampleRate = dv.getUint32(srat.body + 4);
      break;
    }
  }
  // QuickTime may carry endianness in wave/enda.
  const wave = child(dv, kids, "wave");
  const enda = wave && child(dv, wave, "enda");
  if (enda && (entry === "in24" || entry === "in32" || entry === "fl32" || entry === "fl64"))
    bigEndian = dv.getUint16(enda.body) === 0;
  if (!sampleRate) sampleRate = timescale;

  const bytesPerFrame = channels * (bits / 8);
  const chunks = readChunkOffsets(dv, stbl);
  const spc = samplesPerChunk(readStsc(dv, child(dv, stbl, "stsc")), chunks.length);
  // One "sample" is one PCM frame in both ISO and QuickTime conventions.
  const list = [];
  let frame = 0;
  for (let c = 0; c < chunks.length; c++) {
    const n = spc[c] || 0;
    list.push({ offset: chunks[c], frames: n, bytes: n * bytesPerFrame, start: frame / sampleRate });
    frame += n;
  }
  return {
    family: "pcm", channels, bits, sampleRate, float, bigEndian, signed, bytesPerFrame,
    chunks: list, duration: frame / sampleRate,
  };
}

export async function demux(file) {
  const dv = await findMoov(file);
  const moov = { body: 8, end: dv.byteLength };
  let video = null, audio = null;
  for (const trak of boxes(dv, moov.body, moov.end)) {
    if (trak.type !== "trak") continue;
    const mdia = child(dv, trak, "mdia");
    const hdlr = mdia && child(dv, mdia, "hdlr");
    const mdhd = mdia && child(dv, mdia, "mdhd");
    const stbl = mdia && path(dv, mdia, "minf", "stbl");
    if (!hdlr || !mdhd || !stbl) continue;
    const kind = fourcc(dv, hdlr.body + 8);
    const timescale = dv.getUint8(mdhd.body) === 1 ? dv.getUint32(mdhd.body + 20) : dv.getUint32(mdhd.body + 12);
    const stsd = child(dv, stbl, "stsd");
    const entryBox = stsd && [...boxes(dv, stsd.body + 8, stsd.end)][0];
    if (!entryBox) continue;
    if (kind === "vide" && !video) video = parseVideoTrack(dv, stbl, timescale, entryBox);
    else if (kind === "soun" && !audio) audio = parseAudioTrack(dv, stbl, timescale, entryBox);
  }
  if (!video) throw new Error("no video track");
  return { video, audio, duration: video.duration / 1e6 || 0 };
}
