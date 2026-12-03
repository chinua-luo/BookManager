#!/bin/bash
set -eu
case "${1:-}" in file|directory) export BOOKMANAGER_PROBE_KIND="$1";; *) echo 'usage: bash run.sh file|directory [before-open|during-drag|before-enter]' >&2; exit 2;; esac
case "${2:-before-open}" in before-open|during-drag|before-enter) export BOOKMANAGER_PROBE_MODE="${2:-before-open}";; *) echo 'invalid mode' >&2; exit 2;; esac
if [ "$#" -gt 2 ]; then echo 'too many arguments' >&2; exit 2; fi
probe_dir=$(cd "$(dirname "$0")" && pwd)
repo_dir=$(cd "$probe_dir/../.." && pwd)
runtime="$repo_dir/electron/runtime/darwin-arm64/BookManager.app"
test -f /usr/local/include/node/node_api.h || { echo 'node_api.h missing' >&2; exit 2; }
test -x "$runtime/Contents/MacOS/Electron" || { echo 'Electron runtime missing' >&2; exit 2; }
build_dir=$(mktemp -d /tmp/bookmanager-identity-build-XXXXXX)
app_copy="$build_dir/Probe.app"
rsync -a --exclude '/Contents/Resources/app' "$runtime/" "$app_copy/"
app_resources="$app_copy/Contents/Resources/app"
mkdir -p "$app_resources"
cp "$probe_dir/main.cjs" "$probe_dir/samples.cjs" "$probe_dir/worker.py" "$app_resources/"
printf '%s\n' '{"name":"bookmanager-source-identity-probe","version":"0.0.1","main":"main.cjs"}' > "$app_resources/package.json"
/usr/bin/clang -fobjc-arc -Wall -Wextra -Wno-unused-parameter -bundle -undefined dynamic_lookup -I/usr/local/include/node -framework Cocoa "$probe_dir/addon.m" -o "$app_resources/addon.node"
unset ELECTRON_RUN_AS_NODE
exec "$app_copy/Contents/MacOS/Electron"
