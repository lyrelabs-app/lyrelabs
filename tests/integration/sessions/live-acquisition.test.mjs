// tests/integration/sessions/live-acquisition.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { openOnnx } from '../../../app/src/execution/onnx.js';
import { StreamingBrowserModel } from '../../../app/src/execution/stream-browser.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { browserImageRecipe, sequenceFileRecipe } from '../../../app/src/recipes/catalogue.js';
import { audioLevel, createAcquisitionRegistry } from '../../../app/src/streaming/catalogue.js';
import {
    AcquisitionRegistry,
    LivePipeline,
    readCaptureReport,
    reviewCapture,
} from '../../../app/src/streaming/runtime.js';
import { encodePCM } from '../../../app/src/streaming/sources.js';
import { eligibleLiveWorkflow, workflowProcessor } from '../../../app/src/streaming/workflow.js';

const signal = () => new AbortController().signal;
const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
const tick = async (predicate) => {
    for (let i = 0; i < 100 && !predicate(); i++) await pause();
    assert(predicate());
};
const packet = (sourceId, sequence, timeMs, asset, durationMs) => ({
    sourceId,
    sequence,
    timeMs,
    asset,
    ...(durationMs === undefined ? {} : { durationMs }),
});
const asset = (name, mime, content) => ({ name, mime, blob: new Blob([content], { type: mime }) });

test('arbitrary registered source and reusable processor run independently of camera, ONNX, or Chelys', async () => {
    const registry = new AcquisitionRegistry();
    let opened = 0,
        disposed = 0,
        stopped = 0,
        emit;
    const source = {
        id: 'sensor.telemetry',
        name: 'Sensor',
        format: 'text',
        available: (bindings) => bindings.device === 'test',
        start(context) {
            emit = context.emit;
            return () => stopped++;
        },
    };
    const def = {
        id: 'native.sensor',
        name: 'Analyze sensor',
        description: 'Example adapter',
        formats: ['text'],
        defaultIntervalMs: 10,
        open() {
            opened++;
            return {
                async process(p) {
                    return {
                        runId: `run-${p.sequence}`,
                        outputs: {
                            reading: { type: 'number', value: Number(await p.asset.blob.text()) },
                        },
                        provenance: { adapter: 'test', version: 1 },
                    };
                },
                dispose() {
                    disposed++;
                },
            };
        },
    };
    registry.registerSource(source);
    registry.registerProcessor(def);
    assert.throws(() => registry.registerProcessor(def), /duplicate/);
    assert.deepEqual(registry.listSources({}), []);
    assert.equal(registry.listSources({ device: 'test' }).length, 1);
    assert.deepEqual(registry.listProcessors(['audio']), []);
    const observations = [];
    const pipeline = new LivePipeline(
        [{ definition: def, intervalMs: 10, sourceId: source.id }],
        (row) => observations.push(row),
        (_id, e) => assert.fail(String(e)),
    );
    await pipeline.initialize();
    await pipeline.startSources([source], {
        bindings: { device: 'test' },
        now: () => 0,
        error: (e) => assert.fail(String(e)),
    });
    emit(packet(source.id, 0, 10, asset('sample.txt', 'text/plain', '4')));
    await tick(() => pipeline.stats()[def.id].processed === 1);
    emit(packet(source.id, 1, 30, asset('sample.txt', 'text/plain', '8')));
    await tick(() => pipeline.stats()[def.id].processed === 2);
    assert.throws(
        () => pipeline.offer(packet(source.id, 1, 40, asset('sample.txt', 'text/plain', '9'))),
        /out-of-order/,
    );
    assert.deepEqual(
        observations.map((o) => o.artifact.value),
        [4, 8],
    );
    assert.equal(opened, 1);
    pipeline.stop();
    pipeline.stop();
    await tick(() => disposed === 1);
    assert.equal(stopped, 1);
    assert.equal(pipeline.configuration()[0].sourceId, source.id);
});

test('stream annotation outputs retain original input identity, persist in a report and project to the recording only by review', async () => {
    const image = asset('frame.jpg', 'image/jpeg', 'frame');
    const audio = asset('window.wav', 'audio/wav', 'audio');
    const definition = (id, format, geometry) => ({
        id,
        name: id,
        description: 'test',
        formats: [format],
        defaultIntervalMs: 1,
        open() {
            return {
                async process(p) {
                    return {
                        runId: id,
                        outputs: {
                            annotation: {
                                type: 'viewer.annotations',
                                value: {
                                    sourceHash: await hashBlob(p.asset.blob),
                                    annotations: [{ geometry, label: id }],
                                },
                            },
                        },
                    };
                },
                dispose() {},
            };
        },
    });
    const camera = definition('custom.camera', 'image', { type: 'point', points: [[0.2, 0.3]] });
    const speech = definition('custom.speech', 'audio', {
        type: 'transcript',
        startMs: 100,
        endMs: 500,
        channels: ['Left'],
    });
    const rows = [];
    const pipeline = new LivePipeline(
        [
            { definition: camera, intervalMs: 1, sourceId: 'camera.frames' },
            { definition: speech, intervalMs: 1, sourceId: 'microphone.pcm' },
        ],
        (row) => rows.push(row),
        (_id, e) => assert.fail(String(e)),
    );
    await pipeline.initialize();
    pipeline.offer(packet('camera.frames', 0, 500, image));
    pipeline.offer(packet('microphone.pcm', 0, 1000, audio, 1000));
    await tick(() => rows.length === 2);
    pipeline.stop();
    const file = new File(['recording'], 'capture.webm', { type: 'video/webm' });
    const report = {
        version: 1,
        recording: { name: file.name, hash: await hashBlob(file), mime: file.type },
        clock: 'session-monotonic-estimate',
        timeOriginMs: 0,
        observations: rows,
        stats: pipeline.stats(),
        processors: pipeline.configuration(),
    };
    const loaded = await readCaptureReport(
        new Blob([JSON.stringify(report)]),
        report.recording.hash,
    );
    const items = reviewCapture(loaded, report.recording.hash);
    assert.equal(items.length, 2);
    assert.equal(items.find((a) => a.label === camera.id).timeMs, 500);
    assert.deepEqual(items.find((a) => a.label === speech.id).geometry, {
        type: 'transcript',
        startMs: 1100,
        endMs: 1500,
        channels: ['Left'],
    });
    assert.equal(
        items.every((a) => a.assetHash === report.recording.hash),
        true,
    );
    assert.notEqual(rows[0].sourceHash, report.recording.hash);
    await assert.rejects(
        readCaptureReport(new Blob([JSON.stringify(report)]), 'a'.repeat(64)),
        /unrelated/,
    );
    assert.throws(() => reviewCapture(loaded, 'b'.repeat(64)), /another recording/);
});

test('stop aborts pending model work and rejects late results without retaining an observation', async () => {
    let finish,
        disposed = 0,
        started = false,
        receivedSignal;
    const def = {
        id: 'slow',
        name: 'Slow',
        description: 'test',
        formats: ['text'],
        defaultIntervalMs: 1,
        open() {
            return {
                async process(_p, s) {
                    started = true;
                    receivedSignal = s;
                    await new Promise((resolve) => {
                        finish = resolve;
                    });
                    return { runId: 'late', outputs: { n: { type: 'number', value: 1 } } };
                },
                dispose() {
                    disposed++;
                },
            };
        },
    };
    const pipeline = new LivePipeline(
        [{ definition: def, intervalMs: 1 }],
        () => assert.fail('Late observation'),
        (_id, e) => assert.fail(String(e)),
    );
    await pipeline.initialize();
    pipeline.offer(packet('test', 0, 0, asset('x.txt', 'text/plain', '1')));
    await tick(() => started);
    pipeline.offer(packet('test', 1, 10, asset('x.txt', 'text/plain', '2')));
    pipeline.stop();
    assert(receivedSignal.aborted);
    finish();
    await tick(() => disposed === 1);
    await pause();
    assert.equal(pipeline.stats().slow.skipped, 1);
});

test('PCM windows preserve channel interleaving and expose independent measured audio levels', async () => {
    const blob = encodePCM([Float32Array.of(0.5, -0.5), Float32Array.of(0, 0)], 48000);
    const view = new DataView(await blob.arrayBuffer());
    assert.equal(view.getUint16(22, true), 2);
    assert.equal(view.getUint32(24, true), 48000);
    assert.deepEqual(
        Array.from({ length: 4 }, (_, i) => view.getInt16(44 + 2 * i, true)),
        [16384, 0, -16384, 0],
    );
    const native = await audioLevel.open(signal());
    const result = await native.process(
        packet('microphone.pcm', 0, 0, { name: 'window.wav', mime: 'audio/wav', blob }),
        signal(),
    );
    assert.deepEqual(result.outputs.levels.value.channels, [
        { channel: 1, rms: 0.5, peak: 0.5 },
        { channel: 2, rms: 0, peak: 0 },
    ]);
    assert.throws(() => encodePCM([Float32Array.of(NaN)], 48000), /Invalid PCM sample/);
    assert.equal(
        createAcquisitionRegistry()
            .listProcessors(['audio'])
            .some((d) => d.id === audioLevel.id),
        true,
    );
});

test('project workflows can become live processors with an explicit input format', async () => {
    const registry = createNodeRegistry(),
        flow = sequenceFileRecipe.flows[0];
    assert(eligibleLiveWorkflow(flow, registry));
    assert(eligibleLiveWorkflow(browserImageRecipe.flows[0], registry));
    const definition = workflowProcessor(flow, registry, ['text']);
    const instance = await definition.open(signal());
    const result = await instance.process(
        packet('sensor.sequence', 0, 0, asset('sequence.txt', 'text/plain', 'ACGTGGNN')),
        signal(),
    );
    assert(Object.values(result.outputs).some((a) => a.type === 'number' && a.value === 8));
    assert.equal(result.provenance.flowId, flow.id);
});

test('persistent ONNX session loads once and releases once across successive inference requests', async () => {
    const calls = [];
    const runtime = {
        Tensor: class {
            constructor(_dtype, data, dims) {
                this.data = data;
                this.dims = dims;
            }
        },
        InferenceSession: {
            async create() {
                calls.push('load');
                return {
                    inputNames: ['input'],
                    outputNames: ['y'],
                    async run(feeds) {
                        calls.push('run');
                        return { y: { dims: [1], data: Float32Array.from(feeds.input.data) } };
                    },
                    async release() {
                        calls.push('release');
                    },
                };
            },
        },
    };
    const graph = new Blob(['model']),
        instance = await openOnnx(runtime, { graph, backend: 'wasm' }, signal());
    for (const n of [1, 2])
        assert.equal(
            (await instance.run({ input: { dtype: 'float32', shape: [1], data: [n] } }, signal()))
                .tensors.y.data[0],
            n,
        );
    await instance.dispose();
    await instance.dispose();
    assert.deepEqual(calls, ['load', 'run', 'run', 'release']);
});

test('live ONNX worker reuses one binding, sends graph once, and terminates on disposal', async () => {
    const OriginalWorker = globalThis.Worker;
    const messages = [];
    let workers = 0,
        terminated = 0;
    globalThis.Worker = class {
        constructor() {
            workers++;
        }
        postMessage(message) {
            messages.push(message);
            queueMicrotask(() =>
                this.onmessage?.({
                    data: {
                        result: {
                            tensors: message.request.tensors,
                            backend: 'wasm',
                            sha256: 'a'.repeat(64),
                        },
                    },
                }),
            );
        }
        terminate() {
            terminated++;
        }
    };
    try {
        const worker = new StreamingBrowserModel();
        const graph = new Blob(['model']);
        const tensors = { x: { dtype: 'float32', shape: [1], data: [2] } };
        await worker.execute({ graph, tensors, backend: 'wasm' }, signal());
        await worker.execute({ graph, tensors, backend: 'wasm' }, signal());
        assert.equal(workers, 1);
        assert.equal(messages[0].initialize, true);
        assert.equal(messages[1].initialize, false);
        assert.equal(messages[1].request.graph, undefined);
        worker.dispose();
        assert.equal(terminated, 1);
    } finally {
        globalThis.Worker = OriginalWorker;
    }
});

test('non-retryable ONNX input mismatch stops only its live consumer', async () => {
    const { OnnxInputMismatchError } = await import('../../../app/src/execution/onnx-session.js');
    let attempts = 0;
    let reported;
    const definition = {
        id: 'model-incompatible',
        name: 'Incompatible graph',
        description: 'Contract test',
        formats: ['text'],
        defaultIntervalMs: 1,
        open: () => ({
            async process() {
                attempts++;
                throw Error('Flow node execution failed', {
                    cause: new OnnxInputMismatchError(['input'], ['input', 'history']),
                });
            },
            dispose() {},
        }),
    };
    const bad = new LivePipeline(
        [{ definition, intervalMs: 1 }],
        () => assert.fail('Unexpected observations'),
        (_id, error) => {
            reported = error;
        },
    );
    await bad.initialize();
    bad.offer({
        sourceId: 'test.input',
        sequence: 0,
        timeMs: 10,
        asset: asset('sample.txt', 'text/plain', 'sample'),
    });
    for (let i = 0; i < 50 && !reported; i++)
        await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(reported);
    bad.offer({
        sourceId: 'test.input',
        sequence: 1,
        timeMs: 20,
        asset: asset('sample.txt', 'text/plain', 'sample'),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(attempts, 1);
    assert.equal(bad.stats()['model-incompatible'].errors, 1);
    bad.stop();
});
