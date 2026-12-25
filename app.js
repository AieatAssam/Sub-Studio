/* SubStudio - Browser-based AI Subtitle Generator
 * All processing is local. No uploads, no API keys, no backend.
 *
 * Pipeline:
 *   1. User drops/selects video file (or URL / sample)
 *   2. Web Audio API extracts 16kHz mono PCM audio
 *   3. Transformers.js Whisper transcribes with timestamps
 *   4. SRT/VTT/TXT generated from transcription segments
 *   5. User previews, edits, and exports subtitles
 */

// ─── Imports (loaded dynamically from CDN) ───────────────────────────────────

// ─── Inline utility functions (subtitle-utils.js inlined for CI compat) ──────

function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return '00:00:00,000';
    const totalMs = Math.round(seconds * 1000);
    if (totalMs < 0) return '00:00:00,000';
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const cs = totalMs % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(cs).padStart(3, '0')}`;
}

function formatTimeVTT(seconds) {
    if (!Number.isFinite(seconds)) return '00:00:00.000';
    const totalMs = Math.round(seconds * 1000);
    if (totalMs < 0) return '00:00:00.000';
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const cs = totalMs % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(3, '0')}`;
}

function generateSRT(subtitles) {
    return subtitles.map((sub, i) => {
        return `${i + 1}\n${formatTime(sub.start)} --> ${formatTime(sub.end)}\n${sub.text}\n`;
    }).join('\n');
}

function generateVTT(subtitles) {
    return 'WEBVTT\n\n' + subtitles.map((sub) => {
        return `${formatTimeVTT(sub.start)} --> ${formatTimeVTT(sub.end)}\n${sub.text}`;
    }).join('\n\n');
}

function generateTXT(subtitles) {
    return subtitles.map((sub) => {
        const start = formatTime(sub.start);
        const end = formatTime(sub.end);
        return `[${start} --> ${end}] ${sub.text}`;
    }).join('\n');
}

function isValidVideoFile(file) {
    const videoTypes = ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-msvideo',
                        'video/x-matroska', 'video/mkv'];
    const ext = (file.name || '').split('.').pop()?.toLowerCase();
    const videoExts = ['mp4', 'webm', 'ogv', 'ogg', 'mov', 'avi', 'mkv', 'm4v', 'flv', 'wmv'];
    return videoTypes.includes(file.type) || videoExts.includes(ext);
}

function isAudioFile(file) {
    return file.type.startsWith('audio/');
}

function isFileSizeValid(size) {
    return Number.isFinite(size) && size >= 0 && size <= 2 * 1024 * 1024 * 1024;
}

function parseWhisperChunks(chunks) {
    if (!chunks || chunks.length === 0) return [];
    return chunks.map((chunk, i) => ({
        index: i + 1,
        start: chunk.timestamp[0] ?? 0,
        end: chunk.timestamp[1] ?? (chunk.timestamp[0] ?? 0) + 2,
        text: (chunk.text || '').trim(),
    })).filter(s => s.text.length > 0);
}

// Transcribe media of any length in windows of up to 30s (Whisper's limit).
// Each window starts where the last finished line ended, so nothing overlaps
// and a line cut off by the window edge is heard again in full.
// runWindow(samples, startSec) resolves to Whisper chunks timed from startSec.
async function transcribeWindows(samples, sampleRate, runWindow) {
    const windowSec = 30;
    const minAdvance = 1;
    const leadIn = 0.2; // Line ends are approximate: do not clip the next word
    const total = samples.length / sampleRate;
    const cues = [];

    const peak = (from, to) => {
        let max = 0;
        const last = Math.min(samples.length, Math.ceil(to * sampleRate));
        for (let i = Math.floor(from * sampleRate); i < last; i++) {
            max = Math.max(max, Math.abs(samples[i]));
        }
        return max;
    };
    const loudest = peak(0, total);
    const isQuiet = (from, to) => peak(from, to) < loudest * 0.01;
    const isSilenceMarker = (text) => /^\s*\[\s*(BLANK_AUDIO|Silence)\s*\]\s*$/i.test(text);

    let offset = 0;
    while (offset < total) {
        // Skip near-silence: Whisper invents text for it
        while (offset > 0 && offset < total && isQuiet(offset, offset + 0.1)) {
            offset += 0.1;
        }
        if (offset >= total) break;

        const windowStart = Math.max(0, offset - leadIn);
        const windowEnd = Math.min(windowStart + windowSec, total);
        const isFinal = windowEnd >= total;
        const first = Math.floor(windowStart * sampleRate);
        const data = samples.slice(first, first + windowSec * sampleRate);
        const segments = (await runWindow(data, windowStart) || [])
            .map(c => ({
                start: windowStart + (c.timestamp?.[0] ?? 0),
                end: c.timestamp?.[1] == null ? null : windowStart + c.timestamp[1],
                text: c.text || '',
            }))
            // Drop lines past the audio, and lead-in the previous window covered
            .filter(s => s.text.trim() && s.start < windowEnd
                && (offset === 0 || s.end === null || s.end > offset + 0.05));

        // The window edge cut the last line off: leave it for the next window
        const last = segments[segments.length - 1];
        const isCut = !isFinal && last && (last.end === null || last.end > windowEnd - 0.5);
        const retryLast = isCut && last.start - offset >= minAdvance;
        if (retryLast) segments.pop();

        let lineEnd = offset;
        segments.forEach((s, i) => {
            const start = Math.max(s.start, lineEnd);
            const end = Math.min(s.end ?? segments[i + 1]?.start ?? windowEnd, windowEnd);
            if (isSilenceMarker(s.text)) {
                lineEnd = Math.max(end, lineEnd);
            } else if (end > start) {
                cues.push({ timestamp: [start, end], text: s.text });
                lineEnd = end;
            } else if (cues.length) {
                cues[cues.length - 1].text += ` ${s.text.trim()}`; // No time of its own
            } else {
                lineEnd = Math.min(start + minAdvance, windowEnd);
                cues.push({ timestamp: [start, lineEnd], text: s.text });
            }
        });

        if (retryLast) {
            offset = Math.max(last.start, lineEnd);
        } else if (isCut || segments.length === 0) {
            offset = windowEnd;
        } else if (isFinal && (total - lineEnd < 1.5 || isQuiet(lineEnd, total))) {
            break; // Only a short or silent ending is left
        } else {
            offset = Math.max(lineEnd, offset + minAdvance);
        }
    }

    return cues;
}

const isAndroid = /android/i.test(navigator.userAgent);
// iPads say they are Macs, but Macs have no touch screen
const isMobile = isAndroid || /iphone|ipad/i.test(navigator.userAgent)
    || (/macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

// Which device can run the model: 'webgpu' needs a real GPU, not just the API
async function detectDevice() {
    if (isMobile) return 'wasm'; // The larger GPU model runs out of memory on phones
    try {
        const adapter = await navigator.gpu?.requestAdapter();
        return adapter && !adapter.info?.isFallbackAdapter ? 'webgpu' : 'wasm';
    } catch {
        return 'wasm';
    }
}

// Small English model by default. Other languages need the larger one to be usable, and are
// listed only if it got at least 80% of the words right in a short clear test passage.
const LANGUAGES = ['ca', 'de', 'es', 'fr', 'id', 'it', 'ja', 'ko', 'pt', 'ru', 'sv', 'tr', 'vi', 'zh'];

// Turn the chosen option ('en', 'en-accurate' or a language code) into a model and language
function getSpeechOptions(choice) {
    if (choice === 'en') return { model: 'onnx-community/whisper-tiny.en', language: 'en' };
    if (choice === 'en-accurate') return { model: 'onnx-community/whisper-base.en', language: 'en' };
    return { model: 'onnx-community/whisper-base', language: choice };
}

function initLanguageSelect() {
    const names = new Intl.DisplayNames(['en'], { type: 'language' });
    LANGUAGES.map(code => [names.of(code), code]).sort(([a], [b]) => a.localeCompare(b))
        .forEach(([name, code]) => $('other-languages').append(new Option(name, code)));
    const saved = localStorage.getItem('language');
    if ([...dom.languageSelect.options].some(o => o.value === saved)) dom.languageSelect.value = saved;
    dom.languageSelect.addEventListener('change', () => {
        localStorage.setItem('language', dom.languageSelect.value);
    });
}

let transcriber = null; // Kept for the next file

// Start Whisper in a worker. A device that failed can leave the library broken,
// so every attempt gets a new worker.
async function loadTranscriber(device, model, onProgress, signal) {
    if (transcriber?.device === device && transcriber.model === model) return transcriber;
    transcriber?.stop();

    const worker = new Worker(new URL('whisper-worker.js', import.meta.url), { type: 'module' });
    const stop = () => {
        worker.terminate();
        transcriber = null;
    };
    const request = (message, signal, stallMs) => new Promise((resolve, reject) => {
        // Give up when nothing has happened for a while, not when a download is slow
        let timer;
        const restartTimer = () => {
            clearTimeout(timer);
            if (stallMs) timer = setTimeout(() => finish(reject, new Error('Loading timed out. '
                + 'Check your connection. If it is fine, this device may not have enough memory: '
                + 'try a desktop browser.')), stallMs);
        };
        const finish = (settle, value) => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            settle(value);
        };
        const onAbort = () => {
            stop(); // The model cannot be interrupted, only ended
            finish(reject, signal.reason);
        };
        signal.addEventListener('abort', onAbort);
        worker.onmessage = ({ data }) => {
            if (data.type === 'progress') {
                restartTimer();
                onProgress(data);
            } else if (data.type === 'error') {
                finish(reject, new Error(data.message));
            } else {
                finish(resolve, data);
            }
        };
        worker.onerror = (e) => finish(reject, new Error(e.message || 'The AI worker could not start'));
        restartTimer();
        worker.postMessage(message);
    });

    try {
        await request({ type: 'load', device, model, useCache: !isAndroid }, signal, 120000);
    } catch (err) {
        stop();
        throw err;
    }
    transcriber = {
        device,
        model,
        run: async (samples, language, signal) => (await request({ type: 'run', samples, language }, signal)).chunks,
        stop,
    };
    return transcriber;
}

// ─── State ───────────────────────────────────────────────────────────────────

const state = {
    videoFile: null,
    audioBlob: null,
    transcription: null,
    subtitles: null,  // Array of {index, start, end, text}
    currentTime: 0,
    status: 'idle',   // idle | extracting | loading-model | transcribing | complete | error
    errorMessage: '',
    progress: 0,
    progressLabel: '',
    selectedFormat: 'srt',
};

// ─── DOM References ──────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

const dom = {
    uploadZone: $('upload-zone'),
    fileInput: $('file-input'),
    videoPreview: $('video-preview'),
    subtitleTrack: $('subtitle-track'),
    progressSection: $('progress-section'),
    progressBar: $('progress-bar'),
    progressLabel: $('progress-label'),
    statusIcon: $('status-icon'),
    resultSection: $('result-section'),
    subtitleEditor: $('subtitle-editor'),
    formatSelect: $('format-select'),
    copyBtn: $('copy-btn'),
    downloadBtn: $('download-btn'),
    videoContainer: $('video-container'),
    dropText: $('drop-text'),
    errorDisplay: $('error-display'),
    errorMessage: $('error-message'),
    clearBtn: $('clear-btn'),
    cancelBtn: $('cancel-btn'),
    statsSection: $('stats-section'),
    statsContent: $('stats-content'),

    // URL & sample
    urlSection: $('url-section'),
    urlInput: $('url-input'),
    languageSelect: $('language-select'),
    urlLoadBtn: $('url-load-btn'),
    sampleBtn: $('sample-btn'),
    sampleUrlLink: $('sample-url-link'),
    urlLoading: $('url-loading'),
    urlLoadingText: $('url-loading-text'),
};

// ─── Runtime Detection ───────────────────────────────────────────────────────

function updateRuntimeBadge(device) {
    const isGpu = device === 'webgpu';
    const badge = $('runtime-badge');
    badge.textContent = isGpu ? '⚡ WebGPU' : '⚡ WASM';
    badge.title = `Whisper runs on your ${isGpu ? 'graphics card' : 'processor'}`;
    badge.style.borderColor = isGpu ? 'rgba(52,211,153,.3)' : '';
    $('runtime-footer').textContent = isGpu ? '🧠 WebGPU (GPU)' : '🧠 WASM (CPU)';
}

// ─── UI Helpers ──────────────────────────────────────────────────────────────

function setStatus(status, progress = 0, label = '') {
    state.status = status;
    state.progress = progress;
    state.progressLabel = label;
    renderStatus();
}

function renderStatus() {
    const s = state.status;
    dom.progressSection.classList.toggle('hidden', s === 'idle' || s === 'complete' || s === 'error');

    if (s === 'idle' || s === 'complete' || s === 'error') return;

    dom.progressBar.style.width = `${state.progress}%`;
    dom.progressLabel.textContent = state.progressLabel;

    // Update status icon based on current operation
    const icons = {
        'extracting': '🎵',
        'loading-model': '🧠',
        'transcribing': '✍️',
    };
    dom.statusIcon.textContent = icons[s] || '⏳';
}

function showError(message) {
    state.status = 'error';
    state.errorMessage = message;
    dom.errorDisplay.classList.remove('hidden');
    dom.errorMessage.textContent = message;
    dom.progressSection.classList.add('hidden');
}

function hideError() {
    dom.errorDisplay.classList.add('hidden');
}

// ─── Subtitle Format Generators ──────────────────────────────────────────────
// (inlined into app.js)

// ─── Pipeline: Audio Extraction (Web Audio API) ──────────────────────────────
// Extracts 16kHz mono PCM audio from video files using the browser's native
// decoders. No FFmpeg.wasm or SharedArrayBuffer needed.

const SAMPLE_RATE = 16000; // What Whisper expects

async function extractAudio(videoFile, onProgress, signal) {
    onProgress(10, 'Decoding audio via browser...');

    const arrayBuffer = await videoFile.arrayBuffer();
    signal.throwIfAborted();
    let audioBuffer;
    try {
        audioBuffer = await decodeAudio(arrayBuffer);
    } catch (decodeErr) {
        signal.throwIfAborted();
        console.warn('decodeAudioData failed, playing the video instead:', decodeErr.message);
        onProgress(30, 'Playing video to capture audio...');
        audioBuffer = await captureAudioFromVideo(videoFile, onProgress, signal);
    }

    const { numberOfChannels, length } = audioBuffer;
    let samples = audioBuffer.getChannelData(0);
    if (numberOfChannels > 1) {
        samples = new Float32Array(length);
        for (let ch = 0; ch < numberOfChannels; ch++) {
            const channel = audioBuffer.getChannelData(ch);
            for (let i = 0; i < length; i++) samples[i] += channel[i] / numberOfChannels;
        }
    }
    onProgress(100, 'Audio extracted!');
    return { samples, sampleRate: SAMPLE_RATE };
}

// An offline context decodes to its own sample rate. Unlike AudioContext, it
// does not wait for a click first, so dropping a file on a fresh page works.
function decodeAudio(arrayBuffer) {
    return new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(arrayBuffer);
}

// Fallback: play the video and record its sound, without sending it to the speakers
async function captureAudioFromVideo(videoFile, onProgress, signal) {
    const unsupported = 'Could not extract audio from this file on this browser. '
        + 'Try a different browser (Chrome on a computer supports the most formats).';
    const video = document.createElement('video');
    video.playsInline = true;
    video.src = URL.createObjectURL(videoFile);
    let audioCtx;
    let recorder;
    let onAbort;
    const aborted = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort);
    });
    const orAbort = (promise) => Promise.race([promise, aborted]);

    try {
        await orAbort(new Promise((resolve, reject) => {
            video.onloadedmetadata = resolve;
            video.onerror = () => reject(new Error(unsupported));
        }));
        const duration = video.duration;
        if (video.mozHasAudio === false || video.captureStream?.().getAudioTracks().length === 0) {
            throw new Error('This video has no sound, so there is nothing to transcribe.');
        }
        if (!Number.isFinite(duration) || duration <= 0) throw new Error(unsupported);

        // Not muted: a muted video is recorded as silence
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        const output = audioCtx.createMediaStreamDestination();
        audioCtx.createMediaElementSource(video).connect(output);
        const mimeType = ['audio/webm;codecs=opus', 'audio/mp4'].find(t => MediaRecorder.isTypeSupported(t));
        recorder = new MediaRecorder(output.stream, { mimeType });

        const chunks = [];
        const recorded = new Promise((resolve, reject) => {
            recorder.ondataavailable = (e) => chunks.push(e.data);
            recorder.onstop = resolve;
            recorder.onerror = () => reject(new Error(unsupported));
            video.onerror = () => reject(new Error(unsupported));
            video.onended = () => recorder.stop();
            video.ontimeupdate = () => onProgress(30 + Math.round(video.currentTime / duration * 60),
                `Playing the video to capture its audio: ${Math.floor(video.currentTime)}s of ${Math.ceil(duration)}s...`);
        });
        recorded.catch(() => {}); // Handled below, or no longer needed

        // Browsers block sound until the user has clicked something
        const started = Promise.all([audioCtx.resume(), video.play()]);
        const blocked = new Promise((_, reject) => setTimeout(() => reject(new Error('blocked')), 5000));
        try {
            await orAbort(Promise.race([started, blocked]));
        } catch (err) {
            signal.throwIfAborted();
            throw new Error('The browser blocked playback, which this file needs. '
                + 'Click anywhere on the page, then choose the file again.');
        }
        recorder.start(1000);
        await orAbort(recorded);

        try {
            return await decodeAudio(await new Blob(chunks, { type: mimeType }).arrayBuffer());
        } catch {
            throw new Error(unsupported);
        }
    } finally {
        signal.removeEventListener('abort', onAbort);
        video.ontimeupdate = null;
        video.onended = null;
        video.pause();
        if (recorder?.state === 'recording') recorder.stop();
        audioCtx?.close();
        URL.revokeObjectURL(video.src);
    }
}

// ─── Pipeline: AI Transcription ──────────────────────────────────────────────

async function transcribeAudio(audioData, { model: modelName, language }, signal) {
    const load = async (device) => {
        setStatus('loading-model', 0, 'Loading AI model...');
        const loaded = await loadTranscriber(device, modelName, ({ loaded, total }) => {
            const mb = (bytes) => Math.round(bytes / 1e6);
            setStatus('loading-model', Math.round(loaded / total * 30) || 0,
                `Loading AI model: ${mb(loaded)} of ${mb(total)} MB...`);
        }, signal);
        updateRuntimeBadge(device);
        return loaded;
    };

    // A GPU can fail while loading or later on, so WASM is always the backup
    let model;
    const useBackup = async (err) => {
        console.warn('WebGPU failed, using WASM instead:', err);
        model = await load('wasm');
    };
    try {
        const device = await detectDevice();
        signal.throwIfAborted();
        try {
            model = await load(device);
        } catch (err) {
            if (device === 'wasm' || signal.aborted) throw err;
            await useBackup(err);
        }
    } catch (err) {
        console.error('Model load error:', err);
        throw new Error(`Failed to load the AI model. ${err.message}`);
    }
    const transcribe = async (data) => {
        try {
            return await model.run(data, language, signal);
        } catch (err) {
            if (model.device === 'wasm' || signal.aborted) throw err;
            await useBackup(err);
            return model.run(data, language, signal);
        }
    };

    const sampleRate = audioData.sampleRate;
    const samples = audioData.samples;
    const duration = samples.length / sampleRate;

    setStatus('transcribing', 30, 'Transcribing...');

    try {
        const startedAt = Date.now();
        const allRaw = await transcribeWindows(samples, sampleRate, async (data, startSec) => {
            if (startSec > 0) {
                const remEst = Math.round((Date.now() - startedAt) / 1000 / startSec * (duration - startSec));
                setStatus('transcribing', 30 + Math.round((startSec / duration) * 58),
                    `Transcribing ${Math.floor(startSec)}s of ${Math.ceil(duration)}s (~${remEst}s remaining)...`);
            }

            return transcribe(data);
        });

        setStatus('transcribing', 100, 'Transcription complete!');

        let subtitles = parseWhisperChunks(allRaw);

        // Fallback: if no timestamped chunks, use full text
        if (subtitles.length === 0 && allRaw.length > 0) {
            const fullText = allRaw.map(c => c.text).join(' ').trim();
            if (fullText) {
                subtitles = [{
                    index: 1,
                    start: 0,
                    end: duration,
                    text: fullText,
                }];
            }
        }

        if (subtitles.length === 0) {
            subtitles = [{
                index: 1,
                start: 0,
                end: duration,
                text: '(No speech detected)',
            }];
        }

        return {
            fullText: subtitles.map(s => s.text).join(' '),
            chunks: allRaw,
            subtitles,
        };
    } catch (chunkErr) {
        console.error('Chunk transcription error:', chunkErr);
        throw new Error('Transcription failed: ' + chunkErr.message);
    }
}

// ─── Main Pipeline ───────────────────────────────────────────────────────────

let job = null; // AbortController of the file being processed

async function runPipeline(videoFile, language = dom.languageSelect.value) {
    job?.abort(); // A new file replaces the one in progress
    job = new AbortController();
    const { signal } = job;
    const speech = getSpeechOptions(language);
    hideError();

    try {
        // Step 1: Extract audio
        setStatus('extracting', 0, 'Decoding video audio...');
        const audioData = await extractAudio(videoFile, (pct, label) => {
            if (!signal.aborted) setStatus('extracting', pct, label);
        }, signal);
        signal.throwIfAborted();

        state.audioBlob = audioData;

        // Step 2: Transcribe
        const result = await transcribeAudio(audioData, speech, signal);
        signal.throwIfAborted();

        state.transcription = result;
        state.subtitles = result.subtitles;
        state.videoFile = videoFile; // Only now: earlier results stay usable until replaced
        dom.subtitleTrack.srclang = speech.language;

        // If no timestamps (single segment without timing), estimate
        if (state.subtitles.length === 1 && state.subtitles[0].end === 0) {
            // Estimate from sample count
            const duration = audioData.samples.length / audioData.sampleRate;
            if (duration > 0) {
                state.subtitles[0].end = Math.round(duration);
            }
        }

        // Step 3: Show results
        setStatus('complete', 100);
        renderResults();

    } catch (err) {
        if (signal.aborted) return; // Cancelled, or replaced by another file
        console.error('Pipeline error:', err);
        showError(`Something went wrong: ${err.message || 'Unknown error'}`);
    }
}

// ─── Results Rendering ───────────────────────────────────────────────────────

function renderResults() {
    dom.resultSection.classList.remove('hidden');
    dom.uploadZone.classList.add('hidden');
    dom.videoContainer.classList.remove('hidden');
    dom.statsSection.classList.remove('hidden');

    // Populate subtitle editor
    renderSubtitleEditor();
    renderStats();

    // Set video source
    const videoURL = URL.createObjectURL(state.videoFile);
    dom.videoPreview.src = videoURL;

    // Set subtitle track
    updateSubtitleTrack();

    // Show copy/download buttons
    updateExportButtons();
}

function updateSubtitleTrack() {
    const oldURL = dom.subtitleTrack.src;
    const vttBlob = new Blob([generateVTT(state.subtitles)], { type: 'text/vtt' });
    dom.subtitleTrack.src = URL.createObjectURL(vttBlob);
    if (oldURL) URL.revokeObjectURL(oldURL);
}

function renderSubtitleEditor() {
    dom.subtitleEditor.innerHTML = '';
    state.subtitles.forEach((sub, i) => {
        const row = document.createElement('div');
        row.className = 'subtitle-row';
        row.dataset.index = i;

        const timeLabel = document.createElement('span');
        timeLabel.className = 'subtitle-time';
        timeLabel.textContent = `${formatTimeVTT(sub.start)} → ${formatTimeVTT(sub.end)}`;
        timeLabel.title = 'Click to seek to this time';
        timeLabel.addEventListener('click', () => {
            dom.videoPreview.currentTime = sub.start;
            dom.videoPreview.play();
        });

        const textInput = document.createElement('input');
        textInput.className = 'subtitle-text';
        textInput.type = 'text';
        textInput.value = sub.text;
        textInput.addEventListener('input', () => {
            state.subtitles[i].text = textInput.value;
            updateSubtitleTrack();
            updateExportButtons();
        });

        row.appendChild(timeLabel);
        row.appendChild(textInput);
        dom.subtitleEditor.appendChild(row);
    });
}

function renderStats() {
    const subs = state.subtitles;
    const totalChars = subs.reduce((sum, s) => sum + s.text.length, 0);
    const totalWords = subs.reduce((sum, s) => sum + s.text.split(/\s+/).filter(Boolean).length, 0);
    const duration = subs.length > 0 ? subs[subs.length - 1].end : 0;
    const mins = Math.floor(duration / 60);
    const secs = Math.floor(duration % 60);

    dom.statsContent.innerHTML = `
        <span class="stat"><span class="stat-icon">📝</span> ${subs.length} subtitles</span>
        <span class="stat"><span class="stat-icon">📊</span> ${totalWords} words</span>
        <span class="stat"><span class="stat-icon">⏱️</span> ${mins}m ${secs}s of audio</span>
        <span class="stat"><span class="stat-icon">🔡</span> ${totalChars} characters</span>
    `;
}

function updateExportButtons() {
    const format = state.selectedFormat || dom.formatSelect.value;
    let content;
    switch (format) {
        case 'srt': content = generateSRT(state.subtitles); break;
        case 'vtt': content = generateVTT(state.subtitles); break;
        case 'txt': content = generateTXT(state.subtitles); break;
        default: content = generateSRT(state.subtitles);
    }

    // Update download href
    const blob = new Blob([content], { type: 'text/plain' });
    URL.revokeObjectURL(dom.downloadBtn.href);
    dom.downloadBtn.href = URL.createObjectURL(blob);
    // Players find subtitles that share the video's name
    const name = state.videoFile?.name.replace(/\.[^.]+$/, '') || 'subtitles';
    dom.downloadBtn.download = `${name}.${format}`;

    // Copy button copies content
    dom.copyBtn.dataset.content = content;
}

// The `<track>` element handles proper in-video captions natively.

// ─── UI Event Handlers ───────────────────────────────────────────────────────

// File input
dom.fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // So the same file can be chosen again
    if (file) handleFile(file);
});

// Drag and drop
let dragCounter = 0;

dom.uploadZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragCounter++;
    dom.uploadZone.classList.add('drag-over');
    dom.dropText.textContent = '📂 Drop your video here!';
});

dom.uploadZone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragCounter--;
    if (dragCounter === 0) {
        dom.uploadZone.classList.remove('drag-over');
        dom.dropText.textContent = '📁 Drop a video file here or click to browse';
    }
});

dom.uploadZone.addEventListener('dragover', (e) => {
    e.preventDefault();
});

dom.uploadZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dragCounter = 0;
    dom.uploadZone.classList.remove('drag-over');
    dom.dropText.textContent = '📁 Drop a video file here or click to browse';

    const file = e.dataTransfer.files?.[0];
    if (file) handleFile(file);
});

// Click to upload
dom.uploadZone.addEventListener('click', () => {
    dom.fileInput.click();
});

// Format selector
dom.formatSelect.addEventListener('change', () => {
    state.selectedFormat = dom.formatSelect.value;
    updateExportButtons();
});

// Copy button
dom.copyBtn.addEventListener('click', async () => {
    const content = dom.copyBtn.dataset.content;
    if (!content) return;
    try {
        await navigator.clipboard.writeText(content);
        const original = dom.copyBtn.textContent;
        dom.copyBtn.textContent = '✅ Copied!';
        setTimeout(() => { dom.copyBtn.textContent = original; }, 2000);
    } catch {
        // Fallback
        const ta = document.createElement('textarea');
        ta.value = content;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        const original = dom.copyBtn.textContent;
        dom.copyBtn.textContent = '✅ Copied!';
        setTimeout(() => { dom.copyBtn.textContent = original; }, 2000);
    }
});

dom.cancelBtn.addEventListener('click', () => {
    if (!state.subtitles) {
        resetAll();
        return;
    }
    job.abort(); // Go back to the finished subtitles of the previous file
    setStatus('complete', 100);
});

// Clear / start over
dom.clearBtn.addEventListener('click', () => {
    resetAll();
});

// Video ended — track element handles cleanup automatically.

// ─── URL Loading ────────────────────────────────────────────────────────────

async function handleUrl(url) {
    hideError();
    const trimmed = url.trim();
    if (!trimmed) {
        showError('Please enter a video URL');
        return;
    }

    // Show loading indicator
    dom.urlLoading.classList.remove('hidden');
    dom.urlLoadingText.textContent = 'Downloading video...';
    dom.urlLoadBtn.disabled = true;

    try {
        const response = await fetch(trimmed, { mode: 'cors' });

        if (!response.ok) {
            throw new Error(`Server returned ${response.status} ${response.statusText}`);
        }

        const contentType = response.headers.get('content-type') || '';
        const contentLength = response.headers.get('content-length');

        // Check content type roughly
        const isVideo = contentType.startsWith('video/') || !contentType;
        if (!isVideo && contentType && !contentType.startsWith('application/octet-stream')) {
            console.warn(`Unexpected content-type: ${contentType} — proceeding anyway`);
        }

        // Size check from Content-Length header
        if (contentLength) {
            const size = parseInt(contentLength, 10);
            if (!isFileSizeValid(size)) {
                throw new Error('File is too large (max 2GB)');
            }
        }

        dom.urlLoadingText.textContent = `Downloading (${contentLength ? Math.round(parseInt(contentLength) / 1024 / 1024) + 'MB' : 'large file'})...`;

        const blob = await response.blob();
        dom.urlLoading.classList.add('hidden');
        dom.urlLoadBtn.disabled = false;

        // Derive filename from URL
        const urlPath = new URL(trimmed).pathname;
        const filename = urlPath.split('/').pop() || 'video.mp4';
        const file = new File([blob], filename, { type: blob.type || 'video/mp4' });

        dom.dropText.textContent = `🌐 ${filename}`;
        runPipeline(file);

    } catch (err) {
        dom.urlLoading.classList.add('hidden');
        dom.urlLoadBtn.disabled = false;

        if (err.name === 'TypeError' && err.message.includes('fetch')) {
            showError('CORS blocked the request. The server at this URL does not allow cross-origin access. Download the file and upload it instead, or use the sample button above.');
        } else if (err.message.includes('NetworkError') || err.message.includes('Failed to fetch')) {
            showError('Network error. Check the URL is correct and the server is reachable. Try the sample button instead.');
        } else {
            showError(`Could not load video from URL: ${err.message}`);
        }
    }
}

// ─── Sample Video ────────────────────────────────────────────────────────────

async function loadSample() {
    hideError();
    try {
        const response = await fetch(new URL('assets/sample.mp4', import.meta.url));
        if (!response.ok) throw new Error(`Server returned ${response.status}`);
        const file = new File([await response.blob()], 'sample.mp4', { type: 'video/mp4' });
        const isEnglish = dom.languageSelect.value.startsWith('en');
        handleFile(file, isEnglish ? undefined : 'en'); // The sample is in English
    } catch (err) {
        console.error('Sample error:', err);
        showError(`Could not load the sample: ${err.message}. Try uploading a file instead.`);
    }
}

// ─── File Validation ─────────────────────────────────────────────────────────

function handleFile(file, language) {
    hideError();

    const isVideo = isValidVideoFile(file);

    if (!isVideo && !isAudioFile(file)) {
        showError('Please select a video file (MP4, WebM, MOV, AVI, MKV, etc.)');
        return;
    }

    // File size check (2GB max - browser memory limit)
    if (!isFileSizeValid(file.size)) {
        showError('File is too large. Maximum size is 2GB.');
        return;
    }

    // Show filename
    dom.dropText.textContent = `🎬 ${file.name}`;

    // Start the pipeline
    runPipeline(file, language);
}

// ─── Reset ───────────────────────────────────────────────────────────────────

function resetAll() {
    job?.abort();
    state.videoFile = null;
    state.audioBlob = null;
    state.transcription = null;
    state.subtitles = null;
    state.status = 'idle';
    state.errorMessage = '';
    state.progress = 0;

    // Clean up video URL
    if (dom.videoPreview.src) {
        URL.revokeObjectURL(dom.videoPreview.src);
        dom.videoPreview.src = '';
    }
    if (dom.subtitleTrack.src) {
        URL.revokeObjectURL(dom.subtitleTrack.src);
        dom.subtitleTrack.src = '';
    }

    dom.uploadZone.classList.remove('hidden');
    dom.resultSection.classList.add('hidden');
    dom.videoContainer.classList.add('hidden');
    dom.progressSection.classList.add('hidden');
    dom.errorDisplay.classList.add('hidden');
    dom.statsSection.classList.add('hidden');
    dom.urlSection.classList.remove('hidden');
    dom.dropText.textContent = '📁 Drop a video file here or click to browse';
    dom.subtitleEditor.innerHTML = '';
    dom.fileInput.value = '';
    dom.urlInput.value = '';
    dom.urlLoading.classList.add('hidden');
    dom.urlLoadBtn.disabled = false;
    dom.urlSection.classList.remove('hidden');
}

// ─── Init ────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {

    // ─── URL Load handler ──────────────────────────────────────────────
    dom.urlLoadBtn.addEventListener('click', () => {
        handleUrl(dom.urlInput.value);
    });

    dom.urlInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleUrl(dom.urlInput.value);
        }
    });

    // ─── Sample button handler ──────────────────────────────────────────
    dom.sampleBtn.addEventListener('click', (e) => {
        e.preventDefault();
        loadSample();
    });

    // ─── Sample URL link in hint text ───────────────────────────────────
    dom.sampleUrlLink.addEventListener('click', (e) => {
        e.preventDefault();
        loadSample();
    });

    initLanguageSelect();
    detectDevice().then(updateRuntimeBadge);

    resetAll();
});
