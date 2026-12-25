/* whisper-worker.js — Runs Whisper off the main thread, so the page stays responsive.
 *
 * In:  { type: 'load', device, useCache }   then   { type: 'run', samples }
 * Out: { type: 'progress', loaded, total }, { type: 'ready' }, { type: 'result', chunks },
 *      { type: 'error', message }
 */

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const MODEL = 'onnx-community/whisper-tiny.en';
const MODEL_FORMAT = {
    webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
    wasm: 'q8',
};

let transcribe;

async function load({ device, useCache }) {
    const { pipeline, env } = await import(TRANSFORMERS_URL);
    env.useBrowserCache = useCache;
    transcribe = await pipeline('automatic-speech-recognition', MODEL, {
        device,
        dtype: MODEL_FORMAT[device],
        progress_callback: ({ status, loaded, total }) => {
            if (status === 'progress_total') postMessage({ type: 'progress', loaded, total });
        },
    });
    postMessage({ type: 'ready' });
}

async function run({ samples }) {
    const { chunks } = await transcribe(samples, { return_timestamps: true });
    postMessage({ type: 'result', chunks });
}

onmessage = async ({ data }) => {
    try {
        await (data.type === 'load' ? load(data) : run(data));
    } catch (err) {
        // ONNX Runtime can throw a bare number
        postMessage({ type: 'error', message: err?.message || `Error code ${err}` });
    }
};
