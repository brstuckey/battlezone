#!/usr/bin/env bash
#
# Build dist/ai-battle-zone.zip — a distributable snapshot of the repo.
# Zips exactly the git-tracked files (so .gitignore is respected) under
# an ai-battle-zone/ prefix.
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

OUT="dist/ai-battle-zone.zip"
mkdir -p dist
rm -f "$OUT"

python3 - "$OUT" <<'PYEOF'
import subprocess, sys, zipfile

out = sys.argv[1]
files = subprocess.check_output(["git", "ls-files"]).decode().splitlines()
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for f in files:
        z.write(f, "ai-battle-zone/" + f)
PYEOF

echo "Wrote $OUT ($(du -h "$OUT" | cut -f1), $(python3 -c "import zipfile,sys;print(len(zipfile.ZipFile(sys.argv[1]).namelist()))" "$OUT") files)"