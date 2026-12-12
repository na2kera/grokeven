#!/usr/bin/env bash
# Phase 3 verification helper: send raw PCM (16 kHz s16le mono) to production /v1/transcriptions.
# Usage: scripts/transcribe-test.sh <file.pcm> [vad:0|1]
set -euo pipefail
cd "$(dirname "$0")/.."
DEV=$(grep -E '^DEVICE_TOKEN=' .dev.vars.production | cut -d= -f2-)
BASE=${BASE:-https://grokeven-production.na2kera.workers.dev}
FILE="$1"; VAD="${2:-0}"
curl -s -w '\nhttp=%{http_code} total=%{time_total}s\n' -X POST "$BASE/v1/transcriptions?vad=$VAD" \
  -H "authorization: Bearer $DEV" -H "content-type: application/octet-stream" --data-binary "@$FILE"
