// tests/contracts/viewers/visual-runtime-convergence.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { stagePredictions } from '../../../app/src/annotations/document.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { inputGeometry } from '../../../app/src/execution/model-image.js';
import { openOnnx } from '../../../app/src/execution/onnx.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { flowInputs } from '../../../app/src/flows/inputs.js';
import { eligibleSourceFlow, executeSampleFlow } from '../../../app/src/flows/source-run.js';
import { clearBitmapCache } from '../../../app/src/media/shared-bitmap.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';
import { AttentionEngine } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/engine.js';
import {
    defaultSpec,
    OnnxProvider,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/onnx.js';
import {
    decodeVisualFrame,
    prepareVisualFrame,
    visualModelFlow,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/visual-flow.js';
import { canStoreArtifact } from '../../../app/src/results/layers.js';
import { framePredictionLayers, predictionLayers } from '../../../app/src/viewers/predictions.js';

const signal = () => new AbortController().signal;
const graph = new Blob(['visual mock']);
const sample = {
    name: 'frame.png',
    mime: 'image/png',
    blob: new Blob(['image'], { type: 'image/png' }),
};
const base = { ...defaultSpec, width: 8, height: 8, resize: 'stretch' };
const next = {
    ...base,
    kind: 'next-fixation',
    historyInput: 'history',
    historyLength: 3,
    durationMs: true,
    durationScale: 10,
};
const scanpath = {
    ...base,
    kind: 'scanpath',
    sequenceMask: true,
    durationMs: true,
    durationScale: 10,
};
const temporal = {
    ...next,
    clipFrames: 2,
    clipFps: 10,
    audioInput: 'audio',
    audioRate: 8000,
    audioSamples: 128,
    options: [
        {
            key: 'strength',
            label: 'Strength',
            type: 'number',
            min: 0,
            max: 3,
            step: 1,
            default: 1,
            binding: { kind: 'tensor', input: 'strength', dtype: 'int32', shape: [1] },
        },
    ],
};
const rgba = () => Uint8ClampedArray.from({ length: 256 }, (_, i) => i % 256);
const frame = (overrides = {}) => ({
    rgba: rgba(),
    geometry: inputGeometry(8, 8, 8, 8),
    history: [],
    audio: null,
    clip: null,
    ...overrides,
});
const tensor = (data, shape) => ({ dtype: 'float32', data: Float32Array.from(data), shape });
class Tensor {
    constructor(dtype, data, dims) {
        Object.assign(this, { dtype, data, dims });
    }
}
function mockRuntime(inputs, output) {
    const feeds = [];
    return {
        feeds,
        Tensor,
        InferenceSession: {
            async create() {
                return {
                    inputNames: inputs,
                    outputNames: ['output'],
                    async run(input) {
                        feeds.push(input);
                        return { output: new Tensor('float32', output.data, output.shape) };
                    },
                    async release() {},
                };
            },
        },
    };
}
function fixture(t) {
    const oldDocument = globalThis.document,
        oldBitmap = globalThis.createImageBitmap,
        oldCanvas = globalThis.OffscreenCanvas;
    let closed = 0;
    class Canvas {
        constructor(width = 8, height = 8) {
            this.width = width;
            this.height = height;
        }
        getContext() {
            return {
                fillRect() {},
                drawImage() {},
                getImageData: () => ({
                    data: Uint8ClampedArray.from(
                        { length: this.width * this.height * 4 },
                        (_, i) => i % 256,
                    ),
                }),
            };
        }
    }
    globalThis.document = { createElement: () => new Canvas() };
    globalThis.OffscreenCanvas = Canvas;
    globalThis.createImageBitmap = async () => ({
        width: 8,
        height: 8,
        close() {
            closed++;
        },
    });
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.OffscreenCanvas = oldCanvas;
        globalThis.createImageBitmap = oldBitmap;
    });
    return { Canvas, closed: () => closed };
}
function execution(runtime, hash) {
    return {
        async browser(slot, tensors, backend, s) {
            assert.equal(slot, 'model');
            const session = await openOnnx(
                runtime,
                { graph, backend, expectedHash: hash, outputNames: ['output'] },
                s,
            );
            try {
                return await session.run(tensors, s);
            } finally {
                await session.dispose();
            }
        },
        async chelys() {
            throw Error('unexpected service');
        },
    };
}

test('host graph uses the same clip, audio, history and scalar tensors as the historical direct provider', async () => {
    const hash = await hashBlob(graph),
        registry = createNodeRegistry(),
        flow = visualModelFlow(temporal, { strength: 2 }, 'wasm', true);
    assert.deepEqual(flowInputs(flow, registry), ['visual-frame']);
    assert(!eligibleSourceFlow(flow, registry));
    const context = frame({
        history: [{ x: 0.25, y: 0.5 }],
        audio: Float32Array.from({ length: 128 }, (_, i) => i / 128),
        clip: Uint8Array.from({ length: 512 }, (_, i) => (i < 256 ? 64 : 128)),
    });
    const runtime = mockRuntime(
        ['input', 'history', 'audio', 'strength'],
        tensor([0.25, 0.75, 8], [1, 3]),
    );
    const legacy = new OnnxProvider(runtime, temporal);
    await legacy.load(await graph.arrayBuffer(), false);
    const old = await legacy.predict(context.rgba, context.history, context.audio, context.clip, {
        strength: 2,
    });
    await legacy.dispose();
    const run = await executeFlow(flow, registry, signal(), {
        inputs: { 'visual-frame': { type: 'attention.visual-frame', value: context } },
        models: execution(runtime, hash),
    });
    assert.deepEqual(run.outputs.get('decode').prediction.value, old);
    assert.deepEqual(old.fixation, { x: 0.25, y: 0.75, source: 'predicted', duration: 80 });
    assert.deepEqual(runtime.feeds[0], runtime.feeds[1]);
    assert.deepEqual(runtime.feeds[1].input.dims, [1, 3, 2, 8, 8]);
    assert.deepEqual(Array.from(runtime.feeds[1].history.data), [-1, -1, -1, -1, 0.25, 0.5]);
    assert.equal(runtime.feeds[1].strength.data[0], 2);
    assert.throws(
        () => prepareVisualFrame({ ...context, clip: null }, temporal, {}),
        /Complete temporal clip/,
    );
    assert.throws(
        () => prepareVisualFrame({ ...context, audio: Float32Array.of(1) }, temporal, {}),
        /invalid model audio/,
    );
    const bad = prepareVisualFrame(context, temporal, {});
    assert.throws(
        () => decodeVisualFrame({ output: tensor([2, 0], [1, 2]) }, bad.context),
        /Invalid next-fixation/,
    );
    await assert.rejects(
        executeFlow(flow, registry, signal(), { inputs: {}, models: execution(runtime, hash) }),
        /Invalid artifact/,
    );
    assert(!eligibleSourceFlow(visualModelFlow(temporal, {}, 'wasm', false), registry));
});

test('static visual recipes produce source-bound retained saliency, fixation and masked scanpath predictions', async (t) => {
    const raster = fixture(t),
        registry = createNodeRegistry(),
        hash = await hashBlob(graph),
        sourceHash = await hashBlob(sample.blob);
    const cases = [
        [base, tensor([0, 1, 2, 3], [1, 1, 2, 2]), ['input'], 'heatmap'],
        [next, tensor([0.5, 0.25, 4], [1, 3]), ['input', 'history'], 'fixation'],
        [
            scanpath,
            tensor([0.25, 0.5, 2, 1, 0.75, 0.5, 3, 1, 0, 0, 0, 0], [1, 3, 4]),
            ['input'],
            'scanpath',
        ],
    ];
    for (const [spec, output, inputs, geometry] of cases) {
        const builtin = builtinWorkflow(`visual-${spec.kind}`).flows[0];
        assert(eligibleSourceFlow(builtin, registry));
        const flow = visualModelFlow(spec, {}, 'wasm'),
            runtime = mockRuntime(inputs, output);
        const run = await executeSampleFlow(
            flow,
            registry,
            sample,
            signal(),
            execution(runtime, hash),
        );
        const artifact = run.outputs.get('retain').prediction;
        assert(canStoreArtifact(artifact));
        assert.equal(artifact.value.sourceHash, sourceHash);
        assert.equal(artifact.value.model.sha256, hash);
        const layers = predictionLayers(run, 'Model', sample, sourceHash);
        assert.equal(layers.length, 1);
        assert(layers[0].annotations.some((a) => a.geometry.type === geometry));
        const staged = stagePredictions([], layers[0].annotations, sourceHash);
        assert(staged.every((a) => a.reviewStatus === 'prediction'));
        assert.throws(
            () => predictionLayers(run, 'Model', sample, 'a'.repeat(64)),
            /another source/,
        );
        if (spec.kind === 'scanpath') {
            assert.deepEqual(
                artifact.value.scanpath.map((p) => p.duration),
                [20, 30],
            );
            assert.equal(artifact.value.scanpath.length, 2);
            const pdf = { name: 'doc.pdf', mime: 'application/pdf', blob: new Blob(['pdf']) };
            const frameInput = {
                source: pdf,
                input: sample,
                sourceHash: await hashBlob(pdf.blob),
                frameHash: sourceHash,
                page: 2,
                timeMs: 50,
                width: 8,
                height: 8,
            };
            const framed = await framePredictionLayers(run, 'Model', frameInput, pdf);
            assert.equal(framed[0].annotations[0].page, 2);
            assert.equal(framed[0].annotations[0].frameInput.hash, sourceHash);
            assert.equal(framed[0].annotations[0].endTimeMs, undefined);
        }
        if (spec.kind === 'next-fixation')
            assert.deepEqual(Array.from(runtime.feeds[0].history.data), Array(6).fill(-1));
    }
    await clearBitmapCache();
    assert.equal(raster.closed(), 1);
});

test('primary compatibility host reuses generic ONNX worker and commits replacement only after preparation', async (t) => {
    const raster = fixture(t),
        original = globalThis.Worker,
        workers = [],
        hash = await hashBlob(graph);
    let fail = false,
        hold = false,
        notify;
    globalThis.Worker = class {
        constructor(url) {
            this.url = String(url);
            this.messages = [];
            this.terminated = 0;
            workers.push(this);
        }
        terminate() {
            this.terminated++;
        }
        postMessage(message) {
            this.messages.push(message);
            if (hold) {
                notify?.();
                return;
            }
            queueMicrotask(() =>
                this.onmessage?.({
                    data: fail
                        ? { error: 'activation failed' }
                        : {
                              result: {
                                  backend: 'wasm',
                                  sha256: hash,
                                  ...(message.prepare
                                      ? {
                                            inputNames: ['input', 'history'],
                                            outputNames: ['output'],
                                        }
                                      : { tensors: { output: tensor([0.5, 0.25, 3], [1, 3]) } }),
                              },
                          },
                }),
            );
        }
    };
    const engine = new AttentionEngine();
    t.after(() => {
        engine.dispose();
        globalThis.Worker = original;
    });
    const canvas = new raster.Canvas();
    assert.equal((await engine.predict(canvas, [])).backend, 'CPU');
    assert.equal(workers.length, 0);
    await engine.load(await graph.arrayBuffer(), next, false, false, hash);
    const worker = workers[0];
    assert.match(worker.url, /stream-onnx-worker/);
    assert.equal(worker.messages[0].request.expectedHash, hash);
    const a = await engine.predict(canvas, [{ x: 0.25, y: 0.5 }]);
    assert.equal(a.fixation.duration, 30);
    assert.equal(engine.backend, 'wasm');
    await engine.predict(canvas, []);
    assert.equal(workers.length, 1);
    assert(!worker.messages[2].initialize);
    assert.deepEqual(
        Array.from(worker.messages[1].request.tensors.history.data),
        [-1, -1, -1, -1, 0.25, 0.5],
    );
    fail = true;
    await assert.rejects(
        engine.load(
            await graph.arrayBuffer(),
            { ...next, name: 'replacement' },
            false,
            false,
            hash,
        ),
        /activation failed/,
    );
    fail = false;
    assert.equal(engine.name, next.name);
    assert.equal(worker.terminated, 0);
    assert.equal(workers[1].terminated, 1);
    assert.equal((await engine.predict(canvas, [])).fixation.x, 0.5);
    hold = true;
    const posted = new Promise((resolve) => {
        notify = resolve;
    });
    const pending = engine.predict(canvas, []);
    await posted;
    assert.equal(await engine.predict(canvas, []), null);
    await engine.baseline();
    await assert.rejects(pending, /Disposed|cancelled/i);
    assert.equal(worker.terminated, 1);
    hold = false;
    assert.equal((await engine.predict(canvas, [])).backend, 'CPU');
    engine.dispose();
    await assert.rejects(engine.predict(canvas, []), /cancelled/);
});
