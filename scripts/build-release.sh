#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
VERSION="$(git -C "$ROOT" show "$COMMIT:package.json" | sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' | head -n 1)"
[[ -n "$VERSION" ]] || { echo 'Could not read package version.' >&2; exit 1; }
OUTPUT_DIR="${ROOT}/dist"
OUTPUT="${OUTPUT_DIR}/strckro-${VERSION}.tar.gz"
CHECKSUM="${OUTPUT}.sha256"
mkdir -p "$OUTPUT_DIR"
rm -f -- "$OUTPUT" "$CHECKSUM"

git -C "$ROOT" archive --format=tar.gz --output="$OUTPUT" "$COMMIT"
(cd "$OUTPUT_DIR" && sha256sum --binary "$(basename "$OUTPUT")" > "$(basename "$CHECKSUM")")
printf 'Created %s\nChecksum %s\n' "$OUTPUT" "$CHECKSUM"
