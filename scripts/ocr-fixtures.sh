#!/usr/bin/env bash
# Writes <out>/<id>.tsv for every PNG in <src>, using the same Tesseract invocation as the app
# (server/ocr/engine.ts). Runs inside Dockerfile.ocr-dev (see scripts/ocr-docker.mjs).
# Default <src> is the pipeline-normalised copy of public/samples prepared by ocr-docker.mjs.
set -euo pipefail
src=${1:-.ocr-work}
out=${2:-src/domain/ocr/__fixtures__}
mkdir -p "$out"
tesseract --version | head -n 1
for png in "$src"/*.png; do
  name=$(basename "$png")
  id=${name%%-*}
  tesseract "$png" stdout --psm 6 -l eng tsv > "$out/$id.tsv" 2>/dev/null
  echo "$id <- $name ($(wc -l < "$out/$id.tsv") rows)"
done
