// tests/integration/models/model-execution.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { executeChelysMedia } from '../../../app/src/execution/chelys.js';
import { imageTensor } from '../../../app/src/execution/image-tensor.js';
import { runOnnx } from '../../../app/src/execution/onnx.js';
import { isTensorMap, parseTensors } from '../../../app/src/execution/tensors.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { addNode, connect, parseFlow } from '../../../app/src/flows/graph.js';
import { browserModelRecipe } from '../../../app/src/recipes/catalogue.js';

const signal = () => new AbortController().signal;
const tensors = { input: { dtype: 'float32', shape: [1, 2], data: [1, 2] } };
const graph = new Blob(['fake-model']);
function fakeRuntime({ failGpu = false, failRun = false, output, abort } = {}) {
    const calls = [];
    const runtime = {
        Tensor: class {
            constructor(_dtype, data, dims) {
                this.data = data;
                this.dims = dims;
            }
        },
        InferenceSession: {
            async create(_graph, options) {
                const backend = options.executionProviders[0];
                calls.push(backend);
                if (failGpu && backend === 'webgpu') throw Error('GPU unavailable');
                return {
                    inputNames: ['input'],
                    outputNames: ['prediction'],
                    async run(feeds) {
                        calls.push('run');
                        assert(feeds.input.data instanceof Float32Array);
                        if (failRun) throw Error('inference failed');
                        abort?.();
                        return {
                            prediction: output ?? {
                                dims: [1, 2],
                                data: Float32Array.from(feeds.input.data, (n) => n * 2),
                            },
                        };
                    },
                    async release() {
                        calls.push('release');
                    },
                };
            },
        },
    };
    return { runtime, calls };
}

test('tensor contracts reject incompatible sizes, integer overflow and nonfinite float32 values', () => {
    assert.deepEqual(parseTensors(JSON.stringify(tensors)), tensors);
    for (const value of [
        { input: { dtype: 'float32', shape: [2, 2], data: [1, 2] } },
        { input: { dtype: 'float32', shape: [1], data: [1e100] } },
        { input: { dtype: 'int32', shape: [1], data: [2147483648] } },
        { input: { dtype: 'int32', shape: [1], data: [1.5] } },
        JSON.parse('{"__proto__":{"dtype":"float32","shape":[],"data":[1]}}'),
    ])
        assert.equal(isTensorMap(value), false);
    assert.equal(isTensorMap({ scalar: { dtype: 'int32', shape: [], data: [7] } }), true);
});

test('browser runtime reports graph identity, validates named feeds and releases sessions', async () => {
    const { runtime, calls } = fakeRuntime();
    const result = await runOnnx(runtime, { graph, tensors, backend: 'wasm' }, signal());
    assert.deepEqual(result.tensors.prediction.data, [2, 4]);
    assert.equal(result.sha256, await hashBlob(graph));
    assert.deepEqual(calls, ['wasm', 'run', 'release']);
    const wrong = { other: tensors.input };
    await assert.rejects(
        runOnnx(runtime, { graph, tensors: wrong, backend: 'wasm' }, signal()),
        /graph requires \[input\], Flow provides \[other\]/,
    );
    assert.equal(calls.at(-1), 'release');
});

test('auto falls back only at initialization; explicit GPU and inference failures are reported', async () => {
    const { runtime, calls } = fakeRuntime({ failGpu: true });
    const result = await runOnnx(runtime, { graph, tensors, backend: 'auto' }, signal());
    assert.equal(result.backend, 'wasm');
    assert.match(result.fallbackReason, /GPU unavailable/);
    assert.deepEqual(calls, ['webgpu', 'wasm', 'run', 'release']);
    await assert.rejects(
        runOnnx(runtime, { graph, tensors, backend: 'webgpu' }, signal()),
        /GPU unavailable/,
    );
    const failing = fakeRuntime({ failRun: true });
    await assert.rejects(
        runOnnx(failing.runtime, { graph, tensors, backend: 'auto' }, signal()),
        /inference failed/,
    );
    assert.deepEqual(failing.calls, ['webgpu', 'run', 'release']);
});

test('unsupported model output and cancelled runs release the runtime session', async () => {
    const bad = fakeRuntime({ output: { dims: [1], data: BigInt64Array.of(1n) } });
    await assert.rejects(
        runOnnx(bad.runtime, { graph, tensors, backend: 'wasm' }, signal()),
        /Unsupported output/,
    );
    assert.equal(bad.calls.at(-1), 'release');
    const controller = new AbortController();
    const cancelled = fakeRuntime({ abort: () => controller.abort() });
    await assert.rejects(
        runOnnx(cancelled.runtime, { graph, tensors, backend: 'wasm' }, controller.signal),
        { name: 'AbortError' },
    );
    assert.equal(cancelled.calls.at(-1), 'release');
});

test('RGB preprocessing explicitly supports NCHW and NHWC with per-channel normalization', () => {
    const rgba = Uint8ClampedArray.of(10, 20, 30, 255, 40, 50, 60, 255);
    const options = {
        width: 2,
        height: 1,
        layout: 'nchw',
        scale: 1,
        mean: [10, 10, 10],
        std: [1, 2, 5],
    };
    assert.deepEqual(imageTensor(rgba, options), {
        dtype: 'float32',
        shape: [1, 3, 1, 2],
        data: [0, 30, 5, 20, 4, 10],
    });
    assert.deepEqual(imageTensor(rgba, { ...options, layout: 'nhwc' }), {
        dtype: 'float32',
        shape: [1, 1, 2, 3],
        data: [0, 5, 4, 30, 20, 10],
    });
    assert.throws(
        () => imageTensor(rgba, { ...options, std: [1, 0, 1] }),
        /Invalid image tensor configuration/,
    );
});

test('two model nodes run independently on the same tensors; recipes contain only slot aliases', async () => {
    const registry = createNodeRegistry();
    let flow = structuredClone(browserModelRecipe.flows[0]);
    flow = addNode(flow, registry, 'model.onnx', 1, 440, 250);
    const second = flow.nodes.at(-1);
    second.settings.slot = 'another';
    flow = connect(flow, registry, {
        from: 'tensor',
        out: 'tensors',
        to: second.id,
        in: 'tensors',
    });
    const calls = [];
    const result = await executeFlow(flow, registry, signal(), {
        inputs: {},
        models: {
            async browser(slot, inputs, backend) {
                calls.push(slot);
                const n = slot === 'model' ? 2 : 3;
                return {
                    tensors: {
                        out: {
                            dtype: 'float32',
                            shape: [1, 2],
                            data: inputs.input.data.map((x) => x * n),
                        },
                    },
                    backend,
                    sha256: 'a'.repeat(64),
                };
            },
            async chelys() {
                throw Error('Unexpected remote call');
            },
        },
    });
    assert.deepEqual(calls, ['model', 'another']);
    assert.deepEqual(result.outputs.get('model').tensors.value.out.data, [2, 4]);
    assert.deepEqual(result.outputs.get(second.id).tensors.value.out.data, [3, 6]);
    assert.deepEqual(parseFlow(JSON.stringify(flow), registry), flow);
    await assert.rejects(executeFlow(flow, registry), /No model execution runtime bound/);
});

async function mediaFixture({ corrupt = false, providers = ['transform.test'] } = {}) {
    const input = new Blob(['original'], { type: 'text/plain' });
    const result = new Blob(['generated'], { type: 'text/plain' });
    const inputHash = await hashBlob(input);
    const hash = corrupt ? 'a'.repeat(64) : await hashBlob(result);
    const manifest = {
        assets: [{ name: 'result.txt', mime: 'text/plain', size: result.size, hash }],
        fields: { label: 'generated' },
        recipeHash: 'b'.repeat(64),
    };
    const header = new TextEncoder().encode(JSON.stringify(manifest));
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, header.length);
    const response = new Uint8Array(await new Blob([prefix, header, result]).arrayBuffer());
    const calls = [];
    const open = async () => {
        const listeners = new Set();
        let closed = false;
        const emit = (data) => {
            for (const listener of [...listeners]) listener(data);
        };
        return {
            get isOpen() {
                return !closed;
            },
            send(data) {
                if (typeof data === 'string') {
                    const request = JSON.parse(data);
                    calls.push(request.operation);
                    assert.equal(request.protocol, 'media-execution/1');
                    if (request.operation === 'providers')
                        emit(JSON.stringify({ type: 'providers', providers }));
                    else {
                        assert.deepEqual(request.spec.row.inputHashes, [inputHash]);
                        assert.deepEqual(request.inputs, [{ size: input.size, hash: inputHash }]);
                        assert.equal(request.spec.provider, 'transform.test');
                        assert.equal(request.spec.row.id, 'r1');
                        emit(JSON.stringify({ type: 'inputReady', index: 0, offset: 0 }));
                    }
                } else {
                    assert.equal(new TextDecoder().decode(data), 'original');
                    emit(JSON.stringify({ type: 'binaryStart', size: response.length }));
                    emit(response);
                    emit(JSON.stringify({ type: 'binaryEnd' }));
                }
            },
            close() {
                closed = true;
                calls.push('close');
            },
            onMessage(fn) {
                listeners.add(fn);
                return () => listeners.delete(fn);
            },
            onClose() {
                return () => {};
            },
            onError() {
                return () => {};
            },
        };
    };
    return {
        open,
        calls,
        request: {
            provider: 'transform.test',
            options: {},
            row: { id: 'r1', inputHashes: ['untrusted'] },
            inputs: [{ name: 'sample.txt', mime: 'text/plain', blob: input }],
        },
    };
}

test('Chelys adapter discovers providers, recomputes input hashes and validates generated assets', async () => {
    const fixture = await mediaFixture();
    const result = await executeChelysMedia(fixture.open, fixture.request, signal());
    assert.equal(await result.assets[0].blob.text(), 'generated');
    assert.deepEqual(result.fields, { label: 'generated' });
    assert.deepEqual(fixture.calls, ['providers', 'close', 'execute', 'close']);
    const corrupt = await mediaFixture({ corrupt: true });
    await assert.rejects(
        executeChelysMedia(corrupt.open, corrupt.request, signal()),
        /Invalid media asset/,
    );
    const absent = await mediaFixture({ providers: [] });
    await assert.rejects(
        executeChelysMedia(absent.open, absent.request, signal()),
        /Provider unavailable/,
    );
    assert.deepEqual(absent.calls, ['providers', 'close']);
});

test('Chelys output can be extracted and reused as a typed file without writing storage', async () => {
    const registry = createNodeRegistry();
    const flow = {
        schemaVersion: 1,
        id: 'remote',
        name: 'Remote transform',
        nodes: [
            { id: 'input', type: 'input.sample', version: 1, x: 0, y: 0, settings: {} },
            {
                id: 'model',
                type: 'model.chelys-media',
                version: 1,
                x: 100,
                y: 0,
                settings: {
                    slot: 'service',
                    provider: 'transform.test',
                    options: '{}',
                    row: '{"id":"r1"}',
                },
            },
            { id: 'asset', type: 'media.asset', version: 1, x: 200, y: 0, settings: { index: 0 } },
            { id: 'text', type: 'asset.read-text', version: 1, x: 300, y: 0, settings: {} },
        ],
        edges: [
            { id: 'a', from: 'input', out: 'asset', to: 'model', in: 'a' },
            { id: 'b', from: 'model', out: 'result', to: 'asset', in: 'result' },
            { id: 'c', from: 'asset', out: 'asset', to: 'text', in: 'asset' },
        ],
    };
    const fixture = await mediaFixture();
    const result = await executeFlow(flow, registry, signal(), {
        inputs: { sample: { type: 'asset', value: fixture.request.inputs[0] } },
        models: {
            browser() {
                throw Error('Unexpected local call');
            },
            chelys(slot, request, signal) {
                assert.equal(slot, 'service');
                return executeChelysMedia(fixture.open, request, signal);
            },
        },
    });
    assert.equal(result.outputs.get('text').text.value, 'generated');
});
