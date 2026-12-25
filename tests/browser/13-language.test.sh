#!/usr/bin/env bash
# TEST: 13-language — The chosen language picks the model and is passed to Whisper
# The worker is replaced with a fake, so nothing is downloaded
set -euo pipefail

BASE_URL="${1:-http://localhost:8000}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCREENSHOTS="$(dirname "$SCRIPT_DIR")/screenshots/13-language"
mkdir -p "$SCREENSHOTS"

echo "🧪 TEST 13: Spoken language"

check() {
    RESULT=$(agent-browser eval "$2" 2>&1)
    if [ "$RESULT" = "true" ]; then
        echo "   ✅ PASS: $1"
    else
        echo "   ❌ FAIL: $1 — got: $RESULT"
        exit 1
    fi
}

# Transcribe a clip (or the sample button's) in a language, and keep the messages sent to the worker
run_with() {
    agent-browser eval "(() => {
        window.sent = [];
        document.getElementById('clear-btn').click();
        const select = document.getElementById('language-select');
        select.value = '$1';
        select.dispatchEvent(new Event('change'));
        if ('${2:-}' === 'sample') { document.getElementById('sample-btn').click(); return true; }
        fetch('assets/sample.mp4').then(r => r.blob()).then(blob => {
            const transfer = new DataTransfer();
            transfer.items.add(new File([blob], 'clip.mp4', { type: 'video/mp4' }));
            const input = document.getElementById('file-input');
            input.files = transfer.files;
            input.dispatchEvent(new Event('change'));
        });
        return true;
    })()" >/dev/null
    for try in $(seq 1 30); do
        if [ "$(agent-browser eval "document.querySelector('.subtitle-row') !== null" 2>&1)" = "true" ]; then return 0; fi
        sleep 1
    done
}

agent-browser open "$BASE_URL/index.html"
agent-browser wait --load networkidle
sleep 1
check "English is the default" "document.getElementById('language-select').value === 'en'"
check "Other languages are listed by name" \
    "[...document.querySelectorAll('#other-languages option')].some(o => o.value === 'de' && o.textContent === 'German')"

agent-browser eval "(() => {
    window.Worker = class {
        postMessage(m) {
            window.sent.push(m);
            const data = m.type === 'load' ? { type: 'ready' } : { type: 'result', chunks: [{ timestamp: [0, 22], text: 'Hallo' }] };
            setTimeout(() => this.onmessage({ data }), 10);
        }
        terminate() {}
    };
    return true;
})()" >/dev/null

run_with en
check "English uses the small English model" "window.sent[0].model.endsWith('/whisper-tiny.en')"
run_with en-accurate
check "More accurate English loads the larger English model" "window.sent[0].model.endsWith('/whisper-base.en')"
run_with de
check "German loads the model for all languages" "window.sent[0].model.endsWith('/whisper-base')"
check "German is passed to Whisper" "window.sent.at(-1).language === 'de'"
check "Captions are marked as German" "document.getElementById('subtitle-track').srclang === 'de'"
run_with fr
check "Switching between other languages keeps the model" \
    "window.sent.every(m => m.type === 'run') && window.sent[0].language === 'fr'"

echo "   ── A second file on the results page ──"
agent-browser eval "(() => {
    const text = document.querySelector('.subtitle-text');
    text.value = 'My edit';
    text.dispatchEvent(new Event('input'));
    window.fakePost = window.Worker.prototype.postMessage;
    window.Worker.prototype.postMessage = () => {}; // Never finishes
    document.getElementById('sample-btn').click();
    return true;
})()" >/dev/null
for try in $(seq 1 20); do
    if [ "$(agent-browser eval "document.getElementById('progress-label').textContent.includes('AI model') || document.getElementById('progress-label').textContent.startsWith('Transcribing')" 2>&1)" = "true" ]; then break; fi
    sleep 1
done
agent-browser eval "document.getElementById('format-select').dispatchEvent(new Event('change')); true" >/dev/null
check "Finished subtitles keep their own file name" "document.getElementById('download-btn').download === 'clip.srt'"
agent-browser eval "document.getElementById('cancel-btn').click()" >/dev/null
check "Cancel keeps the finished, edited subtitles" \
    "document.querySelector('.subtitle-text').value === 'My edit' && !document.getElementById('result-section').classList.contains('hidden') && document.getElementById('progress-section').classList.contains('hidden')"
agent-browser eval "window.Worker.prototype.postMessage = window.fakePost; true" >/dev/null

run_with fr sample
check "The sample is always transcribed in English" "window.sent.at(-1).language === 'en'"

agent-browser open "$BASE_URL/index.html"
agent-browser wait --load networkidle
sleep 1
check "The choice is remembered" "document.getElementById('language-select').value === 'fr'"
agent-browser eval "localStorage.clear()" >/dev/null
agent-browser screenshot --full "$SCREENSHOTS/01-language.png"

echo ""
echo "✅ TEST 13 PASSED — Spoken language verified"
agent-browser close
exit 0
