# JuPreview

Drag-and-drop footage preview in the browser. Built for one job: letting people
on locked-down Windows laptops play back Canon R5 C-Log3 footage (4K 10-bit
4:2:2 HEVC) that nothing on their machine can open — no installs, no uploads.

Everything runs locally in the visitor's browser. Files never leave their
machine; the site is just static files.

## What it does

- **Drop any clip** (or several — they queue). Normal files (8-bit H.264, or
  HEVC where the machine can decode it) play instantly, untouched.
- **C-Log HEVC 4:2:2 10-bit, fast path (Alpha 1.3):** on computers whose
  graphics chip can decode it (Intel Gen10+ in Chrome on Windows, Apple
  Silicon Macs), the clip plays **instantly** at full resolution — JuPreview
  reads the file straight off disk and hands it to the browser's WebCodecs
  decoder. No preparation, instant scrubbing, LPCM audio included. The clip
  shows an **instant** chip, and the build tag shows **HW ✓**.
- **Fallback path:** everywhere else, ffmpeg.wasm decodes the clip on the CPU
  in short segments (3 s, then 6 s each) that stream into the player, so the
  picture appears after the first few seconds instead of after the whole
  clip. ProRes drops work through the same path.
- **LOG | 709 toggle** — the 709 view uses Canon's official
  CinemaGamut/C-Log3 → BT.709 WideDR cube (shipped in `luts/`), so what you
  see matches the grade you'd start from. If that file is ever missing, a
  built-in mathematical transform (Canon's published math, verified against
  colour-science) takes over. **.cube** still loads any other LUT on top;
  click the ✕ name to return to the Canon default.
- **1.5× desqueeze** — one button (or **A**) stretches the image horizontally
  for anamorphic footage. Display-only: saved proxies stay as recorded.
  The factor is `ANAMORPHIC_FACTOR` at the top of `app.js` if you ever shoot
  1.33× or 2×.
- **Save proxy** downloads the 1080p H.264 file it made, so a colleague can
  keep a playable copy.
- Space = play/pause · L = toggle LUT · A = desqueeze.

## Deploy to GitHub Pages

1. Create a new repository (e.g. `jupreview`).
2. Push this folder to it **using Git or GitHub Desktop — not the website's
   "upload files" page**. `vendor/core/ffmpeg-core.wasm` is 32.7 MB and the
   web uploader rejects files over 25 MB; a normal `git push` has no such
   limit.

   ```
   git init
   git add .
   git commit -m "JuPreview"
   git branch -M main
   git remote add origin https://github.com/YOURNAME/jupreview.git
   git push -u origin main
   ```

3. Repo → **Settings → Pages** → Source: *Deploy from a branch* → `main` /
   `(root)` → Save. A minute later the app is live at
   `https://yourname.github.io/jupreview/`.

Notes:

- **First visit reloads the page once, automatically.** That's
  `coi-serviceworker.min.js` switching on cross-origin isolation so ffmpeg can
  use all CPU cores. After that one reload it's silent. If someone's browser
  blocks service workers entirely, the app still works — just slower
  (single-threaded), and the header will say so.
- Keep the empty `.nojekyll` file — it stops GitHub from running the site
  through Jekyll.
- Test on the live Pages URL. Opening `index.html` straight from disk won't
  work (module scripts and service workers need http/https).

## Honest performance expectations

**Fast path (HW ✓):** the GPU's video engine decodes 4:2:2 10-bit HEVC in
real time, so clips play as soon as they're dropped. This needs Chrome (Edge
only if the Microsoft *HEVC Video Extensions* are installed) and graphics
acceleration switched on.

**Fallback (HW ✗):** decoding is pure CPU. Expect **total prep time roughly
1–3× the clip length**, but playback starts once the first 3 seconds are
ready; if the decoder is slower than real time, playback pauses briefly at
segment joins while it catches up. Lowering `PREVIEW_HEIGHT` barely helps:
the 4K decode is over 90% of the work.

Debug switches: add `?nohw` to the URL to force the fallback path, or `?wc`
to push any WebCodecs-decodable file (e.g. H.264) through the fast path.

Very long single takes (~15 min+) can run the browser out of memory during
prep. If that bites, trim the clip, or drop `PREVIEW_HEIGHT` (top of
`app.js`) from `1080` to `720` — the error message in the app says the same.

## Tuning

- `PREVIEW_HEIGHT` in `app.js` — `720` by default (fallback path only).
- `FIRST_SEGMENT` / `SEGMENT` in `app.js` — fallback segment lengths.
- Proxy quality lives in the ffmpeg args in `app.js` (`-crf 24`,
  `ultrafast`). Lower CRF = nicer, slower.

## Layout

```
index.html                 UI
app.js                     app logic (clip queue, engine, WebGL LUT pipeline)
mp4demux.js                reads the MP4/MOV index straight from disk
hwplayer.js                fast path: WebCodecs decode + Web Audio LPCM playback
coi-serviceworker.min.js   enables multithreading on GitHub Pages
.nojekyll                  keeps GitHub Pages from mangling the site
luts/                      Canon's official WideDR cube (the default 709 view)
vendor/ffmpeg/             @ffmpeg/ffmpeg 0.12.15 (ESM)
vendor/core/               @ffmpeg/core-mt 0.12.10 (the actual decoder, 32.7 MB)
```
