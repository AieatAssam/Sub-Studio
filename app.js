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

function estimateDurationFromWav(buffer) {
    if (!buffer || buffer.byteLength < 44) return 0;
    const view = new DataView(buffer);
    if (view.getUint32(0) !== 0x52494646) return 0;
    const dataSize = view.getUint32(4, true);
    const sampleRate = view.getUint32(24, true);
    const channels = view.getUint16(22, true);
    const bitsPerSample = view.getUint16(34, true);
    if (!sampleRate || !channels || !bitsPerSample) return 0;
    const dataBytes = dataSize - 36;
    const denom = sampleRate * channels * (bitsPerSample / 8);
    return denom > 0 ? dataBytes / denom : 0;
}

let pipeline;

async function loadTransformers() {
    if (pipeline) return;
    const mod = await import('https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2');
    pipeline = mod.pipeline;

    // Configure backend for optimal performance
    if (mod.env.backends) {
        mod.env.backends.onnx = mod.env.backends.onnx || {};

        const isAndroid = /android/i.test(navigator.userAgent);
        const hasWebGPU = !!(navigator.gpu && typeof navigator.gpu === 'object');
        const useWasm = isAndroid || !hasWebGPU;

        if (useWasm) {
            // Multi-threaded WASM requires SharedArrayBuffer (cross-origin isolation
            // or Chrome's relaxed COOP/COEP). GitHub Pages doesn't set isolation
            // headers, so try it — threads silently degrade to 1 if unavailable.
            const threads = (typeof SharedArrayBuffer !== 'undefined')
                ? navigator.hardwareConcurrency || 4
                : 1;

            mod.env.backends.onnx.wasm = {
                numThreads: threads,
                wasmPaths: 'https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/',
            };

            if (isAndroid) {
                mod.env.useBrowserCache = false;
            }
        }
    }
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
    statsSection: $('stats-section'),
    statsContent: $('stats-content'),

    // URL & sample
    urlSection: $('url-section'),
    urlInput: $('url-input'),
    urlLoadBtn: $('url-load-btn'),
    sampleBtn: $('sample-btn'),
    sampleUrlLink: $('sample-url-link'),
    urlLoading: $('url-loading'),
    urlLoadingText: $('url-loading-text'),
};

// ─── Runtime Detection ───────────────────────────────────────────────────────

function detectRuntime() {
    try {
        const info = {
            gpu: !!(navigator.gpu && typeof navigator.gpu === 'object'),
            model: 'whisper-tiny.en',
            audio: 'native decode',
        };

        const isAndroid = /android/i.test(navigator.userAgent);
        const hasSAB = typeof SharedArrayBuffer !== 'undefined';

        if (isAndroid) {
            info.backend = hasSAB
                ? 'WASM (CPU, ' + (navigator.hardwareConcurrency || 4) + ' threads)'
                : 'WASM (CPU, single-thread)';
        } else if (info.gpu) {
            info.backend = 'WebGPU (GPU)';
        } else {
            info.backend = hasSAB
                ? 'WASM (CPU, ' + (navigator.hardwareConcurrency || 4) + ' threads)'
                : 'WASM (CPU, single-thread)';
        }

        return info;
    } catch (e) {
        console.warn('Runtime detection failed:', e);
        return { backend: 'WASM (CPU)', gpu: false, model: 'whisper-tiny.en', audio: 'native decode' };
    }
}

function updateRuntimeBadge(info) {
    try {
        const badge = document.getElementById('runtime-badge');
        const footer = document.getElementById('runtime-footer');
        if (!badge && !footer) return;

        const isMulti = info.backend.includes('threads');
        const label = info.gpu
            ? '⚡ WebGPU'
            : '⚡ WASM' + (isMulti ? ' (MT)' : '');
        const title = info.backend + ' · ' + info.model + ' · audio: ' + info.audio;

        if (badge) {
            badge.textContent = label;
            badge.title = title;
            // Add visual hint for accelerated backend
            badge.style.borderColor = info.gpu
                ? 'rgba(52,211,153,.3)'
                : 'var(--border)';
        }
        if (footer) {
            footer.textContent = '🧠 ' + info.backend;
            footer.title = title;
        }
    } catch (e) {
        console.warn('Badge update failed:', e);
    }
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

// AudioContext helper — creates a context in the correct state for mobile
async function createActiveAudioContext() {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    // On mobile Chrome, AudioContext starts suspended and needs user gesture.
    // Since the user triggered this (click/drop), resume() should work.
    if (ctx.state === 'suspended') {
        try {
            await ctx.resume();
        } catch (resumeErr) {
            console.warn('AudioContext resume failed:', resumeErr);
        }
    }
    return ctx;
}

async function extractAudio(videoFile, onProgress) {
    onProgress(10, 'Decoding audio via browser...');

    const arrayBuffer = await videoFile.arrayBuffer();
    const audioCtx = await createActiveAudioContext();

    let audioBuffer;

    // Strategy 1: decodeAudioData on the full file (works for most formats
    // on desktop, limited on mobile where video container decode may fail)
    try {
        audioBuffer = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
        // Verify we got actual audio (non-zero length)
        if (!audioBuffer || audioBuffer.length === 0) {
            throw new Error('Decoded audio buffer is empty');
        }
        // Update runtime info: native decode succeeded
        const info = detectRuntime();
        info.audio = 'native decode';
        updateRuntimeBadge(info);
    } catch (decodeErr) {
        console.warn('decodeAudioData failed, trying MediaRecorder fallback:', decodeErr.message);
        onProgress(30, 'Playing video to capture audio...');
        // Strategy 2: play video through a <video> element and capture via MediaRecorder
        try {
            audioBuffer = await captureAudioFromVideo(videoFile, onProgress);
            // Update runtime info: used MediaRecorder fallback
            const info = detectRuntime();
            info.audio = 'MediaRecorder capture';
            updateRuntimeBadge(info);
        } catch (captureErr) {
            console.error('MediaRecorder fallback also failed:', captureErr);
            // Strategy 3: last resort — try decodeAudioData on just the audio
            // portion (some mobile browsers handle audio-only files but not video)
            throw new Error('Could not extract audio from this video on this browser. '
                + 'Try the sample button to test with generated audio, '
                + 'or use a different browser (Chrome desktop recommended).');
        }
    }

    onProgress(70, 'Resampling to 16kHz...');

    // Get raw PCM data (mono mix)
    const numChannels = audioBuffer.numberOfChannels;
    const originalRate = audioBuffer.sampleRate;
    const originalLength = audioBuffer.length;
    const duration = originalLength / originalRate;

    // Mix down to mono if needed
    let monoData;
    if (numChannels === 1) {
        monoData = audioBuffer.getChannelData(0);
    } else {
        monoData = new Float32Array(originalLength);
        for (let ch = 0; ch < numChannels; ch++) {
            const channelData = audioBuffer.getChannelData(ch);
            for (let i = 0; i < originalLength; i++) {
                monoData[i] += channelData[i] / numChannels;
            }
        }
    }

    // Resample to 16kHz using linear interpolation
    const targetRate = 16000;
    const targetLength = Math.floor(duration * targetRate);
    const resampled = new Float32Array(targetLength);
    const ratio = originalLength / targetLength;
    for (let i = 0; i < targetLength; i++) {
        const srcIdx = i * ratio;
        const idx1 = Math.floor(srcIdx);
        const idx2 = Math.min(idx1 + 1, originalLength - 1);
        const frac = srcIdx - idx1;
        resampled[i] = monoData[idx1] * (1 - frac) + monoData[idx2] * frac;
    }

    onProgress(100, 'Audio extracted!');

    await audioCtx.close();

    return {
        samples: resampled,
        sampleRate: targetRate,
    };
}

// Fallback: capture audio from a video element using MediaRecorder
async function captureAudioFromVideo(videoFile, onProgress) {
    return new Promise((resolve, reject) => {
        const video = document.createElement('video');
        video.muted = true;   // Mute to avoid speaker feedback
        video.playsInline = true;
        video.preload = 'auto';
        video.crossOrigin = 'anonymous';

        const chunks = [];
        let timeoutId;
        let cleanup = () => {
            clearTimeout(timeoutId);
            video.remove();
            URL.revokeObjectURL(video.src);
        };

        video.onloadedmetadata = async () => {
            const duration = video.duration;
            if (!duration || !isFinite(duration) || duration <= 0) {
                cleanup();
                reject(new Error('Could not determine video duration'));
                return;
            }

            onProgress(40, 'Video loaded, capturing audio...');

            try {
                const audioCtx = await createActiveAudioContext();

                // Some mobile browsers don't support createMediaElementSource
                if (!audioCtx.createMediaElementSource) {
                    cleanup();
                    audioCtx.close();
                    reject(new Error('createMediaElementSource not available on this browser'));
                    return;
                }

                const source = audioCtx.createMediaElementSource(video);
                const dest = audioCtx.createMediaStreamDestination();
                source.connect(dest);

                // Pick audio format supported by the browser
                let mimeType = 'audio/webm';
                if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
                    mimeType = 'audio/webm;codecs=opus';
                } else if (MediaRecorder.isTypeSupported('audio/mp4')) {
                    mimeType = 'audio/mp4';
                }

                const recorder = new MediaRecorder(dest.stream, { mimeType });

                recorder.ondataavailable = (e) => {
                    if (e.data.size > 0) chunks.push(e.data);
                };

                recorder.onstop = async () => {
                    clearTimeout(timeoutId);
                    const recorded = new Blob(chunks, { type: mimeType });

                    if (chunks.length === 0) {
                        cleanup();
                        audioCtx.close();
                        reject(new Error('No audio data captured — video may have no audio track'));
                        return;
                    }

                    onProgress(60, 'Decoding captured audio...');
                    try {
                        const buf = await recorded.arrayBuffer();
                        // Ensure context is active before decode
                        if (audioCtx.state === 'suspended') await audioCtx.resume();
                        const decoded = await audioCtx.decodeAudioData(buf);
                        cleanup();
                        audioCtx.close();
                        resolve(decoded);
                    } catch (decodeErr) {
                        cleanup();
                        audioCtx.close();
                        reject(new Error('Could not decode captured audio: ' + decodeErr.message));
                    }
                };

                recorder.onerror = () => {
                    cleanup();
                    reject(new Error('MediaRecorder error during capture'));
                };

                recorder.start(1000); // Collect data every second
                video.play().catch((playErr) => {
                    cleanup();
                    reject(new Error('Could not play video for capture: ' + playErr.message));
                });

                // Safety timeout: video duration + 30s buffer
                timeoutId = setTimeout(() => {
                    if (recorder.state === 'recording') {
                        recorder.stop();
                    }
                }, (duration + 30) * 1000);

                video.onended = () => {
                    if (recorder.state === 'recording') {
                        recorder.stop();
                    }
                };

            } catch (err) {
                cleanup();
                reject(new Error('Capture setup failed: ' + err.message));
            }
        };

        video.onerror = (e) => {
            const mediaError = video.error;
            const msg = mediaError
                ? `Code ${mediaError.code}: ${mediaError.message}`
                : 'Could not load video for audio capture';
            reject(new Error(msg));
        };

        video.src = URL.createObjectURL(videoFile);
    });
}

// ─── Pipeline: AI Transcription ──────────────────────────────────────────────

// Timeout a promise after `ms` milliseconds with a custom error
function withTimeout(promise, ms, timeoutMsg) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMsg)), ms);
    });
    return Promise.race([
        promise.finally(() => clearTimeout(timer)),
        timeout,
    ]);
}

async function transcribeAudio(audioData, onProgress) {
    onProgress(5, 'Loading AI model (Whisper tiny)...');
    setStatus('loading-model', 5, 'Downloading AI model (~40MB, cached after first use)...');

    await loadTransformers();

    // Re-detect backend now that Transformers.js is loaded (may have selected WebGPU vs WASM)
    try {
        updateRuntimeBadge(detectRuntime());
    } catch (e) {
        // Non-critical
    }

    onProgress(30, 'Initializing transcription pipeline...');

    let pipe;
    try {
        // Show which model file is being loaded for visibility
        let lastFile = '';
        let downloadStart = Date.now();
        pipe = await withTimeout(
            pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny.en', {
                progress_callback: (progress) => {
                    if (progress.status === 'progress' && progress.file) {
                        if (progress.file !== lastFile) {
                            lastFile = progress.file;
                            downloadStart = Date.now();
                        }
                        const percent = 30 + Math.round(progress.progress * 40);
                        const elapsed = Math.round((Date.now() - downloadStart) / 1000);
                        setStatus('loading-model', percent,
                            `Loading ${progress.file}... (${elapsed}s)`);
                    }
                    console.log('[Transformers]', progress.status, progress.file || '');
                },
            }),
            120000,
            'Loading the AI model timed out. '
            + 'This device may not have enough memory for the Whisper model. '
            + 'Try a desktop browser instead.'
        );
    } catch (loadErr) {
        console.error('Pipeline init error:', loadErr);
        throw new Error('Failed to load the AI model. '
            + (loadErr.message?.includes('timed out')
                ? 'This device may not have enough memory. Try a desktop browser.'
                : loadErr.message));
    }

    // ── Manual chunking with yield between chunks ──
    // The single pipe() call with chunk_length_s blocks the main thread,
    // preventing any DOM repaints — so progress never shows and the page
    // appears frozen. Instead we split the audio manually, process each
    // chunk individually, and yield to the browser between them.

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

            // Yield to browser so DOM repaints with real progress
            await new Promise(r => setTimeout(r, 10));

            const result = await pipe(data, {
                // No internal chunking — we already chunked manually
                return_timestamps: true,
            });
            return result.chunks;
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
        throw new Error('Transcription failed during chunk processing: ' + chunkErr.message);
    }
}

// ─── Estimate Audio Duration ─────────────────────────────────────────────────

async function estimateAudioDuration(blob) {
    return new Promise((resolve) => {
        const audio = new Audio();
        audio.onloadedmetadata = () => {
            resolve(audio.duration);
            URL.revokeObjectURL(audio.src);
        };
        audio.onerror = () => {
            // Fallback: estimate from WAV header
            blob.arrayBuffer().then(buf => {
                const duration = estimateDurationFromWav(buf);
                resolve(Math.round(duration) || 0);
            }).catch(() => resolve(0));
        };
        audio.src = URL.createObjectURL(blob);
    });
}

// ─── Main Pipeline ───────────────────────────────────────────────────────────

async function runPipeline(videoFile) {
    hideError();
    state.videoFile = videoFile;

    try {
        // Step 1: Extract audio
        setStatus('extracting', 0, 'Decoding video audio...');
        const audioData = await extractAudio(videoFile, (pct, label) => {
            setStatus('extracting', pct, label);
        });

        state.audioBlob = audioData;

        // Step 2: Transcribe
        const result = await transcribeAudio(audioData, (pct, label) => {
            setStatus('transcribing', pct, label);
        });

        state.transcription = result;
        state.subtitles = result.subtitles;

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
    const url = URL.createObjectURL(blob);
    dom.downloadBtn.href = url;
    dom.downloadBtn.download = `subtitles.${format}`;

    // Copy button copies content
    dom.copyBtn.dataset.content = content;
}

// The `<track>` element handles proper in-video captions natively.

// ─── UI Event Handlers ───────────────────────────────────────────────────────

// File input
dom.fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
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

// ─── Sample Video Generation ─────────────────────────────────────────────────

async function generateSampleAudio() {
    hideError();
    dom.dropText.textContent = '🎵 Generating sample audio...';

    try {
        const sampleRate = 16000;
        const duration = 6;
        const length = sampleRate * duration;
        const offlineCtx = new OfflineAudioContext(1, length, sampleRate);

        // Generate a tone sequence that sounds speech-like
        // The tones create distinct formants at different frequencies
        const osc = offlineCtx.createOscillator();
        const gain = offlineCtx.createGain();
        const now = offlineCtx.currentTime;

        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(180, now);       // Baseline (vowel-like)
        osc.frequency.linearRampToValueAtTime(280, now + 0.5);
        osc.frequency.linearRampToValueAtTime(200, now + 1.0);
        osc.frequency.linearRampToValueAtTime(350, now + 1.5);
        osc.frequency.linearRampToValueAtTime(250, now + 2.0);
        osc.frequency.linearRampToValueAtTime(400, now + 2.5);
        osc.frequency.linearRampToValueAtTime(300, now + 3.0);
        osc.frequency.linearRampToValueAtTime(500, now + 3.5);
        osc.frequency.linearRampToValueAtTime(220, now + 4.0);
        osc.frequency.linearRampToValueAtTime(380, now + 4.5);
        osc.frequency.linearRampToValueAtTime(450, now + 5.0);
        osc.frequency.linearRampToValueAtTime(200, now + 5.5);

        // Envelope: gentle attack/decay on each syllable
        gain.gain.setValueAtTime(0, now);
        gain.gain.linearRampToValueAtTime(0.4, now + 0.05);
        gain.gain.setValueAtTime(0.35, now + 0.4);
        gain.gain.linearRampToValueAtTime(0, now + 0.55);
        gain.gain.setValueAtTime(0.4, now + 0.7);
        gain.gain.linearRampToValueAtTime(0, now + 0.9);
        gain.gain.setValueAtTime(0.35, now + 1.1);
        gain.gain.linearRampToValueAtTime(0, now + 1.3);
        gain.gain.setValueAtTime(0.4, now + 1.5);
        gain.gain.linearRampToValueAtTime(0, now + 1.7);
        // ... continue pulsations for 6 seconds
        for (let t = 1.8; t < duration; t += 0.55) {
            gain.gain.setValueAtTime(0.35, now + t);
            gain.gain.linearRampToValueAtTime(0, now + t + 0.25);
        }

        osc.connect(gain);
        gain.connect(offlineCtx.destination);
        osc.start(now);
        osc.stop(now + duration);

        const renderedBuffer = await offlineCtx.startRendering();
        const audioData = renderedBuffer.getChannelData(0);

        // Encode as WAV
        const wavBuffer = encodeWav(audioData, sampleRate);
        const blob = new Blob([wavBuffer], { type: 'audio/wav' });

        const filename = 'sample-audio.wav';
        const file = new File([blob], filename, { type: 'audio/wav' });

        dom.dropText.textContent = '🎵 Sample audio generated (6s)';
        runPipeline(file);

    } catch (err) {
        console.error('Sample generation error:', err);
        showError(`Could not generate sample audio: ${err.message}. Try uploading a file instead.`);
    }
}

function encodeWav(samples, sampleRate) {
    const numChannels = 1;
    const bitsPerSample = 16;
    const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
    const blockAlign = numChannels * (bitsPerSample / 8);
    const dataSize = samples.length * (bitsPerSample / 8);
    const bufferSize = 44 + dataSize;
    const buffer = new ArrayBuffer(bufferSize);
    const view = new DataView(buffer);

    // RIFF header
    writeString(view, 0, 'RIFF');
    view.setUint32(4, bufferSize - 8, true);
    writeString(view, 8, 'WAVE');

    // fmt chunk
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);           // PCM
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);

    // data chunk
    writeString(view, 36, 'data');
    view.setUint32(40, dataSize, true);

    // Write samples (16-bit PCM)
    let offset = 44;
    for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        offset += 2;
    }

    return buffer;
}

function writeString(view, offset, str) {
    for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
    }
}

// ─── File Validation ─────────────────────────────────────────────────────────

function handleFile(file) {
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
    runPipeline(file);
}

// ─── Reset ───────────────────────────────────────────────────────────────────

function resetAll() {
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
        generateSampleAudio();
    });

    // ─── Sample URL link in hint text ───────────────────────────────────
    dom.sampleUrlLink.addEventListener('click', (e) => {
        e.preventDefault();
        generateSampleAudio();
    });

    // Detect and display runtime backend info
    try {
        updateRuntimeBadge(detectRuntime());
    } catch (e) {
        console.warn('Could not update runtime badge:', e);
    }

    resetAll();
});
