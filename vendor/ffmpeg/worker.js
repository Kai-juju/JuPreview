/// <reference no-default-lib="true" />
/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { CORE_URL, FFMessageType } from "./const.js";
import { ERROR_UNKNOWN_MESSAGE_TYPE, ERROR_NOT_LOADED, ERROR_IMPORT_FAILURE, } from "./errors.js";
let ffmpeg;
const load = async ({ coreURL: _coreURL, wasmURL: _wasmURL, workerURL: _workerURL, }) => {
    const first = !ffmpeg;
    try {
        if (!_coreURL)
            _coreURL = CORE_URL;
        // when web worker type is `classic`.
        importScripts(_coreURL);
    }
    catch {
        if (!_coreURL || _coreURL === CORE_URL)
            _coreURL = CORE_URL.replace('/umd/', '/esm/');
        // when web worker type is `module`.
        self.createFFmpegCore = (await import(
        /* @vite-ignore */ _coreURL)).default;
        if (!self.createFFmpegCore) {
            throw ERROR_IMPORT_FAILURE;
        }
    }
    const coreURL = _coreURL;
    const wasmURL = _wasmURL ? _wasmURL : _coreURL.replace(/.js$/g, ".wasm");
    const workerURL = _workerURL
        ? _workerURL
        : _coreURL.replace(/.js$/g, ".worker.js");
    ffmpeg = await self.createFFmpegCore({
        // Fix `Overload resolution failed.` when using multi-threaded ffmpeg-core.
        // Encoded wasmURL and workerURL in the URL as a hack to fix locateFile issue.
        mainScriptUrlOrBlob: `${coreURL}#${btoa(JSON.stringify({ wasmURL, workerURL }))}`,
    });
    ffmpeg.setLogger((data) => self.postMessage({ type: FFMessageType.LOG, data }));
    ffmpeg.setProgress((data) => self.postMessage({
        type: FFMessageType.PROGRESS,
        data,
    }));
    return first;
};
const exec = ({ args, timeout = -1 }) => {
    ffmpeg.setTimeout(timeout);
    ffmpeg.exec(...args);
    const ret = ffmpeg.ret;
    ffmpeg.reset();
    return ret;
};
const ffprobe = ({ args, timeout = -1 }) => {
    ffmpeg.setTimeout(timeout);
    ffmpeg.ffprobe(...args);
    const ret = ffmpeg.ret;
    ffmpeg.reset();
    return ret;
};
const writeFile = ({ path, data }) => {
    // JuPreview: the page names the bytes the next decode needs, so the
    // helpers start on them before ffmpeg asks (see prefetch).
    if (path === "/.jp-hint") {
        try {
            hint = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
        }
        catch (e) {
            hint = null;
        }
        for (const m of mounted)
            if (hint) {
                prefetch(m.st, m.file, Math.floor(hint.s / BLOCK), aheadOf(m.st) + 1);
                if (m.st.multi && hint.ne > hint.ns)
                    prefetch(m.st, m.file, Math.floor(hint.ns / BLOCK), Math.ceil(hint.ne / BLOCK) - Math.floor(hint.ns / BLOCK));
            }
        return true;
    }
    ffmpeg.FS.writeFile(path, data);
    return true;
};
const readFile = ({ path, encoding }) => ffmpeg.FS.readFile(path, { encoding });
// TODO: check if deletion works.
const deleteFile = ({ path }) => {
    ffmpeg.FS.unlink(path);
    return true;
};
const rename = ({ oldPath, newPath }) => {
    ffmpeg.FS.rename(oldPath, newPath);
    return true;
};
// TODO: check if creation works.
const createDir = ({ path }) => {
    ffmpeg.FS.mkdir(path);
    return true;
};
const listDir = ({ path }) => {
    const names = ffmpeg.FS.readdir(path);
    const nodes = [];
    for (const name of names) {
        const stat = ffmpeg.FS.stat(`${path}/${name}`);
        const isDir = ffmpeg.FS.isDir(stat.mode);
        nodes.push({ name, isDir });
    }
    return nodes;
};
// TODO: check if deletion works.
const deleteDir = ({ path }) => {
    ffmpeg.FS.rmdir(path);
    return true;
};
/* JuPreview: WORKERFS normally reads the dropped file in whatever small
 * pieces ffmpeg asks for (32 KB). On managed work laptops every read of a
 * dropped file costs a near-fixed delay, so that crawled at a few hundred
 * KB/s. Read 32 MB blocks instead and serve ffmpeg's small reads from memory.
 *
 * Helper workers read blocks ahead of the decoder and hand them over in
 * SharedArrayBuffers; the decoder only waits if reading has fallen behind.
 * On a fast disk one helper reads whole blocks one at a time. On a slow
 * source (a network share, where one read stream crawls at a few MB/s) each
 * block is split into pieces that several helpers read at once.
 *
 * Helpers read each piece as a stream (Blob.stream): on a network share that
 * came in 3-4x faster than a plain read (FileReaderSync / arrayBuffer) of the
 * same bytes. The decoder can use a piece's bytes as they arrive. */
const BLOCK = 32 * 1024 * 1024;
const KEEP = 5;            // finished blocks kept per file (block 0 = the index, always kept)
const SLOW = 8000;         // bytes per ms (8 MB/s): below this a source counts as slow
// Streamed reads time the first byte separately. A local disk can make every
// read wait ~2 s for its first byte and then deliver at hundreds of MB/s; a
// network share answers quickly but then trickles. Only the trickle is helped
// by reading several pieces at once, so that's what is measured.
const SLOW_FLOW = 40000;   // bytes per ms (40 MB/s) after the first byte
const F = 4;               // Int32 slots per piece: status, ms, bytes in, ms to first byte
self.__jpReads = 0;
let hint = null;           // {s, e}: bytes the next decode needs, from the page
const mounted = [];        // {st, file} of the mounted input
/* Some laptops wait ~1.8 s before every read's first byte even on their own
 * disk (Juju's: then 250-600 MB/s), so one 32 MB block at a time comes in
 * at only ~16 MB/s and the decoder waits. On such a source whole blocks are
 * read several at once, so the waits overlap. */
const LAT = 300;           // ms before the first byte that counts as such a source
const LAT_READS = 4;       // blocks read at once there
const aheadOf = (st) => (st.mode === "parts" ? 3 : st.lat ? LAT_READS : 2);   // blocks read ahead of the decoder
let helpers = null;        // started at load; [] = read directly
const inflight = [];       // [helper index, flag, slot] of pieces handed out
const simLoad = typeof SharedArrayBuffer !== "undefined" ? new SharedArrayBuffer(8) : null;   // ?slowread: reads moving data, reads waiting for their first byte
/* Lite reads: lite mode decodes only frames that others depend on, so on a
 * slow source the rest (half the bytes of a Canon R5 clip) isn't read. Gaps
 * of disposable frames at least this big are skipped; ffmpeg is served a
 * filler NAL unit in their place, which the decoder ignores. */
const HOLE = 256 * 1024;
const LITE_CONC = 4;       // small lite pieces each helper streams at once
// Lite pieces are kept small and alike: reads at once share the line, so a
// big piece among small ones would arrive last although it is needed first.
const LITE_PART = 1024 * 1024;
self.__jpSkipped = 0;
const helperCode = `
const r = new FileReaderSync();
postMessage("ready");
const queue = [];
let active = 0;
// Each piece says how many pieces this helper may stream at once: 1 for
// big pieces, more for the many small ones of lite reads (see request).
onmessage = ({ data }) => { queue.push(data); pump(); };
function pump() {
  while (queue.length && active < (queue[0].conc || 1)) {
    active++;
    one(queue.shift()).finally(() => { active--; pump(); });
  }
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
// Stream a piece into the shared buffer and publish how many bytes are in,
// so the decoder can start before the end.
async function one({ file, start, end, sab, off, flag, i, sim, plain, simLoad }) {
  const f = new Int32Array(flag), s = ${F} * i, dst = new Uint8Array(sab, off, end - start);
  const t0 = performance.now();
  let ok = 1, have = 0;
  try {
    if (!plain && file.stream) {
      const rd = file.slice(start, end).stream().getReader();
      // Test switch ?slowread=ms,MBps[,capMBps[,waits]]: behave like a slow
      // source, where all reads at once share capMBps and only that many
      // reads can wait for their first byte at the same time (the school
      // share: ~8; others queue behind them).
      const load = sim && simLoad ? new Int32Array(simLoad) : null;
      let due = t0 + (sim ? sim[0] : 0), counted = false;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        const n = Math.min(value.byteLength, dst.length - have);
        if (sim) {
          if (load && !counted) {   // waiting for the first byte uses no bandwidth
            if (sim[3]) {
              for (;;) {
                const w = Atomics.load(load, 1);
                if (w < sim[3] && Atomics.compareExchange(load, 1, w, w + 1) === w) break;
                await sleep(10);
              }
              await sleep(sim[0]);
              Atomics.sub(load, 1, 1);
              due = performance.now();
            }
            const left = due - performance.now();
            if (left > 0) await sleep(left);
            Atomics.add(load, 0, 1);
            counted = true;
          }
          const rate = Math.min(sim[1], sim[2] && load ? sim[2] / Math.max(1, Atomics.load(load, 0)) : Infinity);
          due += n / (rate * 1000);
          const left = due - performance.now();
          if (left > 0) await sleep(left);
        }
        if (!have) f[s + 3] = Math.round(performance.now() - t0);
        dst.set(n === value.byteLength ? value : value.subarray(0, n), have);
        have += n;
        Atomics.store(f, s + 2, have);
        Atomics.notify(f, s + 2);
      }
      if (counted) Atomics.sub(load, 0, 1);
      if (have !== dst.length) throw new Error("short read");
    }
    else {
      dst.set(new Uint8Array(r.readAsArrayBuffer(file.slice(start, end))));
      if (sim) {
        const due = t0 + sim[0] + (end - start) / (sim[1] * 1000) - performance.now();
        if (due > 0) await sleep(due);
      }
      have = end - start;
      f[s + 3] = -1;   // first byte not measured
    }
  }
  catch (e) { ok = 2; }
  f[s + 1] = Math.round(performance.now() - t0);
  Atomics.store(f, s + 2, have);
  Atomics.store(f, s, ok);
  Atomics.notify(f, s);
  Atomics.notify(f, s + 2);
}`;
/* Start the helpers while this worker's event loop is free (at load): once
 * ffmpeg is running, this thread is blocked and a new worker couldn't start. */
const startHelpers = async (n) => {
    if (typeof SharedArrayBuffer === "undefined" || !self.crossOriginIsolated) {
        helpers = [];
        return;
    }
    const url = URL.createObjectURL(new Blob([helperCode], { type: "text/javascript" }));
    const one = () => new Promise((resolve) => {
        try {
            const w = new Worker(url);
            const t = setTimeout(() => resolve(null), 5000);
            w.onmessage = () => { clearTimeout(t); resolve(w); };
            w.onerror = () => { clearTimeout(t); resolve(null); };
        }
        catch (e) {
            resolve(null);
        }
    });
    helpers = (await Promise.all(Array.from({ length: Math.max(1, n) }, one))).filter(Boolean);
};
const note = (message) => self.postMessage({ type: FFMessageType.LOG, data: { type: "jp", message } });
/* The helper with the fewest pieces still waiting. */
const pickHelper = (n) => {
    const busy = new Array(n).fill(0);
    for (let j = inflight.length - 1; j >= 0; j--) {
        const [h, f, slot] = inflight[j];
        if (h >= n || Atomics.load(f, slot) !== 0)
            inflight.splice(j, 1);
        else
            busy[h]++;
    }
    let best = 0;
    for (let h = 1; h < n; h++)
        if (busy[h] < busy[best])
            best = h;
    return best;
};
const syncReader = new FileReaderSync();
/* Hand piece i of block b to the least busy of the first n helpers. */
const send = (st, file, b, i, n) => {
    const p = b.parts[i], h = pickHelper(n);
    inflight.push([h, b.flag, F * i]);
    helpers[h].postMessage({ file, start: p.s, end: p.e, sab: b.sab, off: p.s - b.start, flag: b.flag.buffer, i,
        sim: st.sim, simLoad, plain: st.plain, conc: b.conc });
};
/* Split [from, end) into ranges to read, [s, e, null], and holes of
 * disposable frames, [s, e, [[offset, size], ...]]. skip: sorted
 * [offset, size, offset, size, ...] of disposable frames. */
const needed = (skip, from, end) => {
    const out = [];
    let pos = from, lo = 0, hi = skip.length / 2;
    while (lo < hi) {   // first frame ending after `from`
        const mid = (lo + hi) >> 1;
        if (skip[2 * mid] + skip[2 * mid + 1] <= from)
            lo = mid + 1;
        else
            hi = mid;
    }
    for (let j = lo; j < skip.length / 2 && skip[2 * j] < end;) {
        // A run of disposable frames with nothing to read between them.
        const hs = Math.max(from, skip[2 * j]), samples = [];
        let he = hs;
        while (j < skip.length / 2 && skip[2 * j] <= he && skip[2 * j] < end) {
            samples.push([skip[2 * j], skip[2 * j + 1]]);
            he = Math.min(end, Math.max(he, skip[2 * j] + skip[2 * j + 1]));
            j++;
        }
        if (he - hs < HOLE)
            continue;   // too small to be worth a separate read
        if (hs > pos)
            out.push([pos, hs, null]);
        out.push([hs, he, samples]);
        pos = he;
    }
    if (pos < end)
        out.push([pos, end, null]);
    return out;
};
/* Write filler over the disposable frames of a hole: each becomes one
 * filler-data NAL unit (type 38) of the same size, which decoders ignore. */
const fillHole = (b, p) => {
    for (const [o, size] of p.hole) {
        const lo = Math.max(o, p.s), hi = Math.min(o + size, p.e);
        const d = b.data, base = b.start;
        d.fill(0xff, lo - base, hi - base);
        const head = [(size - 4) >>> 24, ((size - 4) >>> 16) & 255, ((size - 4) >>> 8) & 255, (size - 4) & 255, 0x4c, 0x01];
        for (let q = 0; q < 6; q++)
            if (o + q >= lo && o + q < hi)
                d[o + q - base] = head[q];
        if (o + size - 1 >= lo && o + size - 1 < hi)
            d[o + size - 1 - base] = 0x80;
    }
};
/* Block k as pieces. seed: bytes of block 0 the page already read.
 * now: the decoder needs it now (not read-ahead), so any idle helper takes
 * it rather than queueing it behind blocks read ahead (ffmpeg jumps to the
 * end of files that keep their index there). */
const request = (st, file, k, seed, now) => {
    const start = k * BLOCK, end = Math.min(file.size, start + BLOCK);
    // Count as recently used, so blocks read ahead aren't dropped before use.
    const b = { k, start, end, used: ++st.tick, parts: [], data: null, flag: null };
    if (seed && seed.byteLength >= end - start) {
        b.data = seed.subarray(0, end - start);
        b.parts.push({ s: start, e: end, ok: true });
        return b;
    }
    let from = start;
    if (seed && seed.byteLength) {
        b.parts.push({ s: start, e: start + seed.byteLength, ok: true });
        from = start + seed.byteLength;
    }
    const n = Math.min(st.mode === "parts" || now ? Infinity : st.lat ? LAT_READS : 1, helpers ? helpers.length : 0);
    const step = st.mode === "parts" ? st.part : BLOCK;
    // Lite reads: leave out runs of disposable frames (holes) and read the
    // rest in pieces of up to `step`.
    const lite = st.mode === "parts" && st.skip && hint && hint.lite && n > 1;
    const wanted = lite ? needed(st.skip, from, end) : [[from, end, null]];
    for (const [s0, e0, samples] of wanted) {
        if (samples)
            b.parts.push({ s: s0, e: e0, ok: false, hole: samples });
        else
            for (let s = s0, size = lite ? Math.min(step, LITE_PART) : step; s < e0; s += size)
                b.parts.push({ s, e: Math.min(e0, s + size), ok: false });
    }
    b.conc = lite ? LITE_CONC : 1;
    if (n) {
        b.sab = new SharedArrayBuffer(end - start);
        b.data = new Uint8Array(b.sab);
        b.flag = new Int32Array(new SharedArrayBuffer(4 * F * b.parts.length));
        b.parts.forEach((p, i) => {
            if (!p.ok && !p.hole)
                send(st, file, b, i, n);
        });
    }
    else
        b.data = new Uint8Array(end - start);
    if (seed && seed.byteLength)
        b.data.set(seed);
    return b;
};
/* Wait until the piece of block b that holds `position` has that byte in.
 * Returns how far the block's data is good from there (the piece's end once
 * it is whole, else as many bytes as have arrived). */
const ready = (st, b, file, position) => {
    const i = b.parts.findIndex((p) => position >= p.s && position < p.e);
    const p = b.parts[i];
    if (p.ok && p.filler && !(hint && hint.lite)) {
        // A lite decode was served filler here; a full-rate decode needs the
        // real frames, so read them now.
        p.ok = false;
        p.filler = false;
        if (b.flag && helpers && helpers.length)
            send(st, file, b, i, helpers.length);
    }
    if (p.ok)
        return p.e;
    if (p.hole) {
        if (hint && hint.lite) {
            // Lite decode: these frames are never decoded, so serve filler.
            fillHole(b, p);
            p.ok = true;
            p.filler = true;
            self.__jpSkipped += p.e - p.s;
            note(`[jp-skip] ${p.e - p.s}`);
            return p.e;
        }
        // Full frame rate after all: read the frames that were left out.
        p.hole = null;
        if (b.flag && helpers && helpers.length)
            send(st, file, b, i, helpers.length);
    }
    const t0 = performance.now();
    if (b.flag && helpers && helpers.length) {
        const f = b.flag, s = F * i, need = position - p.s;
        // Pieces queue behind others on a slow source, so allow a while;
        // if a helper never answers, stop using them and read directly.
        for (;;) {
            if (Atomics.load(f, s) !== 0)
                break;
            const have = Atomics.load(f, s + 2);
            if (have > need) {
                p.wait = (p.wait || 0) + performance.now() - t0;
                return p.s + have;
            }
            if (Atomics.wait(f, s + 2, have, 120000) === "timed-out") {
                note("[jp-note] read-ahead helpers stopped answering, reading directly");
                helpers = [];
                break;
            }
        }
        if (Atomics.load(f, s) === 1)
            p.ok = true;
    }
    let readMs, ttfb = -1;
    if (p.ok) {
        readMs = b.flag[F * i + 1];
        ttfb = b.flag[F * i + 3];
    }
    else {
        b.data.set(new Uint8Array(syncReader.readAsArrayBuffer(file.slice(p.s, p.e))), p.s - b.start);
        readMs = Math.round(performance.now() - t0);
        p.ok = true;
    }
    self.__jpReads++;
    // Report each read so the page's ?diag panel can show read speed and
    // how long the decoder actually sat waiting for it.
    const bytes = p.e - p.s, waited = Math.round((p.wait || 0) + performance.now() - t0);
    note(`[jp-read] ${bytes} ${readMs} ${waited} ${ttfb}`);
    // A whole block that came in slowly: read the rest in pieces, several at
    // once. Judge streamed reads by their pace after the first byte.
    if (st.mode === "auto" && !st.lat && ttfb >= LAT && helpers && helpers.length > 1) {
        st.lat = true;
        note(`[jp-mode] lat ${Math.min(LAT_READS, helpers.length)} ${ttfb}`);
    }
    if (st.mode === "auto" && bytes >= BLOCK / 2 && helpers && helpers.length > 1) {
        const flow = ttfb >= 0 ? bytes / Math.max(readMs - ttfb, 1) : bytes / Math.max(readMs, 1);
        if (flow < (ttfb >= 0 ? SLOW_FLOW : SLOW)) {
            st.mode = "parts";
            note(`[jp-mode] parts ${helpers.length} ${st.part} ${(flow / 1000).toFixed(1)}`);
        }
    }
    return p.e;
};
/* Queue blocks from..from+count-1 that aren't read or being read yet. */
/* With several engines, the segment after this one goes to another engine,
 * so each reads only its own segment's blocks and those of the one the page
 * expects it to do next (hint.ns-hint.ne), not straight on. */
const wanted = (st, j) => !st.multi || !hint || hint.e <= hint.s || j * BLOCK < hint.e ||
    (hint.ne > hint.ns && j * BLOCK < hint.ne && (j + 1) * BLOCK > hint.ns);
const prefetch = (st, file, from, count) => {
    for (let j = from; j < from + count && j * BLOCK < file.size; j++) {
        if (!wanted(st, j))
            break;
        if (!st.cache.has(j))
            st.cache.set(j, request(st, file, j));
    }
};
/* Every piece of b is in (or failed), so dropping it wastes no read. */
const settled = (b) => b.parts.every((q, i) => q.ok || q.hole || (b.flag && Atomics.load(b.flag, F * i) !== 0));
const blockRead = (fs) => {
    if (fs.__jpBlocks)
        return;
    fs.__jpBlocks = true;
    fs.stream_ops.read = (stream, buffer, offset, length, position) => {
        const node = stream.node, file = node.contents, size = file.size;
        if (position >= size)
            return 0;
        const st = node.__jp || (node.__jp = { mode: "big", part: BLOCK, sim: null, cache: new Map(), tick: 0 });
        const cache = st.cache;
        const k = Math.floor(position / BLOCK);
        let b = cache.get(k);
        if (!b)
            cache.set(k, b = request(st, file, k, null, true));
        const good = ready(st, b, file, position);
        b.used = ++st.tick;
        // Queue the next blocks so they are read while this one is decoded.
        // Each segment's decode starts by reading the index and the first
        // frames of the file, then seeks to the segment: those reads should
        // fetch the segment's blocks, not the ones after the file's start.
        const ahead = aheadOf(st);
        if (stream.__jpEnd !== position)
            stream.__jpRun = position;
        if (hint && position < hint.s)
            prefetch(st, file, Math.floor(hint.s / BLOCK), ahead + 1);
        else if (hint || position - stream.__jpRun >= 1048576)
            prefetch(st, file, k + 1, ahead);
        // Drop the least recently used finished blocks (never block 0 or
        // ones still being read).
        while (cache.size > KEEP + ahead + 1) {
            let old = null;
            for (const x of cache.values())
                if (x.k !== 0 && x.k !== k && settled(x) && (!old || x.used < old.used))
                    old = x;
            if (!old)
                break;
            cache.delete(old.k);
        }
        const n = Math.min(length, good - position);
        buffer.set(b.data.subarray(position - b.start, position - b.start + n), offset);
        stream.__jpEnd = position + n;
        return n;
    };
};
const mount = ({ fsType, options, mountPoint }) => {
    const str = fsType;
    const fs = ffmpeg.FS.filesystems[str];
    if (!fs)
        return false;
    const head = options && options.jpHead;
    const how = (options && options.jpRead) || {};
    if (options) {
        delete options.jpHead;
        delete options.jpRead;
    }
    if (str === "WORKERFS")
        blockRead(fs);
    ffmpeg.FS.mount(fs, options, mountPoint);
    if (str === "WORKERFS" && options.files) {
        for (const file of options.files) {
            try {
                const node = ffmpeg.FS.lookupPath(mountPoint + "/" + file.name).node;
                // Pieces only pay off with several helpers reading at once.
                const many = helpers && helpers.length > 1;
                const mode = many && (how.mode === "parts" || how.mode === "auto") ? how.mode : "big";
                const st = node.__jp = { mode, part: how.part || 8 * 1024 * 1024, sim: how.sim || null, plain: !!how.plain,
                    skip: how.skip && how.skip.length ? how.skip : null, cache: new Map(), tick: 0,
                    lat: mode === "auto" && how.lat >= LAT, multi: !!how.multi };
                mounted.push({ st, file });
                if (mode === "parts")
                    note(`[jp-mode] parts ${helpers ? helpers.length : 0} ${st.part}`);
                if (st.lat)
                    note(`[jp-mode] lat ${Math.min(LAT_READS, helpers.length)} ${Math.round(how.lat)}`);
                // The first segment's mode, until the page sends its range.
                if (!hint && how.lite)
                    hint = { s: 0, e: 0, lite: true };
                // Seed block 0 with the bytes the page already read.
                if (head && options.files.length === 1 && head.byteLength <= Math.min(file.size, BLOCK))
                    st.cache.set(0, request(st, file, 0, new Uint8Array(head), true));
            }
            catch (e) { }
        }
    }
    return true;
};
const unmount = ({ mountPoint }) => {
    mounted.length = 0;
    hint = null;
    ffmpeg.FS.unmount(mountPoint);
    return true;
};
self.onmessage = async ({ data: { id, type, data: _data }, }) => {
    const trans = [];
    let data;
    try {
        if (type !== FFMessageType.LOAD && !ffmpeg)
            throw ERROR_NOT_LOADED; // eslint-disable-line
        switch (type) {
            case FFMessageType.LOAD:
                data = await load(_data);
                if (helpers === null)
                    await startHelpers(_data && _data.jpReaders || 1);
                break;
            case FFMessageType.EXEC:
                data = exec(_data);
                break;
            case FFMessageType.FFPROBE:
                data = ffprobe(_data);
                break;
            case FFMessageType.WRITE_FILE:
                data = writeFile(_data);
                break;
            case FFMessageType.READ_FILE:
                data = readFile(_data);
                break;
            case FFMessageType.DELETE_FILE:
                data = deleteFile(_data);
                break;
            case FFMessageType.RENAME:
                data = rename(_data);
                break;
            case FFMessageType.CREATE_DIR:
                data = createDir(_data);
                break;
            case FFMessageType.LIST_DIR:
                data = listDir(_data);
                break;
            case FFMessageType.DELETE_DIR:
                data = deleteDir(_data);
                break;
            case FFMessageType.MOUNT:
                data = mount(_data);
                break;
            case FFMessageType.UNMOUNT:
                data = unmount(_data);
                break;
            default:
                throw ERROR_UNKNOWN_MESSAGE_TYPE;
        }
    }
    catch (e) {
        self.postMessage({
            id,
            type: FFMessageType.ERROR,
            data: e.toString(),
        });
        return;
    }
    if (data instanceof Uint8Array) {
        trans.push(data.buffer);
    }
    self.postMessage({ id, type, data }, trans);
};
