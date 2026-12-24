#!/usr/bin/env bash
# TEST: 11-transcription — Transcribe a real speech clip with the real library and model
# Needs ffmpeg, plus network access for the library (jsDelivr) and model (Hugging Face)
set -euo pipefail

BASE_URL="${1:-http://localhost:8000}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TEST_DIR="$(dirname "$SCRIPT_DIR")"
SCREENSHOTS="$TEST_DIR/screenshots/11-transcription"
CLIP="$TEST_DIR/fixtures/speech-40s.wav"
mkdir -p "$SCREENSHOTS"

echo "🧪 TEST 11: Real transcription of a 40s clip"

# Longer than Whisper's 30s window, so it covers joining windows too
ffmpeg -loglevel error -y -t 40 -i "$TEST_DIR/fixtures/demo-video.webm" -vn -ar 16000 -ac 1 "$CLIP"

transcribe() {
    agent-browser open "$BASE_URL/index.html"
    agent-browser wait --load networkidle
    sleep 2
    agent-browser click "#url-input" # Browsers block audio until the user interacts
    agent-browser upload "#file-input" "$CLIP"
    for try in $(seq 1 90); do
        STATE=$(agent-browser eval "document.querySelector('.subtitle-row') ? 'done' : document.getElementById('error-display').classList.contains('hidden') ? 'busy' : 'error: ' + document.getElementById('error-message').textContent" 2>&1 | sed 's/^"//;s/"$//')
        if [ "$STATE" != "busy" ]; then break; fi
        sleep 2
    done
    echo "   State: $STATE"
    [ "$STATE" = "done" ]
}

# One retry, in case a download fails
if ! transcribe && ! transcribe; then
    agent-browser screenshot "$SCREENSHOTS/01-failed.png"
    echo "   ❌ FAIL: Clip was not transcribed"
    exit 1
fi
sleep 1
agent-browser screenshot "$SCREENSHOTS/01-transcribed.png"

check() {
    RESULT=$(agent-browser eval "$2" 2>&1)
    if [ "$RESULT" = "true" ]; then
        echo "   ✅ PASS: $1"
    else
        echo "   ❌ FAIL: $1 — got: $RESULT"
        agent-browser eval "[...document.querySelectorAll('.subtitle-row')].map(r => r.children[0].textContent + ' ' + r.children[1].value).join(' / ')"
        exit 1
    fi
}

check "Progress panel hidden when done" \
    "document.getElementById('progress-section').classList.contains('hidden')"
check "Lines are in order and inside the clip" \
    "(() => { const c = [...document.getElementById('subtitle-track').track.cues]; return c.length > 4 && c.every((x, i) => x.startTime < x.endTime && x.endTime <= 40.01 && (i === 0 || x.startTime >= c[i - 1].endTime)); })()"
check "Speech from both windows appears once" \
    "(() => { const t = [...document.querySelectorAll('.subtitle-text')].map(i => i.value).join(' ').toLowerCase(); return ['welcome', 'beginner', 'instructional', 'implementation'].every(w => t.split(w).length === 2); })()"

agent-browser eval "(() => { const i = document.querySelector('.subtitle-text'); i.value = 'Edited line'; i.dispatchEvent(new Event('input', { bubbles: true })); })()" >/dev/null 2>&1
sleep 1
check "Edits reach the video captions" \
    "document.getElementById('subtitle-track').track.cues[0].text === 'Edited line'"

echo ""
echo "✅ TEST 11 PASSED — Real transcription verified"
agent-browser close
exit 0
