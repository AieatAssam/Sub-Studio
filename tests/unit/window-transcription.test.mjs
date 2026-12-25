// Unit tests: transcribeWindows (long media → one ordered list of cues)
// Run: node tests/unit/window-transcription.test.mjs

import fs from 'node:fs';
import { transcribeWindows } from '../../subtitle-utils.js';

let passed = 0;
let failed = 0;

function assert(condition, label) {
    if (condition) {
        console.log(`  ✅ PASS: ${label}`);
        passed++;
    } else {
        console.log(`  ❌ FAIL: ${label}`);
        failed++;
    }
}

const RATE = 100; // Low sample rate keeps the fakes fast
const LINE = 2.7; // Does not divide 30, so lines straddle window edges

// Constant-level audio, with optional quiet ranges [from, to) in seconds
function makeAudio(duration, quiet = []) {
    const samples = new Float32Array(Math.round(duration * RATE)).fill(0.5);
    for (const [from, to] of quiet) samples.fill(0, from * RATE, to * RATE);
    return samples;
}

function makeLines(duration) {
    const lines = [];
    for (let k = 0; k * LINE < duration - 0.01; k++) {
        lines.push({ start: k * LINE, end: Math.min((k + 1) * LINE, duration), text: `line${k}` });
    }
    return lines;
}

// Fake model. A line running past the window is reported according to `cut`:
//   'null' → no end time, 'edge' → ends at the window edge, 'omit' → left out.
function fakeModel(lines, cut) {
    return async (data, start) => {
        const end = start + data.length / RATE;
        const out = [];
        for (const l of lines) {
            if (l.end <= start + 0.05 || l.start >= end - 0.05) continue;
            const isCut = l.end > end + 0.05;
            if (isCut && cut === 'omit') continue;
            out.push({
                timestamp: [Math.max(0, l.start - start),
                    isCut ? (cut === 'null' ? null : end - start) : l.end - start],
                text: ` ${l.text}`,
            });
        }
        return out;
    };
}

function isOrdered(cues, duration) {
    return cues.every((c, i) => c.timestamp[0] < c.timestamp[1]
        && c.timestamp[1] <= duration
        && (i === 0 || c.timestamp[0] >= cues[i - 1].timestamp[1]));
}

const textOf = (cues) => cues.map(c => c.text.trim()).join(' ');

console.log('\n🧪 transcribeWindows — every line once, in order');
for (const duration of [12, 30, 35, 48, 60, 62, 200]) {
    for (const cut of ['null', 'edge', 'omit']) {
        const lines = makeLines(duration);
        const cues = await transcribeWindows(makeAudio(duration), RATE, fakeModel(lines, cut));
        assert(textOf(cues) === lines.map(l => l.text).join(' '), `${duration}s, cut=${cut}: no line lost or repeated`);
        assert(isOrdered(cues, duration), `${duration}s, cut=${cut}: ordered and inside the media`);
        assert(cues.every((c, i) => Math.abs(c.timestamp[0] - lines[i].start) < 0.02
            && Math.abs(c.timestamp[1] - lines[i].end) < 0.02), `${duration}s, cut=${cut}: times match the audio`);
    }
}

console.log('\n🧪 transcribeWindows — short media uses one window');
{
    let calls = 0;
    const model = fakeModel(makeLines(12), 'null');
    await transcribeWindows(makeAudio(12), RATE, (...args) => { calls++; return model(...args); });
    assert(calls === 1, 'One model call for 12s');
}

console.log('\n🧪 transcribeWindows — missing end times');
{
    const cues = await transcribeWindows(makeAudio(40), RATE,
        async (data, start) => [{ timestamp: [0, null], text: ` from ${start}` }]);
    assert(JSON.stringify(cues.map(c => c.timestamp)) === '[[0,30],[30,40]]',
        `No end time lasts to the window end, offset added once — got ${JSON.stringify(cues)}`);
}
{
    const cues = await transcribeWindows(makeAudio(10), RATE, async () => [
        { timestamp: [0, null], text: 'a' }, { timestamp: [4, 6], text: 'b' }]);
    assert(cues[0].timestamp[1] === 4, 'No end time mid-window lasts to the next line');
}

console.log('\n🧪 transcribeWindows — odd model output');
{
    const cues = await transcribeWindows(makeAudio(10), RATE, async () => [
        { timestamp: [0, 5], text: 'a' }, { timestamp: [3, 4], text: 'b' }, { timestamp: [5, 25], text: 'c' }]);
    assert(textOf(cues) === 'a b c' && isOrdered(cues, 10), 'Overlapping and overlong times are tidied, text kept');
}
{
    let calls = 0;
    const cues = await transcribeWindows(makeAudio(80), RATE, async () => { calls++; return []; });
    assert(cues.length === 0 && calls === 3, 'Windows without speech move on');
}
{
    let calls = 0;
    await transcribeWindows(makeAudio(60), RATE,
        async () => { calls++; return [{ timestamp: [0, 0], text: 'x' }]; });
    assert(calls <= 60, 'Always finishes when the model makes no progress');
}

console.log('\n🧪 transcribeWindows — pauses');
{
    const starts = [];
    const cues = await transcribeWindows(makeAudio(80, [[10, 55]]), RATE, async (data, start) => {
        starts.push(start);
        return start < 10
            ? [{ timestamp: [0, 10], text: 'before' }]
            : [{ timestamp: [0, 80 - start], text: 'after' }];
    });
    assert(starts.length === 2 && Math.abs(starts[1] - 55) < 0.4, `Skips a long silence — windows at ${starts}`);
    assert(textOf(cues) === 'before after', 'Keeps speech on both sides of it');
}
{
    let calls = 0;
    await transcribeWindows(makeAudio(20, [[12, 20]]), RATE,
        async () => { calls++; return [{ timestamp: [0, 12], text: 'x' }]; });
    assert(calls === 1, 'Does not transcribe a silent ending again');
}

{
    const cues = await transcribeWindows(makeAudio(20), RATE, async () => [
        { timestamp: [0, 8], text: ' [BLANK_AUDIO]' }, { timestamp: [8, 20], text: ' hello' }]);
    assert(textOf(cues) === 'hello' && cues[0].timestamp[0] === 8, 'Silence markers are not subtitles');
}

{
    const samples = makeAudio(20).fill(0.05, 12 * RATE);
    const cues = await transcribeWindows(samples, RATE, async (data, start) => start === 0
        ? [{ timestamp: [0, 12], text: ' loud' }] : [{ timestamp: [0, 20 - start], text: ' soft' }]);
    assert(textOf(cues) === 'loud soft', 'Keeps a soft-spoken ending the model left out');
}

console.log('\n🧪 transcribeWindows — app.js copy');
{
    const read = (name) => fs.readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
    const source = (js) => js.match(/async function transcribeWindows[\s\S]*?\n}\n/)?.[0];
    assert(source(read('app.js')) === source(read('subtitle-utils.js')) && !!source(read('app.js')),
        'app.js ships the same code as subtitle-utils.js');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
