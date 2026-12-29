// tests/integration/models/model-runtime-convergence.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { installedDataRegistry } from '../../../app/src/data/catalogue.js';
import { executeBrowserModel } from '../../../app/src/execution/browser.js';
import { openOnnx } from '../../../app/src/execution/onnx.js';
import { isTensorMap } from '../../../app/src/execution/tensors.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { acquireBitmap } from '../../../app/src/media/shared-bitmap.js';
import { runSavedModel } from '../../../app/src/models/run.js';
import { OnnxProvider } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/onnx.js';
import { BrowserLayoutRuntime } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/layout-runtime.js';
import {
    decodeLayoutPrediction,
    defaultLayoutSpec,
    prepareLayoutInput,
} from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/layout-input.js';
import {
    layoutModelDefinition,
    layoutPrediction,
} from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/layout-workflow.js';
import { canStoreArtifact } from '../../../app/src/results/layers.js';
import { framePredictionLayers } from '../../../app/src/viewers/predictions.js';

const signal = () => new AbortController().signal;
const graph = new Blob(['mock graph']);
const sample = {
    name: 'page.png',
    mime: 'image/png',
    blob: new Blob(['page'], { type: 'image/png' }),
};
const rows = [0.25, 0.125, 0.75, 0.625, 0.875, 1, 0.125, 0.125, 0.25, 0.25, 0.375, 0];
const spec = {
    ...defaultLayoutSpec,
    width: 8,
    height: 8,
    options: [
        {
            key: 'score',
            label: 'Threshold',
            type: 'number',
            default: 0.5,
            min: 0,
            max: 1,
            binding: { kind: 'layout-threshold' },
        },
        {
            key: 'strength',
            label: 'Strength',
            type: 'number',
            default: 1,
            min: 0,
            max: 3,
            step: 1,
            binding: { kind: 'tensor', input: 'strength', dtype: 'float32', shape: [1] },
        },
    ],
};
class Tensor {
    constructor(dtype, data, dims) {
        Object.assign(this, { dtype, data, dims });
    }
}
function mockRuntime({
    failGPU = false,
    inputNames = ['image', 'strength'],
    outputNames = ['regions', 'extra'],
} = {}) {
    const created = [],
        released = [],
        feeds = [];
    return {
        created,
        released,
        feeds,
        Tensor,
        InferenceSession: {
            async create(_bytes, { executionProviders: [backend] }) {
                created.push(backend);
                return {
                    inputNames,
                    outputNames,
                    async run(input) {
                        feeds.push(input);
                        if (failGPU && backend === 'webgpu') throw Error('GPU failed');
                        return {
                            regions: new Tensor('float32', Float32Array.from(rows), [1, 2, 6]),
                            extra: new Tensor('int64', BigInt64Array.of(1n), [1]),
                        };
                    },
                    async release() {
                        released.push(backend);
                    },
                };
            },
        },
    };
}
function rasterFixture(t) {
    const oldBitmap = globalThis.createImageBitmap,
        oldCanvas = globalThis.OffscreenCanvas;
    let closed = 0;
    const rgba = (width, height) => new Uint8ClampedArray(width * height * 4).fill(64);
    globalThis.createImageBitmap = async () => ({
        width: 100,
        height: 50,
        close() {
            closed++;
        },
    });
    globalThis.OffscreenCanvas = class {
        constructor(width, height) {
            this.width = width;
            this.height = height;
        }
        getContext() {
            return {
                fillRect() {},
                drawImage() {},
                getImageData: () => ({ data: rgba(this.width, this.height) }),
            };
        }
    };
    t.after(() => {
        globalThis.createImageBitmap = oldBitmap;
        globalThis.OffscreenCanvas = oldCanvas;
    });
    return { rgba, closed: () => closed };
}

test('typed runtime tensors support 800×800 layout inputs without changing persisted JSON limits', async (t) => {
    const raster = rasterFixture(t);
    const { tensors, context } = await prepareLayoutInput(sample, defaultLayoutSpec, {}, signal());
    assert.equal(tensors.image.data.length, 1_920_000);
    assert(tensors.image.data instanceof Float32Array);
    assert(isTensorMap(tensors));
    assert.equal(context.sourceHash, await hashBlob(sample.blob));
    assert.equal(raster.closed(), 0);
    for (let i = 0; i < 6; i++) {
        const lease = await acquireBitmap(new Blob([String(i)]));
        lease.release();
    }
    await Promise.resolve();
    assert.equal(raster.closed(), 1);
    const contract = installedDataRegistry().get('tensor.map');
    assert.equal(contract.jsonExport(tensors), undefined);
    assert(!canStoreArtifact({ type: 'tensor.map', value: tensors }));
    const small = { x: { dtype: 'float32', shape: [2], data: Float32Array.of(1, 2) } };
    const historical = contract.jsonExport(small)();
    assert.deepEqual(historical.x.data, [1, 2]);
    assert(canStoreArtifact({ type: 'tensor.map', value: historical }));
    assert(!isTensorMap({ x: { ...small.x, data: Int32Array.of(1, 2) } }));
    assert(!isTensorMap({ x: { ...small.x, data: Float32Array.of(NaN, 2) } }));
    assert(!isTensorMap({ x: { ...small.x, data: new Array(2) } }));
    assert(!isTensorMap({ x: { ...small.x, shape: [1_000_001], data: new Array(1_000_001) } }));
});

test('shared ONNX session pins bytes, selects outputs and preserves explicit fallback policies', async () => {
    const runtime = mockRuntime({ failGPU: true });
    const sha256 = await hashBlob(graph);
    const binding = {
        graph,
        backend: 'auto',
        expectedHash: sha256,
        inputNames: ['image', 'strength'],
        outputNames: ['regions'],
    };
    const input = {
        image: { dtype: 'float32', shape: [1], data: [1] },
        strength: { dtype: 'float32', shape: [1], data: [2] },
    };
    await assert.rejects(
        openOnnx(runtime, { ...binding, expectedHash: 'a'.repeat(64) }, signal()),
        /checksum mismatch/,
    );
    assert.equal(runtime.created.length, 0);
    const strict = await openOnnx(runtime, binding, signal());
    await assert.rejects(strict.run(input, signal()), /GPU failed/);
    await strict.dispose();
    const init = new AbortController(),
        session = await openOnnx(runtime, { ...binding, retryInference: true }, init.signal);
    init.abort();
    const result = await session.run(input, signal());
    assert.equal(result.backend, 'wasm');
    assert.equal(result.sha256, sha256);
    assert.deepEqual(result.tensors.regions.data, rows);
    assert.equal(session.info().fallbackReason, 'GPU failed');
    assert.deepEqual(runtime.created, ['webgpu', 'webgpu', 'wasm']);
    assert.equal(runtime.feeds[1], runtime.feeds[2]);
    await session.dispose();
    await session.dispose();
    assert.deepEqual(runtime.released, ['webgpu', 'webgpu', 'wasm']);
    await assert.rejects(session.run(input, signal()), /closed/);
    await assert.rejects(
        openOnnx(runtime, { ...binding, backend: 'wasm', inputNames: ['wrong'] }, signal()),
        /tensor names/,
    );
    assert.equal(runtime.released.at(-1), 'wasm');
});

test('layout Flow matches historical native decoding and preserves pinned model and page provenance', async (t) => {
    const raster = rasterFixture(t),
        runtime = mockRuntime(),
        sha256 = await hashBlob(graph),
        options = { score: 0.7, strength: 2 };
    const native = new OnnxProvider(runtime, spec);
    await native.load(await graph.arrayBuffer(), false);
    const previous = await native.predict(raster.rgba(8, 8), [], null, null, options);
    await native.dispose();
    const model = { definition: layoutModelDefinition(spec, options, 'wasm', sha256), graph };
    const run = await runSavedModel(
        model,
        sample,
        createNodeRegistry(),
        {
            async browser(g, tensors, backend, s) {
                const session = await openOnnx(
                    runtime,
                    { graph: g, backend, outputNames: ['regions'] },
                    s,
                );
                try {
                    return await session.run(tensors, s);
                } finally {
                    await session.dispose();
                }
            },
            async chelys() {
                throw Error('unexpected');
            },
        },
        signal(),
    );
    const current = layoutPrediction(run);
    assert.deepEqual(current.regions, previous.regions);
    assert.equal(current.regions.length, 1);
    assert.deepEqual(current.model, { sha256, backend: 'wasm' });
    assert.deepEqual(runtime.feeds[0].image.data, runtime.feeds[1].image.data);
    assert.equal(runtime.feeds[1].strength.data[0], 2);
    const pdf = { name: 'document.pdf', mime: 'application/pdf', blob: new Blob(['pdf']) };
    const frame = {
        source: pdf,
        input: sample,
        sourceHash: await hashBlob(pdf.blob),
        frameHash: await hashBlob(sample.blob),
        page: 2,
        timeMs: 12,
        width: 100,
        height: 50,
    };
    const layers = await framePredictionLayers(run, 'Layout', frame, pdf);
    assert.equal(layers.length, 1);
    assert.equal(layers[0].annotations[0].page, 2);
    assert.equal(layers[0].annotations[0].frameInput.hash, frame.frameHash);
    assert(canStoreArtifact({ type: 'document.layout-prediction', value: current }));
    const { context } = await prepareLayoutInput(sample, spec, options, signal());
    assert.throws(
        () =>
            decodeLayoutPrediction(
                { regions: { dtype: 'float32', shape: [1], data: [1] } },
                context,
                { sha256, backend: 'wasm' },
            ),
        /layout output/,
    );
    await assert.rejects(
        prepareLayoutInput(sample, spec, { unknown: 1 }, signal()),
        /Unknown provider option/,
    );
});

test('native activation, sequential inference and finite inference share one worker protocol with cancellation', async (t) => {
    rasterFixture(t);
    const original = globalThis.Worker,
        workers = [];
    let hold = false,
        posted;
    const sha256 = await hashBlob(graph);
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
                posted?.();
                return;
            }
            queueMicrotask(() =>
                this.onmessage?.({
                    data: {
                        result: {
                            backend: 'wasm',
                            sha256,
                            ...(message.prepare
                                ? { inputNames: ['image', 'strength'], outputNames: ['regions'] }
                                : {
                                      tensors: {
                                          regions: {
                                              dtype: 'float32',
                                              shape: [1, 2, 6],
                                              data: rows,
                                          },
                                      },
                                  }),
                        },
                    },
                }),
            );
        }
    };
    const runtime = new BrowserLayoutRuntime();
    t.after(() => {
        runtime.dispose();
        globalThis.Worker = original;
    });
    await runtime.load(await graph.arrayBuffer(), spec, false, sha256);
    const first = workers[0];
    assert(first.messages[0].initialize);
    assert(first.messages[0].prepare);
    assert.equal(first.messages[0].request.expectedHash, sha256);
    await runtime.predict(sample, {}, signal());
    await runtime.predict(sample, { score: 0.2 }, signal());
    assert.equal(workers.length, 1);
    assert.equal(first.messages.length, 3);
    assert(!first.messages[1].initialize);
    assert(!('graph' in first.messages[1].request));
    const abort = new AbortController();
    let done;
    const sent = new Promise((resolve) => {
        done = resolve;
    });
    posted = done;
    hold = true;
    const pending = runtime.predict(sample, {}, abort.signal);
    await sent;
    abort.abort();
    await assert.rejects(pending, /abort/i);
    assert.equal(first.terminated, 1);
    hold = false;
    await runtime.predict(sample, {}, signal());
    assert.equal(workers.length, 2);
    assert(workers[1].messages[0].initialize);
    runtime.dispose();
    assert.equal(workers[1].terminated, 1);
    await executeBrowserModel(
        { graph, backend: 'wasm', tensors: { image: { dtype: 'float32', shape: [1], data: [1] } } },
        signal(),
    );
    assert.equal(workers.length, 3);
    assert.equal(workers[2].url, first.url);
    assert.equal(workers[2].terminated, 1);
});
