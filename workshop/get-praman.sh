#!/usr/bin/env bash
# Fetches Praman at one exact commit, builds it and installs its browser.
set -euo pipefail
pin=81732f25006af7377011c0875567f3965fd055fe
git init -q "$1" && cd "$1"
git remote add origin https://github.com/ifelse-codes/praman
git fetch -q --depth 1 origin "$pin" && git checkout -q FETCH_HEAD
test "$(git rev-parse HEAD)" = "$pin"
npm ci --no-audit --no-fund
npm run build
# Praman records the exact browser it uses and needs the full one, not only the headless shell.
npx playwright install --with-deps chromium
# Films are encoded to MP4 with ffmpeg, which GitHub's Ubuntu image does not include. Only on Linux runners.
if ! command -v ffmpeg >/dev/null && command -v apt-get >/dev/null; then sudo apt-get install -y -qq --no-install-recommends ffmpeg >/dev/null; fi
ffmpeg -version >/dev/null 2>&1 && echo "ffmpeg ready" || echo "ffmpeg missing: films will be skipped"
