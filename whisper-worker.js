/* whisper-worker.js — Runs Whisper off the main thread, so the page stays responsive.
 *
 * In:  { type: 'load', device, model, useCache }   then   { type: 'run', samples, language }
 * Out: { type: 'progress', loaded, total }, { type: 'ready' }, { type: 'result', chunks },
 *      { type: 'error', message }
 */

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const MODEL_FORMAT = {
    webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
    wasm: 'q8',
};

let transcribe;
let isEnglishOnly;

async function load({ device, model, useCache }) {
    const { pipeline, env } = await import(TRANSFORMERS_URL);
    env.useBrowserCache = useCache;
    isEnglishOnly = model.endsWith('.en');
    transcribe = await pipeline('automatic-speech-recognition', model, {
        device,
        dtype: MODEL_FORMAT[device],
        progress_callback: ({ status, loaded, total }) => {
            if (status === 'progress_total') postMessage({ type: 'progress', loaded, total });
        },
    });
    postMessage({ type: 'ready' });
}

async function run({ samples, language }) {
    const { chunks } = await transcribe(samples, {
        return_timestamps: true,
        ...(isEnglishOnly ? {} : { language, task: 'transcribe' }), // English-only models reject these
    });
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
