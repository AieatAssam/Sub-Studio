/* subtitle-utils.js — Pure formatting & generation functions
 * No DOM, no CDN imports. Testable in Node.js or the browser.
 */

// ─── Time Formatting ─────────────────────────────────────────────────────────
// Uses integer arithmetic to avoid IEEE 754 floating point drift.

export function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return '00:00:00,000';
    const totalMs = Math.round(seconds * 1000);
    if (totalMs < 0) return '00:00:00,000';
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const cs = totalMs % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(cs).padStart(3, '0')}`;
}

export function formatTimeVTT(seconds) {
    if (!Number.isFinite(seconds)) return '00:00:00.000';
    const totalMs = Math.round(seconds * 1000);
    if (totalMs < 0) return '00:00:00.000';
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const cs = totalMs % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(3, '0')}`;
}

// ─── Subtitle Format Generators ──────────────────────────────────────────────

export function generateSRT(subtitles) {
    return subtitles.map((sub, i) => {
        return `${i + 1}\n${formatTime(sub.start)} --> ${formatTime(sub.end)}\n${sub.text}\n`;
    }).join('\n');
}

export function generateVTT(subtitles) {
    return 'WEBVTT\n\n' + subtitles.map((sub) => {
        return `${formatTimeVTT(sub.start)} --> ${formatTimeVTT(sub.end)}\n${sub.text}`;
    }).join('\n\n');
}

export function generateTXT(subtitles) {
    return subtitles.map((sub) => {
        const start = formatTime(sub.start);
        const end = formatTime(sub.end);
        return `[${start} --> ${end}] ${sub.text}`;
    }).join('\n');
}

export function generatePreview(subtitles) {
    return subtitles.map((sub, i) => {
        const start = formatTimeVTT(sub.start);
        const end = formatTimeVTT(sub.end);
        return `${start} --> ${end}\n${sub.text}`;
    }).join('\n\n');
}

// ─── File Validation ─────────────────────────────────────────────────────────

export function isValidVideoFile(file) {
    const videoTypes = ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-msvideo',
                        'video/x-matroska', 'video/mkv'];
    const ext = (file.name || '').split('.').pop()?.toLowerCase();
    const videoExts = ['mp4', 'webm', 'ogv', 'ogg', 'mov', 'avi', 'mkv', 'm4v', 'flv', 'wmv'];
    return videoTypes.includes(file.type) || videoExts.includes(ext);
}

export function isAudioFile(file) {
    return file.type.startsWith('audio/');
}

export function isFileSizeValid(size) {
    return Number.isFinite(size) && size >= 0 && size <= 2 * 1024 * 1024 * 1024; // 2GB max
}

// ─── Edge Cases Helpers ──────────────────────────────────────────────────────

export function parseWhisperChunks(chunks) {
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
export async function transcribeWindows(samples, sampleRate, runWindow) {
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

export function estimateDurationFromWav(buffer) {
    if (!buffer || buffer.byteLength < 44) return 0;
    const view = new DataView(buffer);
    if (view.getUint32(0) !== 0x52494646) return 0; // not RIFF
    const dataSize = view.getUint32(4, true);
    const sampleRate = view.getUint32(24, true);
    const channels = view.getUint16(22, true);
    const bitsPerSample = view.getUint16(34, true);
    if (!sampleRate || !channels || !bitsPerSample) return 0;
    const dataBytes = dataSize - 36;
    const denom = sampleRate * channels * (bitsPerSample / 8);
    return denom > 0 ? dataBytes / denom : 0;
}
