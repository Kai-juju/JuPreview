#!/usr/bin/env python3
"""Keep a released build at v/<version>/ for side-by-side tests.

    python3 tools/archive_build.py <git-commit> <version>

Copies that commit's page code and vendor/ffmpeg into v/<version>/ and points
the shared files (fonts, LUTs, decoder builds, service worker) at the site
root. The root service worker must stay in charge: its scope has to cover
vendor/, or the decoder's threads lose cross-origin isolation and never load.
Archived builds never reuse or save prepared previews, so a clip prepared in
the current build doesn't open instantly there.
"""
import os, subprocess, sys

ref, version = sys.argv[1], sys.argv[2]
out = os.path.join("v", version)
show = lambda path: subprocess.run(["git", "show", f"{ref}:{path}"], check=True, capture_output=True).stdout
files = ["index.html", "app.js", "mp4demux.js", "hwplayer.js", "splash-monitor.svg"]
files += subprocess.run(["git", "ls-tree", "--name-only", ref, "vendor/ffmpeg/"], check=True,
                        capture_output=True, text=True).stdout.split()
for f in files:
    os.makedirs(os.path.dirname(os.path.join(out, f)) or out, exist_ok=True)
    with open(os.path.join(out, f), "wb") as fh:
        fh.write(show(f))

def patch(path, pairs):
    p = os.path.join(out, path)
    s = open(p, encoding="utf-8").read()
    for a, b in pairs:
        if a not in s:
            sys.exit(f"{path}: expected text not found: {a!r}")
        s = s.replace(a, b)
    open(p, "w", encoding="utf-8").write(s)

patch("index.html", [
    ('<script src="coi-serviceworker.min.js">', '<script src="../../coi-serviceworker.min.js">'),
    ('url("fonts/', 'url("../../fonts/'),
])
patch("app.js", [
    ('const DEFAULT_LUT_URL = "luts/', 'const DEFAULT_LUT_URL = "../../luts/'),
    ('const CORE_NEXT = "vendor/core-next/", CORE_STOCK = "vendor/core/";',
     'const CORE_NEXT = "../../vendor/core-next/", CORE_STOCK = "../../vendor/core/";'),
    ('const NO_CACHE = new URLSearchParams(location.search).has("nocache");',
     "// Archived copy for side-by-side tests: never reuse or save prepared clips.\nconst NO_CACHE = true;"),
])
print("archived", ref, "as", out, f"({len(files)} files)")
