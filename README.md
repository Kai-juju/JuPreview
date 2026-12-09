# JuPreview

Drag-and-drop footage preview in the browser. Built for one job: letting people
on locked-down Windows laptops play back Canon R5 C-Log3 footage (4K 10-bit
4:2:2 HEVC) that nothing on their machine can open — no installs, no uploads.

Everything runs locally in the visitor's browser. Files never leave their
machine; the site is just static files.

## What it does

- **Drop any clip** (or several — they queue). Normal files (8-bit H.264, or
  HEVC where the machine can decode it) play instantly, untouched. Since
  Alpha 1.4.4 this includes Canon HEVC 4:2:2 wherever the browser's own
  player can decode it (Chrome on recent Intel laptops): the browser's media
  pipeline reads the file far more efficiently than page code can.
- **C-Log HEVC 4:2:2 10-bit, fast path (Alpha 1.3):** when the browser's own
  player can't take the clip but the computer's
  graphics chip can decode it (Intel Gen10+ in Chrome on Windows, Apple
  Silicon Macs), the clip plays **instantly** at full resolution — JuPreview
  reads the file straight off disk and hands it to the browser's WebCodecs
  decoder. No preparation, instant scrubbing, LPCM audio included. The clip
  shows an **Instant** chip, and the header's **GPU decode** chip reads
  **HEVC 422** (it reads **Off** where the fast path isn't available).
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
  for anamorphic footage. Display-only.
  The factor is `ANAMORPHIC_FACTOR` at the top of `app.js` if you ever shoot
  1.33× or 2×.
- Space = play/pause · L = toggle LUT · A = desqueeze.

## Look (Alpha 1.4)

Amber phosphor interface in the same palette as JuMeter (`#ffb020` bright,
`#a8740f` dim, `#593d08` faint, `#0b0906` tube black), Silkscreen pixel font,
scan lines over the interface only (never over the picture). Header chips show
the engine threads, browser graphics acceleration (**Accel**) and GPU decode
state for the machine you're on. If acceleration is off (WebGL is missing or
running on a software renderer such as SwiftShader or Microsoft Basic Render
Driver), a notice tells the user how to turn it on in Chrome or Edge.

A short load screen (a dark room lit only by a pixel CRT that switches on)
plays once per browser session. Click or press any key to skip it. The scene
is `splash-monitor.svg`; the timing lives in the small script at the bottom of
`index.html`.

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

- `PREVIEW_HEIGHT` in `app.js` — `540` by default (fallback path only).
- CPU path speed (Alpha 1.5): decode uses up to 12 threads (it scales almost
  linearly), the first segment is 2 s, and **lite mode** decodes only I and P
  frames (about 8 fps, ~20-45% less work). Lite is used for the first segment
  and stays on while the machine can't keep up at full frame rate. `?full`
  turns lite off.
- `FIRST_SEGMENT` / `SEGMENT` in `app.js` — fallback segment lengths.
- Troubleshooting switches: `?diag` shows a live panel (decoded fps, upload
  time, frame format, whether the browser can play the file itself);
  `?fast` tries the WebCodecs fast path before the browser's own player.
  `?cpu` forces the CPU decoder even where the browser or GPU could play the
  file, to test the slow path on a capable laptop.
  `?newcore` uses the slim custom decoder build in `vendor/core-next` (see
  `tools/core-build/README.md`).
  `?engines=2` (up to 4) runs several decoders side by side on consecutive
  segments; default 1, since it delays the first picture.
- Streamed clips don't start playing until enough is prepared to play through
  without stopping ("Buffering · plays in ~Ns"). If playback catches up with
  preparation anyway, it pauses and resumes the same way. `?diag` has a
  "cpu detail" block: engine timings, buffer, stalls, disk read speed and
  per-segment speed.
- File reads (Alpha 1.5.4): some Windows laptops pay ~2 s per read of a
  dropped file. The decoder reads 32 MB blocks, and a helper thread reads the
  next two blocks while the current one decodes. Opening a clip reads the
  first/last 2 MB once. Where the browser has no HEVC decoder at all, the
  native-player probe is skipped. `?diag&readtest` times reads at several
  sizes (since 1.6.3, as soon as a clip is dropped).
- Alpha 1.5.5: the custom build (`vendor/core-next`) is the default for
  HEVC/H.264 clips with AAC/PCM audio (what R5/FX5 cameras record); other
  files, and any clip the custom build fails on, use the stock build.
  `?oldcore` forces stock, `?newcore` forces custom. The first 32 MB read
  when a clip is opened is handed to the decoder instead of read again.
- Alpha 1.6: lite mode on the custom build decodes each frame's independent
  slices in parallel (`-thread_type slice`; R5 frames are 8 slices). Lite is
  a chain of I and P frames, so frame threads mostly wait; slice threads gave
  1.8x natively and ~1.4x in the browser on 4 cores, bit-identical output.
  `?noslice` turns it off. Autoplay also waits until the prepared lead covers
  the time the next segment takes. Tried and dropped (no gain): mimalloc,
  hand-written wasm SIMD for 10-bit motion compensation (clang already
  vectorises the C), LTO.
- Alpha 1.6.1: `-skip_loop_filter all` on every CPU decode. R5 clips barely
  use deblocking (output is bit-identical), but with slice threads the
  frame-wide filter pass still cost ~10-20%. `?deblock` keeps the filter.
  Checked and not worth changing: output size (360p vs 540p) and scaler
  (neighbor vs fast_bilinear) made no measurable difference; scale + encode
  is ~13% of the time. HEVC has no `lowres` mode in FFmpeg.
- Alpha 1.6.2: segments are 1 s, then 3 s, then 6 s, so the first picture
  and playback start sooner (39.5 s R5 clip on a 4-core VM: first picture
  3.8 s -> 1.2 s, playing 7.0 s -> 3.2 s). `?first=` / `?ramp=` override the
  first two lengths. Finished CPU previews are saved in the browser's private
  storage (OPFS, up to 1 GB, least recently used dropped first), keyed by
  file name, size and modified date; opening the same clip again is instant.
  `?nocache` turns that off. `?diag` shows when the preview starts playing
  and whether it came from the cache.
- Alpha 1.6.3: clips on a network share. A File Explorer copy from the
  server ran at 15-20 MB/s, but the browser reading one piece at a time got
  ~3 MB/s, so a 20 s clip took 160 s. When the start of the file comes in
  slower than 8 MB/s (or a whole block does), the decoder reads 8 MB pieces,
  8 at once, and starts on each piece as soon as it arrives. On a simulated
  3 MB/s-per-read share, a 39.5 s R5 clip played after 7 s and was ready in
  27 s (one read at a time: 104 s / 142 s). Fast disks keep whole 32 MB
  blocks one at a time (output and timing unchanged). Before each segment,
  the page tells the readers which bytes it needs (from the clip's index), so
  they fetch those first instead of the blocks after the file's start, which
  every segment re-reads for its header. The start of the file is read as a
  stream, so the index is parsed as soon as it arrives. Switches:
  `?readers=1` one read at a time, `?readers=N` (2-16) always N pieces at
  once, `?part=MB` piece size, `?slowread=ms,MBps` makes every read behave
  like a slow source (testing). `?readtest` now runs as soon as a clip is
  dropped and compares one read with 4 and 8 at once. The **Clear cache**
  button (Clip info) deletes saved previews and prepares the selected clip
  again from the start, to time it twice; Windows may still hold the file in
  memory, so a second run can read faster than the first.
- Alpha 1.6.4: on the server share, 1.6.3 cut a 20 s clip from 145 s to
  ~60 s, but its reads still trickled (8 at once, ~1.4 MB/s each), while the
  opening read, done as a stream, came in at 8.7-13.9 MB/s. Helpers now read
  each piece as a stream (`Blob.stream`) instead of in one go
  (FileReaderSync), and the decoder uses a piece's bytes as they arrive. A
  source counts as slow by its pace after the first byte (under 40 MB/s), so
  a laptop disk that waits ~2 s per read and then delivers fast keeps whole
  blocks one at a time. `?diag` shows the first-byte wait and the pace after
  it; `?readtest` compares plain and streamed reads; `?plainread` reads
  pieces in one go (diagnosis only). The diag panel no longer covers the
  Clear cache button on short windows.
- Alpha 1.6.5: 1.6.4 halved the decoder's wait on the share but the total
  stayed ~57 s for a 20 s clip: the browser pulls ~10 MB/s from the share
  however it reads (one stream, or 8 at once), and these clips are ~20 MB/s.
  Lite mode never decodes frames nothing depends on, and in R5 files those
  are half the bytes (marked in the file's `sdtp` box; B frames and leading
  frames, 8 of every 12). On a slow source they are no longer read: the
  decoder is served a filler NAL unit (type 38) of the same size in their
  place, which it ignores. Runs of skippable frames under 256 KB are read
  anyway; the rest is read in pieces of up to 1 MB, up to 32 at once, so the
  waits for each read's first byte overlap. If a segment runs at full frame
  rate after all, the real frames are read before use. Output is
  bit-identical. On a simulated share with the same limits (first byte
  ~1.9 s, ~5 MB/s total for an 84 Mbps clip), a 39.5 s clip was ready in 52 s
  instead of 93 s, first picture 11 s instead of 18 s. `?noskip` reads every
  frame (diagnosis); `?slowread=ms,MBps,capMBps` adds a shared cap to the
  simulation; `?readtest` adds 32 small reads at once. `?diag` shows how
  much was not read.
- Alpha 1.6.6: 1.6.5 made the share slower (22.6 s clip: plays 93 s
  instead of 44 s, all ready 93 s instead of 59 s). Skipping frames splits
  the file into ~1 MB pieces, so it made 420 reads instead of 49, and on the
  share every read waits ~2 s before its first byte with only about 8 of
  those waits overlapping (first-byte average went from 2.2 s to 4.1 s).
  Chrome opens the file again for every read, even for one `Blob` built from
  several slices, so the gaps can't be joined into fewer reads. Skipping is
  now off unless `?skip` is given; reading is the same as in 1.6.4. 1.6.5
  stays at `v/1.6.5/`. `?slowread=ms,MBps,capMBps,waits` now also limits
  how many reads wait for their first byte at once (the share: ~8); with
  `?slowread=1250,5.4,16.5,8` the simulation reproduces 1.6.5 being slower,
  and 4 MB or 16 MB pieces or 12 reads at once don't change the total.
- Alpha 1.6.7: on Juju's laptop every read waits ~1.8 s for its first byte
  even from its own disk (then 250-600 MB/s), so reading one 32 MB block at
  a time gave only ~16 MB/s and the decoder waited 7.9 s of a 30 s run.
  When the first read waits 300 ms or more, whole blocks are now read up to
  4 at once and 4 blocks ahead. With `?engines=2` each decoder reads only its
  own segment and the one it will likely do next, and the 8 file readers are
  shared between the decoders. Simulated laptop disk
  (`?slowread=1800,250`, 39.5 s clip): all ready 24.4 s instead of 29.6 s,
  decoder wait 0 s instead of 6.0 s, identical output. Network-share and
  fast-disk runs are unchanged. 1.6.6 stays at `v/1.6.6/`.
- Alpha 1.6.8: two decoders by default on machines with 12 or more threads
  (and 8 GB+), for clips on a fast disk. Lite mode keeps only about 8
  threads busy, because an R5 frame is 8 slices, so a second decoder works
  on the next segment with the rest. Juju's 16-thread laptop, 22.6 s clip
  from the desktop, 1.6.7: plays after 10.0 s with one decoder, 5.2 s with
  two (all ready ~16 s either way). Clips from a slow source (the network
  share) keep one decoder: reading is the limit there, and two decoders
  read ~25% more because blocks at segment edges are read by both. The
  second decoder loads alongside the first segment instead of delaying it.
  `?engines=1` keeps one decoder; `?engines=N` still forces N. 1.6.7 stays
  at `v/1.6.7/`.
- Archived builds for side-by-side tests live under `v/` (for example
  `v/1.6.2/`) and show their own version in the corner. Make one with
  `python3 tools/archive_build.py <commit> <version>`. Each keeps its own
  page code and `vendor/ffmpeg`, and shares the fonts, LUTs, decoder builds
  and service worker at the site root. Archived builds never reuse or save
  prepared previews, so a clip prepared in the current build doesn't open
  instantly there.
- Proxy quality lives in the ffmpeg args in `app.js` (`-crf 24`,
  `ultrafast`). Lower CRF = nicer, slower.

## Layout

```
index.html                 UI and load screen
splash-monitor.svg         load screen artwork
fonts/                     Silkscreen pixel font (SIL Open Font License, see OFL.txt)
app.js                     app logic (clip queue, engine, WebGL LUT pipeline)
mp4demux.js                reads the MP4/MOV index straight from disk
hwplayer.js                fast path: WebCodecs decode + Web Audio LPCM playback
coi-serviceworker.min.js   enables multithreading on GitHub Pages
.nojekyll                  keeps GitHub Pages from mangling the site
luts/                      Canon's official WideDR cube (the default 709 view)
vendor/ffmpeg/             @ffmpeg/ffmpeg 0.12.15 (ESM)
vendor/core/               @ffmpeg/core-mt 0.12.10 (the actual decoder, 32.7 MB)
vendor/core-next/          custom slim core: FFmpeg master + wasm SIMD, R5/FX formats (7 MB)
tools/core-build/          how vendor/core-next is built
```
