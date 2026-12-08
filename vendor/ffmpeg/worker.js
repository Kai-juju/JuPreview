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
 * KB/s. Read 32 MB blocks instead and serve ffmpeg's small reads from memory. */
const BLOCK = 32 * 1024 * 1024;
const AHEAD = 2;      // blocks read ahead of the decoder
const KEEP = 5;       // blocks kept per file (block 0 = the index, always kept)
self.__jpReads = 0;
/* JuPreview: big-block reads, done ahead of time by a helper thread.
 * WORKERFS reads 32 KB at a time, and on some Windows laptops every read of a
 * dropped file costs ~2 s however small it is, so reads go in 32 MB blocks.
 * A helper worker reads the next blocks while ffmpeg decodes the current one,
 * handing them over in SharedArrayBuffers; the decoder only waits if the disk
 * has fallen behind. Falls back to plain synchronous reads without SAB. */
let helper = null;
const helperCode = `
const r = new FileReaderSync();
postMessage("ready");
onmessage = ({ data: { file, start, end, sab, flag } }) => {
  const t0 = performance.now();
  let ok = 1;
  try { new Uint8Array(sab).set(new Uint8Array(r.readAsArrayBuffer(file.slice(start, end)))); }
  catch (e) { ok = 2; }
  const f = new Int32Array(flag);
  f[1] = Math.round(performance.now() - t0);
  Atomics.store(f, 0, ok);
  Atomics.notify(f, 0);
};`;
/* Start the helper while this worker's event loop is free (at load): once
 * ffmpeg is running, this thread is blocked and a new worker couldn't start. */
const startHelper = () => new Promise((resolve) => {
    try {
        if (typeof SharedArrayBuffer === "undefined" || !self.crossOriginIsolated)
            throw 0;
        const w = new Worker(URL.createObjectURL(new Blob([helperCode], { type: "text/javascript" })));
        const t = setTimeout(() => { helper = false; resolve(); }, 5000);
        w.onmessage = () => { clearTimeout(t); helper = w; resolve(); };
        w.onerror = () => { clearTimeout(t); helper = false; resolve(); };
    }
    catch (e) {
        helper = false;
        resolve();
    }
});
const getHelper = () => helper || false;
const syncReader = new FileReaderSync();
const blockRead = (fs) => {
    if (fs.__jpBlocks)
        return;
    fs.__jpBlocks = true;
    const request = (file, k) => {
        const start = k * BLOCK, end = Math.min(file.size, start + BLOCK);
        const b = { k, start, end, used: 0 };
        const h = getHelper();
        if (h) {
            b.sab = new SharedArrayBuffer(end - start);
            b.flag = new SharedArrayBuffer(8);
            h.postMessage({ file, start, end, sab: b.sab, flag: b.flag });
        }
        return b;
    };
    const ready = (b, file) => {
        if (b.data)
            return b.data;
        const t0 = performance.now();
        let readMs;
        if (b.sab) {
            const f = new Int32Array(b.flag);
            // A single read should never take 30 s; if the helper thread
            // never answers, stop using it and read directly.
            if (Atomics.wait(f, 0, 0, 30000) === "timed-out" || Atomics.load(f, 0) !== 1) {
                self.postMessage({ type: FFMessageType.LOG, data: { type: "jp", message: "[jp-note] read-ahead helper failed, reading directly" } });
                helper = false;
                b.sab = null;
            }
            else {
                b.data = new Uint8Array(b.sab);
                readMs = f[1];
            }
        }
        if (!b.data) {
            b.data = new Uint8Array(syncReader.readAsArrayBuffer(file.slice(b.start, b.end)));
            readMs = Math.round(performance.now() - t0);
        }
        self.__jpReads++;
        // Report each block so the page's ?diag panel can show disk speed and
        // how long the decoder actually sat waiting for it.
        self.postMessage({ type: FFMessageType.LOG, data: { type: "jp", message: `[jp-read] ${b.end - b.start} ${readMs} ${Math.round(performance.now() - t0)}` } });
        return b.data;
    };
    fs.stream_ops.read = (stream, buffer, offset, length, position) => {
        const node = stream.node, file = node.contents, size = file.size;
        if (position >= size)
            return 0;
        const cache = node.__jpCache || (node.__jpCache = new Map());
        const k = Math.floor(position / BLOCK);
        let b = cache.get(k);
        if (!b)
            cache.set(k, b = request(file, k));
        const data = ready(b, file);
        b.used = ++node.__jpTick || (node.__jpTick = 1);
        // Queue the next blocks so they are read while this one is decoded.
        for (let j = k + 1; j <= k + AHEAD && j * BLOCK < size; j++)
            if (!cache.has(j))
                cache.set(j, request(file, j));
        // Drop the least recently used finished blocks (never block 0 or
        // ones still being read ahead).
        while (cache.size > KEEP + AHEAD) {
            let old = null;
            for (const x of cache.values())
                if (x.k !== 0 && x.data && x.k !== k && (!old || x.used < old.used))
                    old = x;
            if (!old)
                break;
            cache.delete(old.k);
        }
        const n = Math.min(length, b.end - position);
        buffer.set(data.subarray(position - b.start, position - b.start + n), offset);
        return n;
    };
};
const mount = ({ fsType, options, mountPoint }) => {
    const str = fsType;
    const fs = ffmpeg.FS.filesystems[str];
    if (!fs)
        return false;
    const head = options && options.jpHead;
    if (head)
        delete options.jpHead;
    if (str === "WORKERFS")
        blockRead(fs);
    ffmpeg.FS.mount(fs, options, mountPoint);
    // JuPreview: seed block 0 with the bytes the page already read.
    if (head && str === "WORKERFS" && options.files && options.files.length === 1) {
        try {
            const file = options.files[0];
            const node = ffmpeg.FS.lookupPath(mountPoint + "/" + file.name).node;
            const end = Math.min(file.size, BLOCK);
            if (head.byteLength === end)
                node.__jpCache = new Map([[0, { k: 0, start: 0, end, used: 0, data: new Uint8Array(head) }]]);
        }
        catch (e) { }
    }
    return true;
};
const unmount = ({ mountPoint }) => {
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
                if (helper === null)
                    await startHelper();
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
