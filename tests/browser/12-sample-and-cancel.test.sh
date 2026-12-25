#!/usr/bin/env bash
# TEST: 12-sample-and-cancel — Sample video, cancelling, silent video, playback fallback
# Needs ffmpeg, plus network access for the library (jsDelivr) and model (Hugging Face)
set -euo pipefail

BASE_URL="${1:-http://localhost:8000}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TEST_DIR="$(dirname "$SCRIPT_DIR")"
SCREENSHOTS="$TEST_DIR/screenshots/12-sample-and-cancel"
SILENT="$TEST_DIR/fixtures/no-audio.mp4"
mkdir -p "$SCREENSHOTS"

echo "🧪 TEST 12: Sample video, cancel and audio fallback"

if [ ! -f "$SILENT" ]; then
    ffmpeg -loglevel error -y -f lavfi -i testsrc=duration=2:size=160x120:rate=10 \
        -c:v libx264 -preset ultrafast -an "$SILENT"
fi

open_page() {
    agent-browser open "$BASE_URL/index.html"
    agent-browser wait --load networkidle
    sleep 1
}

# Wait until a condition is true: wait_until <seconds> <expression>
wait_until() {
    for try in $(seq 1 "$1"); do
        if [ "$(agent-browser eval "$2" 2>&1)" = "true" ]; then return 0; fi
        sleep 1
    done
    return 1
}

FINISHED="document.querySelector('.subtitle-row') !== null || !document.getElementById('error-display').classList.contains('hidden')"

check() {
    RESULT=$(agent-browser eval "$2" 2>&1)
    if [ "$RESULT" = "true" ]; then
        echo "   ✅ PASS: $1"
    else
        echo "   ❌ FAIL: $1 — got: $RESULT"
        agent-browser eval "document.getElementById('error-message').textContent + ' / ' + [...document.querySelectorAll('.subtitle-text')].map(i => i.value).join(' / ')"
        agent-browser screenshot "$SCREENSHOTS/failed.png"
        exit 1
    fi
}

echo "   ── Cancel ──"
open_page
agent-browser eval "document.getElementById('sample-btn').click()" >/dev/null
wait_until 60 "document.getElementById('progress-label').textContent.includes('AI model')" || true
check "Progress and cancel button are visible" \
    "document.getElementById('cancel-btn').offsetParent !== null"
agent-browser screenshot "$SCREENSHOTS/01-in-progress.png"
agent-browser eval "document.getElementById('cancel-btn').click()" >/dev/null
sleep 8
check "Cancel returns to the start and stays there" \
    "document.getElementById('progress-section').classList.contains('hidden') && document.getElementById('error-display').classList.contains('hidden') && !document.getElementById('upload-zone').classList.contains('hidden') && document.querySelector('.subtitle-row') === null"

echo "   ── Sample ──"
agent-browser eval "document.getElementById('sample-btn').click()" >/dev/null
wait_until 180 "$FINISHED" || true
check "Sample is transcribed after a cancel" \
    "[...document.querySelectorAll('.subtitle-text')].map(i => i.value).join(' ').toLowerCase().includes('welcome to the demo video')"
check "Download is named after the video" \
    "document.getElementById('download-btn').download === 'sample.srt'"
agent-browser screenshot "$SCREENSHOTS/02-sample.png"

echo "   ── Video without sound ──"
open_page
agent-browser upload "#file-input" "$SILENT"
wait_until 30 "$FINISHED" || true
check "Says that the video has no sound" \
    "document.getElementById('error-message').textContent.includes('no sound')"

echo "   ── Playing the video when it cannot be decoded ──"
open_page
agent-browser click "#url-input" # Browsers block playback with sound until the user interacts
agent-browser eval "(() => { const real = OfflineAudioContext.prototype.decodeAudioData; OfflineAudioContext.prototype.decodeAudioData = async function () { OfflineAudioContext.prototype.decodeAudioData = real; throw new Error('Unsupported'); }; document.getElementById('sample-btn').click(); return true; })()"
wait_until 180 "$FINISHED" || true
check "Captured audio is transcribed" \
    "[...document.querySelectorAll('.subtitle-text')].map(i => i.value).join(' ').toLowerCase().includes('beginner')"

echo ""
echo "✅ TEST 12 PASSED — Sample, cancel and fallback verified"
agent-browser close
exit 0
