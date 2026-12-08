# Custom decoder core (vendor/core-next)

JuPreview's slow-path decoder is ffmpeg.wasm. The stock `@ffmpeg/core-mt`
0.12.10 is FFmpeg 5.1 (2022), built with Emscripten 3.1.40 and every codec
under the sun (32 MB). This folder rebuilds it slimmer and faster:

- **FFmpeg master** (Dec 2026), which has hand-written WebAssembly SIMD for
  the HEVC decoder (`libavcodec/wasm/hevc`), built with **Emscripten 7.0.3**.
- **Only R5 / FX formats**: HEVC and H.264 decode (incl. 4:2:2 10-bit),
  MOV/MP4 in, AAC and PCM audio (16/24/32-bit, float); x264 + AAC encode and
  fragmented MP4 out for the streamed preview. 7 MB instead of 32 MB.
- Same JavaScript API as `@ffmpeg/core-mt` 0.12, so `vendor/ffmpeg` and
  `app.js` are unchanged. `ffmpeg-wasm.patch` is the small glue that lets the
  ffmpeg command run repeatedly inside one page (same idea as ffmpeg.wasm's
  own fork of `fftools`).

Measured on Juju's R5 clip (4096x2160 HEVC 4:2:2 10-bit), 4-core test VM:

| | stock core | core-next |
|---|---|---|
| Bare decode, 4 threads | 15.2 fps | 24.0 fps |
| 4 s preview segment, full frame rate | 7.8 s | 5.3 s |
| 4 s preview segment, lite (I+P) | 6.0 s | 3.8 s |
| 10 s clip end to end in JuPreview | 17.2 s | 10.5 s |

Use it with `?newcore` until it becomes the default. Rebuild with
`bash tools/core-build/build.sh /tmp/corebuild`.

Licence: FFmpeg built with `--enable-gpl` and x264 (GPL v2+), as the stock
core is. Sources: github.com/FFmpeg/FFmpeg, github.com/ffmpegwasm/x264.
