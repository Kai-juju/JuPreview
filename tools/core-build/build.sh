#!/bin/bash
# Rebuilds vendor/core-next (JuPreview's slim ffmpeg.wasm core).
# Needs: git, python3, pkg-config, ~3 GB disk. Takes ~15 minutes on 4 cores.
#   bash tools/core-build/build.sh /tmp/corebuild
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
W=${1:-/tmp/corebuild}; mkdir -p $W; cd $W
P=$W/prefix

# Toolchain: Emscripten 7.0.3
[ -d emsdk ] || git clone --depth 1 https://github.com/emscripten-core/emsdk.git
(cd emsdk && ./emsdk install 7.0.3 && ./emsdk activate 7.0.3)
source emsdk/emsdk_env.sh
CF="-O3 -msimd128 -pthread"

# x264 (ffmpegwasm fork, plain C, threads on)
[ -d x264 ] || { git clone https://github.com/ffmpegwasm/x264.git && git -C x264 checkout 33cac6b77d5b9259c552156013a817ab23119612; }
(cd x264 && emconfigure ./configure --prefix=$P --host=x86-gnu --enable-static --disable-cli --disable-asm --extra-cflags="$CF" && emmake make install-lib-static -j)

# FFmpeg (master with WebAssembly SIMD for HEVC), R5 / FX formats only
[ -d ffmpeg ] || { git clone https://github.com/FFmpeg/FFmpeg.git ffmpeg && git -C ffmpeg checkout 2b5f17425f8ab0b5672526491bf1d5a6801d37f0; }
cd ffmpeg
git checkout -- fftools/ffmpeg.c && patch -p1 < $HERE/ffmpeg-wasm.patch
export EM_PKG_CONFIG_PATH=$P/lib/pkgconfig
emconfigure ./configure --prefix=$P --target-os=none --enable-cross-compile --arch=wasm32 \
  --disable-doc --disable-debug --disable-stripping --disable-autodetect --disable-runtime-cpudetect \
  --enable-gpl --enable-libx264 --disable-ffplay --disable-ffprobe --enable-ffmpeg --disable-avdevice \
  --disable-everything \
  --enable-decoder=hevc,h264,aac,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_f64be,pcm_s8,pcm_u8 \
  --enable-encoder=libx264,aac --enable-demuxer=mov --enable-muxer=mp4,mov --enable-parser=hevc,h264,aac --enable-protocol=file \
  --enable-filter=scale,format,aformat,aresample,null,anull,trim,atrim,setpts,asetpts,transpose,hflip,vflip,crop,buffer,abuffer,buffersink,abuffersink \
  --nm=emnm --ar=emar --ranlib=emranlib --cc=emcc --cxx=em++ --dep-cc=emcc \
  --pkg-config=pkg-config --pkg-config-flags=--static \
  --extra-cflags="$CF -I$P/include" --extra-ldflags="-pthread -L$P/lib"
emmake make -j

# Link the ffmpeg.wasm core (same JS API as @ffmpeg/core-mt 0.12)
mkdir -p $W/out
emcc $CF fftools/*.o fftools/*/*.o \
  libavfilter/libavfilter.a libavformat/libavformat.a libavcodec/libavcodec.a libswscale/libswscale.a libswresample/libswresample.a libavutil/libavutil.a \
  -L$P/lib -lx264 \
  -sENVIRONMENT=worker -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createFFmpegCore \
  -sSTACK_SIZE=5MB -sINITIAL_MEMORY=1024MB -sALLOW_MEMORY_GROWTH -sMAXIMUM_MEMORY=4GB -sPTHREAD_POOL_SIZE=40 \
  -sEXPORTED_FUNCTIONS=_ffmpeg,_abort,_malloc -sEXPORTED_RUNTIME_METHODS=FS,setValue,getValue,UTF8ToString,lengthBytesUTF8,stringToUTF8 \
  -lworkerfs.js --pre-js $HERE/bind.js --post-js $HERE/post.js -o $W/out/ffmpeg-core.js
echo "Built: $W/out (copy ffmpeg-core.js and ffmpeg-core.wasm into vendor/core-next/)"
