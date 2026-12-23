#!/usr/bin/env bash
# Put together what the container is built from: web/, the few files it shares with the main
# app (shared-files.txt), and the Dockerfile at the top. Nothing else goes in.
#   scripts/context.sh <new empty folder>
set -euo pipefail
out="${1:?usage: context.sh <folder>}"
web="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(dirname "$web")"
mkdir -p "$out/web/src" "$out/web/scripts"
[ -z "$(find "$out" -type f)" ] || { echo "$out is not empty" >&2; exit 1; }
cp -R "$web/src/." "$out/web/src/"
cp "$web/package.json" "$web/pnpm-lock.yaml" "$web/pnpm-workspace.yaml" "$out/web/"
cp "$web/scripts/build.mjs" "$out/web/scripts/"
cp "$web/Dockerfile" "$out/Dockerfile"
while read -r file; do
  mkdir -p "$out/$(dirname "$file")"
  cp "$repo/$file" "$out/$file"
done < "$web/shared-files.txt"
