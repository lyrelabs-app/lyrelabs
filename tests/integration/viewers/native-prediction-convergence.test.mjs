// tests/integration/viewers/native-prediction-convergence.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { inputGeometry } from '../../../app/src/execution/model-image.js';
import { serviceOnlyExecution } from '../../../app/src/execution/service-only.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { serviceRequirements } from '../../../app/src/flows/inputs.js';
import { eligibleSourceFlow, executeSampleFlow } from '../../../app/src/flows/source-run.js';
import { StatefulFlow } from '../../../app/src/flows/stateful.js';
import { clearBitmapCache } from '../../../app/src/media/shared-bitmap.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';
import {
    contrastMap,
    nextFixation,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/attention.js';
import {
    baselineFlow,
    baselineSpec,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/baseline-flow.js';
import { AttentionEngine } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/engine.js';
import { projectModelPrediction } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/model-adapter.js';
import { AttentionService } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/attention-service.js';
import { canStoreArtifact } from '../../../app/src/results/layers.js';
import { workflowProcessor } from '../../../app/src/streaming/workflow.js';
import { predictionLayers } from '../../../app/src/viewers/predictions.js';
import { mockGazeService } from '../../fixtures/gaze-service.js';

const signal = () => new AbortController().signal;
const sample = {
    name: 'frame.png',
    mime: 'image/png',
    blob: new Blob(['sample image'], { type: 'image/png' }),
};
const canvas = { toBlob: (fn) => fn(sample.blob) };
const flow = () => builtinWorkflow('remote-visual').flows[0];
const remoteResult = { map: [0, 0.5, 0.9, 1], width: 2, height: 2, latency: 11, backend: 'CPU' };

test('native remote visual predictions share a registered, pinned gaze transport with static Explore', async () => {
    const mock = mockGazeService((spec, body) => {
        assert.equal(spec.path, '/api/predict?device_model=worker%2Fid&expected_checksum=digest');
        assert.equal(spec.contentType, 'application/json');
        assert.deepEqual(body.options, { strength: 2 });
        assert.equal(Buffer.from(body.image, 'base64').toString(), 'sample image');
        return remoteResult;
    });
    const server = new AttentionService(mock.open);
    server.request = async () => ({ checksum: 'digest', name: 'Worker model' });
    const device = await server.withDeviceModel('worker/id');
    const history = [{ x: 0.75, y: 0.75 }],
        audio = Float32Array.of(0.25, -0.5),
        clip = Uint8Array.of(1, 3, 5);
    const native = await device.predict(canvas, history, audio, clip, { strength: 2 });
    assert.deepEqual(native.map, Float32Array.from(remoteResult.map));
    assert.deepEqual(native.fixation, nextFixation(native.map, 2, 2, history));
    assert.equal(native.latency, 11);
    assert.deepEqual(mock.requests[0].body.history, history);
    assert.deepEqual(mock.requests[0].body.audio, [0.25, -0.5]);
    assert.deepEqual([...Buffer.from(mock.requests[0].body.clip, 'base64')], [1, 3, 5]);
    const recipe = flow(),
        registry = createNodeRegistry();
    recipe.nodes[1].settings = {
        slot: 'visual',
        'device-model': 'worker/id',
        checksum: 'digest',
        options: '{"strength":2}',
    };
    assert(eligibleSourceFlow(recipe, registry));
    assert.deepEqual(serviceRequirements(recipe, registry), [
        { slot: 'visual', protocol: 'gaze-execution/1' },
    ]);
    const run = await executeSampleFlow(
        recipe,
        registry,
        sample,
        signal(),
        serviceOnlyExecution('visual', mock.open),
    );
    assert.deepEqual(mock.requests[1].body.history, []);
    assert(!Object.hasOwn(mock.requests[1].body, 'audio'));
    assert(!Object.hasOwn(mock.requests[1].body, 'clip'));
    const artifact = run.outputs.get('predict').prediction;
    assert(canStoreArtifact(artifact));
    assert.equal(run.outputs.get('predict').runtime, undefined);
    assert.deepEqual(artifact.value.model, {
        backend: 'server',
        expectedChecksum: 'digest',
        deviceModel: 'worker/id',
    });
    const hash = await hashBlob(sample.blob);
    assert.equal(artifact.value.sourceHash, hash);
    const layers = predictionLayers(run, 'Remote', sample, hash);
    assert.equal(layers.length, 1);
    assert.equal(layers[0].annotations[0].geometry.type, 'heatmap');
    assert.equal(layers[0].annotations[1].geometry.type, 'fixation');
    assert.throws(() => predictionLayers(run, 'Remote', sample, 'a'.repeat(64)), /another source/);
    assert.equal(mock.closed(), 2);
});

test('remote visual response validation, cancellation and missing service reject without publishing', async () => {
    const registry = createNodeRegistry();
    for (const bad of [
        { map: [0, 1], width: 2, height: 2 },
        { fixation: { x: 2, y: 0.5 } },
        { scanpath: [{ x: 0.5, y: 0.5, duration: -1 }] },
        { ...remoteResult, map: [0, 0.2, 3, 1] },
        { ...remoteResult, latency: -1 },
    ]) {
        const mock = mockGazeService(() => bad);
        await assert.rejects(
            executeSampleFlow(
                flow(),
                registry,
                sample,
                signal(),
                serviceOnlyExecution('visual', mock.open),
            ),
            /Invalid remote visual/,
        );
        assert.equal(mock.closed(), 1);
    }
    await assert.rejects(
        executeSampleFlow(flow(), registry, sample, signal()),
        /Bind a remote visual service/,
    );
    const abort = new AbortController(),
        pending = mockGazeService(() => {
            abort.abort();
        });
    await assert.rejects(
        new AttentionService(pending.open).predict(canvas, [], null, null, {}, abort.signal),
        /abort/i,
    );
    assert.equal(pending.closed(), 1);
    const untouched = mockGazeService(() => {
        throw Error('unexpected request');
    });
    await assert.rejects(
        new AttentionService(untouched.open).predict(canvas, [], Float32Array.of(NaN)),
        /Invalid artifact/,
    );
    assert.equal(untouched.requests.length, 0);
});

test('remote visual workflow can execute as a common live processor with source-bound output', async () => {
    const mock = mockGazeService(() => ({ fixation: { x: 0.2, y: 0.7, duration: 35 } })),
        registry = createNodeRegistry();
    const processor = workflowProcessor(flow(), registry, ['image'], {
        serviceIds: new Map([['visual', 'server']]),
        openRuntime: () => ({ models: serviceOnlyExecution('visual', mock.open), dispose() {} }),
    });
    const session = processor.open(signal());
    try {
        const result = await session.process(
            { sourceId: 'camera', sequence: 1, timeMs: 100, asset: sample },
            signal(),
        );
        assert.deepEqual(Object.keys(result.outputs), ['predict.prediction']);
        assert.equal(
            result.outputs['predict.prediction'].value.sourceHash,
            await hashBlob(sample.blob),
        );
        assert.deepEqual(result.outputs['predict.prediction'].value.fixation, {
            x: 0.2,
            y: 0.7,
            duration: 35,
        });
        assert.deepEqual(result.outputs['predict.prediction'].value.model, { backend: 'server' });
    } finally {
        session.dispose();
    }
});

const { width, height } = baselineSpec;
const rgba = (n) =>
    Uint8ClampedArray.from(
        { length: width * height * 4 },
        (_, i) => (i * n + Math.floor(i / 17)) % 256,
    );
const geometry = inputGeometry(width, height, width, height);
const visualFrame = (n) => ({
    rgba: rgba(n),
    geometry,
    history: [{ x: 0.3, y: 0.35 }],
    audio: null,
    clip: null,
});
const legacy = (frame, prior) => {
    const r = contrastMap(frame.rgba, width, height, prior);
    return {
        prediction: projectModelPrediction({ map: r.map, width, height }, geometry, frame.history),
        luminance: r.luminance,
    };
};

test('delayed contrast/motion feedback exactly matches historical baseline and ignores discarded frames', async () => {
    const registry = createNodeRegistry(),
        state = new StatefulFlow(baselineFlow(true), registry);
    const one = visualFrame(1),
        two = visualFrame(2),
        three = visualFrame(3);
    const execute = (frame) =>
        state.prepare(
            { inputs: { 'visual-frame': { type: 'attention.visual-frame', value: frame } } },
            signal(),
        );
    const a = await execute(one),
        expected = legacy(one, null);
    assert.deepEqual(a.run.outputs.get('contrast').runtime.value, expected.prediction);
    a.commit();
    const b = await execute(two);
    assert.deepEqual(
        b.run.outputs.get('contrast').runtime.value,
        legacy(two, expected.luminance).prediction,
    );
    b.discard();
    const c = await execute(three);
    assert.deepEqual(
        c.run.outputs.get('contrast').runtime.value,
        legacy(three, expected.luminance).prediction,
    );
    c.commit();
    state.reset();
    const d = await execute(three);
    assert.deepEqual(d.run.outputs.get('contrast').runtime.value, legacy(three, null).prediction);
    d.commit();
    state.dispose();
});

test('native baseline and sample Explore use the same registered image and motion algorithm', async (t) => {
    const old = {
        document: globalThis.document,
        OffscreenCanvas: globalThis.OffscreenCanvas,
        createImageBitmap: globalThis.createImageBitmap,
    };
    let n = 1;
    class Canvas {
        constructor(w = width, h = height) {
            this.width = w;
            this.height = h;
        }
        getContext() {
            return { fillRect() {}, drawImage() {}, getImageData: () => ({ data: rgba(n) }) };
        }
    }
    globalThis.document = { createElement: () => new Canvas() };
    globalThis.OffscreenCanvas = Canvas;
    globalThis.createImageBitmap = async () => ({ width, height, close() {} });
    const engine = new AttentionEngine();
    t.after(() => {
        engine.dispose();
        Object.assign(globalThis, old);
    });
    const registry = createNodeRegistry(),
        recipe = baselineFlow();
    assert(eligibleSourceFlow(recipe, registry));
    const a = await engine.predict(new Canvas(), []),
        run = await executeSampleFlow(recipe, registry, sample, signal());
    const result = run.outputs.get('contrast').prediction;
    assert(canStoreArtifact(result));
    assert.deepEqual(result.value.model, { backend: 'heuristic', algorithm: 'contrast-motion-v1' });
    assert.equal(a.map.length, width * height);
    assert.deepEqual(result.value.density.values, Array.from(a.map));
    assert.equal(result.value.fixation.x, a.fixation.x);
    const hash = await hashBlob(sample.blob),
        layers = predictionLayers(run, 'Baseline', sample, hash);
    assert.equal(layers.length, 1);
    assert.match(layers[0].annotations[0].label, /Heuristic/);
    n = 2;
    const b = await engine.predict(new Canvas(), []);
    assert.notDeepEqual(b.map, a.map);
    engine.reset();
    const c = await engine.predict(new Canvas(), []);
    assert.notDeepEqual(b.map, c.map);
});

test('remote audiovisual recipe executes on one mapped camera and trailing audio window with explicit source provenance', async (t) => {
    const { composeSourceCollection, sourceCollection, sourceInstanceKey } = await import(
        '../../../app/src/session/source-collection.js'
    );
    const { SessionClock } = await import('../../../app/src/viewers/session-clock.js');
    const { runSessionFlow, eligibleSessionFlow } = await import(
        '../../../app/src/flows/session-context.js'
    );
    const { routedPredictionLayers } = await import('../../../app/src/viewers/predictions.js');
    const { encodePCM } = await import('../../../app/src/media/pcm.js');
    const old = globalThis.OfflineAudioContext;
    const values = new Float32Array(32000).fill(0.25);
    values[16001] = -0.5;
    globalThis.OfflineAudioContext = class {
        async decodeAudioData() {
            return {
                sampleRate: 16000,
                numberOfChannels: 1,
                length: values.length,
                duration: 2,
                getChannelData: () => values,
            };
        }
    };
    t.after(() => {
        globalThis.OfflineAudioContext = old;
    });
    const mapping = { sessionStartMs: 0, sourceStartMs: 0, sourceEndMs: 2000 };
    const root = await composeSourceCollection([
        {
            sample: {
                name: 'camera.webm',
                mime: 'video/webm',
                blob: new Blob(['video'], { type: 'video/webm' }),
            },
            timeMapping: mapping,
        },
        {
            sample: { name: 'audio.wav', mime: 'audio/wav', blob: encodePCM([values], 16000) },
            timeMapping: mapping,
        },
    ]);
    const [camera, audio] = sourceCollection(root).sources,
        clock = new SessionClock();
    clock.configurePlayback(2000);
    clock.seekPlayback(1500);
    const frames = {
        source: camera.sample,
        async capture() {
            return {
                source: camera.sample,
                input: sample,
                sourceHash: camera.ref.hash,
                frameHash: await hashBlob(sample.blob),
                timeMs: 1500,
                width: 32,
                height: 24,
            };
        },
    };
    const recipe = builtinWorkflow('remote-audiovisual').flows[0],
        registry = createNodeRegistry();
    assert(eligibleSessionFlow(recipe, registry));
    const mock = mockGazeService((spec, body) => {
        assert.equal(spec.path, '/api/predict');
        assert.equal(body.audio.length, 16000);
        assert.equal(body.audio[8001], -0.5);
        assert(!Object.hasOwn(body, 'clip'));
        return { fixation: { x: 0.2, y: 0.7 } };
    });
    const bindings = new Map([
        ['camera', sourceInstanceKey(camera.sample)],
        ['audio', sourceInstanceKey(audio.sample)],
    ]);
    const run = await runSessionFlow(
        recipe,
        registry,
        { sample: root, frames, clock },
        bindings,
        signal(),
        serviceOnlyExecution('visual', mock.open),
    );
    const routed = await routedPredictionLayers(run, registry, root);
    assert.equal(routed.length, 1);
    assert.equal(routed[0].source, camera.sample);
    assert.equal(routed[0].layer.annotations[0].timeMs, 1500);
    const provenance = run.inputProvenance.find((p) => p.slot === 'audio');
    assert.equal(provenance.sourceWindowStartMs, 500);
    assert.equal(provenance.sourceWindowEndMs, 1500);
    assert.equal(provenance.sourceHash, audio.ref.hash);
    assert.equal(provenance.windowHash.length, 64);
    clock.seekPlayback(500);
    await assert.rejects(
        runSessionFlow(
            recipe,
            registry,
            { sample: root, frames, clock },
            bindings,
            signal(),
            serviceOnlyExecution('visual', mock.open),
        ),
        /Window outside mapped coverage|not aligned/,
    );
    assert.equal(mock.requests.length, 1);
});

test('recurrent remote recipe feeds back only committed fixations and resets at a traversal budget', async () => {
    const recipe = builtinWorkflow('remote-visual').flows.find(
        (f) => f.id === 'remote-visual-recurrent',
    );
    recipe.nodes.find((n) => n.id === 'predict').settings.budget = 2;
    const registry = createNodeRegistry(),
        state = new StatefulFlow(recipe, registry);
    const mock = mockGazeService(() => ({ ...remoteResult, map: [0, 0.5, 0.9, 1] }));
    const context = {
        inputs: { sample: { type: 'asset', value: sample } },
        models: serviceOnlyExecution('visual', mock.open),
    };
    const prepare = () => state.prepare(context, signal());
    const one = await prepare(),
        point = one.run.outputs.get('predict').prediction.value.fixation;
    one.commit();
    const discarded = await prepare();
    discarded.discard();
    const two = await prepare();
    assert.equal(two.run.outputs.get('predict').decision.value, 1);
    assert.deepEqual(
        two.run.outputs.get('predict').density.value.density.data,
        Float32Array.from(remoteResult.map),
    );
    two.commit();
    const three = await prepare();
    three.commit();
    assert.deepEqual(
        mock.requests.map((r) => r.body.history),
        [[], [{ x: point.x, y: point.y }], [{ x: point.x, y: point.y }], []],
    );
    state.dispose();
});

test('recorded causal clip context routes exact recurrent tensor through the common archive and routing contract', async () => {
    const { clipPositions, sampleClip, isVideoClip } = await import(
        '../../../app/src/media/clip.js'
    );
    const { composeSourceCollection, sourceCollection, sourceInstanceKey } = await import(
        '../../../app/src/session/source-collection.js'
    );
    const { SessionClock } = await import('../../../app/src/viewers/session-clock.js');
    const { runSessionFlow, eligibleSessionFlow, SessionInputRegistry, sessionInputProviders } =
        await import('../../../app/src/flows/session-context.js');
    const { routedPredictionLayers } = await import('../../../app/src/viewers/predictions.js');
    const { encodeRun, decodeRun } = await import('../../../app/src/flows/run-archive.js');
    const { contextSlots } = await import('../../../app/src/flows/inputs.js');
    const registry = createNodeRegistry(),
        recipe = builtinWorkflow('remote-audiovisual').flows.find(
            (f) => f.id === 'remote-video-clip-recurrent',
        );
    assert(eligibleSessionFlow(recipe, registry));
    const clipNode = recipe.nodes.find((n) => n.id === 'clip');
    clipNode.settings = { slot: 'clip', width: 2, height: 2, frames: 3, fps: 5 };
    const spec = { width: 2, height: 2, clipFrames: 3, clipFps: 5 };
    const positions = clipPositions(spec, 1500, 500);
    assert.deepEqual(positions, [1100, 1300, 1500]);
    assert.deepEqual(clipPositions(spec, 700, 500), []);
    const clip = await sampleClip(
        spec,
        positions,
        async (ms) => new Uint8Array(16).fill(ms / 100),
        signal(),
    );
    assert(isVideoClip(clip));
    assert.deepEqual([clip.data[0], clip.data[16], clip.data[32]], [11, 13, 15]);
    assert(!isVideoClip({ ...clip, data: clip.data.slice(1) }));
    const abort = new AbortController();
    await assert.rejects(
        sampleClip(
            spec,
            positions,
            async () => {
                abort.abort();
                return new Uint8Array(16);
            },
            abort.signal,
        ),
        /abort/i,
    );
    const root = await composeSourceCollection([
        {
            sample: {
                name: 'camera.webm',
                mime: 'video/webm',
                blob: new Blob(['video'], { type: 'video/webm' }),
            },
            timeMapping: { sessionStartMs: 0, sourceStartMs: 500, sourceEndMs: 2500 },
        },
        {
            sample: {
                name: 'notes.txt',
                mime: 'text/plain',
                blob: new Blob(['notes'], { type: 'text/plain' }),
            },
        },
    ]);
    const [camera] = sourceCollection(root).sources,
        clock = new SessionClock();
    clock.configurePlayback(2000);
    clock.seekPlayback(1000);
    const frame = {
        source: camera.sample,
        async capture() {
            return {
                source: camera.sample,
                input: sample,
                sourceHash: camera.ref.hash,
                frameHash: await hashBlob(sample.blob),
                timeMs: 1500,
                width: 32,
                height: 24,
            };
        },
    };
    const providers = new SessionInputRegistry(),
        slots = contextSlots(recipe, registry),
        videoProvider = sessionInputProviders.get(slots.find((s) => s.name === 'clip'));
    assert(
        videoProvider.supports(
            camera.sample,
            slots.find((s) => s.name === 'clip'),
        ),
    );
    assert.deepEqual(videoProvider.liveFormats(slots.find((s) => s.name === 'clip')), ['image']);
    await assert.rejects(
        videoProvider.resolve(
            camera.sample,
            { sample: root },
            200,
            signal(),
            slots.find((s) => s.name === 'clip'),
        ),
        /outside mapped coverage/,
    );
    providers.register(sessionInputProviders.get(slots.find((s) => s.name === 'camera')));
    providers.register({
        ...videoProvider,
        async resolve(source, _host, ms) {
            assert.equal(source, camera.sample);
            assert.equal(ms, 1000);
            return {
                artifact: { type: 'video.rgba-clip', value: clip },
                frame: {
                    windowHash: await hashBlob(new Blob([clip.data])),
                    sourceTimeMs: 1500,
                    sourceWindowStartMs: 1100,
                    sourceWindowEndMs: 1500,
                },
            };
        },
    });
    const bindings = new Map([
        ['camera', sourceInstanceKey(camera.sample)],
        ['clip', sourceInstanceKey(camera.sample)],
    ]);
    const mock = mockGazeService((_spec, body) => {
        assert.deepEqual([...Buffer.from(body.clip, 'base64')], [...clip.data]);
        assert(!Object.hasOwn(body, 'audio'));
        return remoteResult;
    });
    const run = await runSessionFlow(
        recipe,
        registry,
        { sample: root, clock, frames: frame },
        bindings,
        signal(),
        serviceOnlyExecution('visual', mock.open),
        providers,
    );
    assert.equal(run.inputProvenance.find((p) => p.slot === 'clip').sourceWindowStartMs, 1100);
    const outputs = await routedPredictionLayers(run, registry, root, { mode: 'scientific' });
    assert.equal(outputs.length, 2);
    assert.deepEqual(
        outputs.find((o) => o.layer.artifact.type === 'tensor.map').layer.artifact.value.density
            .data,
        Float32Array.from(remoteResult.map),
    );
    const encoded = await encodeRun(run, registry, 0, 1000),
        decoded = await decodeRun(encoded.blob, registry, {
            flowHash: run.flowHash,
            sequence: 0,
            timeMs: 1000,
        });
    assert.deepEqual(
        decoded.run.outputs.get('predict').density.value.density.data,
        Float32Array.from(remoteResult.map),
    );
});

test('browser-local next-fixation graph shares committed history semantics with remote models', async (t) => {
    const oldBitmap = globalThis.createImageBitmap,
        oldCanvas = globalThis.OffscreenCanvas;
    globalThis.createImageBitmap = async () => ({ width: 8, height: 8, close() {} });
    globalThis.OffscreenCanvas = class {
        constructor(w, h) {
            this.width = w;
            this.height = h;
        }
        getContext() {
            return {
                fillRect() {},
                drawImage() {},
                getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }),
            };
        }
    };
    t.after(() => {
        globalThis.createImageBitmap = oldBitmap;
        globalThis.OffscreenCanvas = oldCanvas;
    });
    const registry = createNodeRegistry(),
        graph = builtinWorkflow('visual-next-fixation').flows.find(
            (f) => f.id === 'visual-next-fixation-recurrent',
        );
    const node = graph.nodes.find((n) => n.id === 'input'),
        spec = JSON.parse(node.settings.spec);
    Object.assign(spec, { width: 8, height: 8, historyLength: 2 });
    node.settings.spec = JSON.stringify(spec);
    graph.nodes.find((n) => n.id === 'step').settings.budget = 2;
    assert(eligibleSourceFlow(graph, registry));
    const state = new StatefulFlow(graph, registry),
        calls = [];
    const models = {
        async browser(_slot, tensors) {
            calls.push(Array.from(tensors.history.data));
            return {
                sha256: 'a'.repeat(64),
                backend: 'wasm',
                tensors: {
                    output: { dtype: 'float32', shape: [1, 2], data: Float32Array.of(0.25, 0.75) },
                },
            };
        },
        async chelys() {
            throw Error('Unexpected service');
        },
    };
    const run = () =>
        state.prepare({ inputs: { sample: { type: 'asset', value: sample } }, models }, signal());
    try {
        const first = await run();
        assert.equal(first.run.outputs.get('step').decision.value, 0);
        first.commit();
        const discard = await run();
        assert.equal(discard.run.outputs.get('step').decision.value, 1);
        discard.discard();
        const second = await run();
        assert.equal(second.run.outputs.get('step').decision.value, 1);
        second.commit();
        const next = await run();
        assert.equal(next.run.outputs.get('step').decision.value, 0);
        next.discard();
        assert.deepEqual(calls, [
            [-1, -1, -1, -1],
            [-1, -1, 0.25, 0.75],
            [-1, -1, 0.25, 0.75],
            [-1, -1, -1, -1],
        ]);
    } finally {
        state.dispose();
    }
    const mapped = builtinWorkflow('visual-next-fixation').flows.find(
        (f) => f.id === 'visual-next-fixation-clip',
    );
    const { eligibleSessionFlow } = await import('../../../app/src/flows/session-context.js');
    assert(eligibleSessionFlow(mapped, registry));
});

test('live temporal Flow uses bounded causal packet history and retains routed exact outputs', async (t) => {
    const { LivePipeline } = await import('../../../app/src/streaming/runtime.js');
    const { AlignedPacketBuffer } = await import('../../../app/src/streaming/aligned-packets.js');
    const { liveClipPackets } = await import('../../../app/src/flows/timed-inputs.js');
    const { eligibleLiveWorkflow } = await import('../../../app/src/streaming/workflow.js');
    const { contextSlots } = await import('../../../app/src/flows/inputs.js');
    const { sessionInputProviders } = await import('../../../app/src/flows/session-context.js');
    const registry = createNodeRegistry(),
        recipe = builtinWorkflow('remote-audiovisual').flows.find(
            (f) => f.id === 'remote-video-clip-recurrent',
        );
    recipe.nodes.find((n) => n.id === 'clip').settings = {
        slot: 'clip',
        width: 2,
        height: 2,
        frames: 3,
        fps: 5,
    };
    const spec = { width: 2, height: 2, clipFrames: 3, clipFps: 5 };
    const packet = (sequence, timeMs, sourceId = 'camera.frames') => ({
        sourceId,
        sequence,
        timeMs,
        asset: {
            name: 'frame.png',
            mime: 'image/png',
            blob: new Blob([Uint8Array.of(sequence)], { type: 'image/png' }),
        },
    });
    const raw = [packet(0, 100), packet(1, 300), packet(2, 500)],
        anchor = raw[2];
    assert.deepEqual(
        liveClipPackets(anchor, [...raw, packet(3, 700), packet(1, 300, 'another.camera')], spec),
        raw,
    );
    assert.deepEqual(liveClipPackets(anchor, [raw[0], packet(1, 300, 'another.camera')], spec), []);
    const aligner = new AlignedPacketBuffer([
        { name: 'clip', sourceId: 'camera.frames', formats: ['image'], historyMs: 520 },
    ]);
    for (const p of raw) {
        const set = aligner.offer(p);
        aligner.accept(set.packets);
    }
    const set = aligner.offer(packet(3, 700)),
        history = aligner.snapshot(set.packets).get('clip');
    assert.deepEqual(
        history.map((p) => p.sequence),
        [1, 2, 3],
    );
    aligner.clear();
    assert.equal(history.length, 3);
    const provider = sessionInputProviders.get(
        contextSlots(recipe, registry).find((s) => s.name === 'clip'),
    );
    assert.deepEqual(
        provider.liveFormats({ options: { width: 2, height: 2, frames: 3, fps: 15 } }),
        [],
    );
    await assert.rejects(
        provider.resolveLive(
            anchor,
            contextSlots(recipe, registry).find((s) => s.name === 'clip'),
            signal(),
            [raw[0]],
        ),
        /complete live video clip/,
    );
    const oldBitmap = globalThis.createImageBitmap,
        oldDocument = globalThis.document;
    let closed = 0;
    globalThis.createImageBitmap = async (blob) => ({
        value: new Uint8Array(await blob.arrayBuffer())[0],
        close() {
            closed++;
        },
    });
    globalThis.document = {
        createElement() {
            let value = 0;
            return {
                getContext() {
                    return {
                        drawImage(bitmap) {
                            value = bitmap.value;
                        },
                        getImageData() {
                            return { data: new Uint8ClampedArray(16).fill(value) };
                        },
                    };
                },
            };
        },
    };
    t.after(() => {
        globalThis.createImageBitmap = oldBitmap;
        globalThis.document = oldDocument;
    });
    const mock = mockGazeService((_spec, body) => {
        const clip = Buffer.from(body.clip, 'base64');
        assert.equal(clip.length, 48);
        assert.deepEqual([clip[0], clip[16], clip[32]], [0, 1, 2]);
        return remoteResult;
    });
    assert(eligibleLiveWorkflow(recipe, registry));
    const definition = workflowProcessor(recipe, registry, ['image'], {
        serviceIds: new Map([['visual', 'server']]),
        openRuntime: () => ({ models: serviceOnlyExecution('visual', mock.open), dispose() {} }),
    });
    const rows = [],
        errors = [],
        pipeline = new LivePipeline(
            [
                {
                    definition,
                    bindings: { camera: 'camera.frames', clip: 'camera.frames' },
                    intervalMs: 1,
                },
            ],
            (row) => rows.push(row),
            (_id, e) => errors.push(e),
        );
    try {
        await pipeline.initialize();
        for (const p of raw) {
            pipeline.offer(p);
            for (let i = 0; i < 100; i++) {
                const stats = Object.values(pipeline.stats())[0];
                if (stats.processed + stats.skipped + stats.errors >= p.sequence + 1) break;
                await new Promise((r) => setTimeout(r, 5));
            }
        }
        assert.deepEqual(errors, []);
        assert.equal(mock.requests.length, 1);
        await clearBitmapCache();
        assert.equal(closed, 3);
        assert.equal(rows.length, 2);
        const density = rows.find((r) => r.artifact?.type === 'tensor.map');
        assert.deepEqual(density.artifact.value.density.data, Float32Array.from(remoteResult.map));
        assert.equal(density.sequence, 2);
        assert.equal(density.sourceHash, await hashBlob(anchor.asset.blob));
        const provenance = density.provenance.liveInputs.find((i) => i.slot === 'clip');
        assert.deepEqual(
            provenance.window.samples.map((s) => s.sequence),
            [0, 1, 2],
        );
        assert.equal(provenance.window.samples[0].hash, await hashBlob(raw[0].asset.blob));
        assert.equal(
            provenance.inputHash,
            await hashBlob(
                new Blob([
                    new Uint8Array(16),
                    new Uint8Array(16).fill(1),
                    new Uint8Array(16).fill(2),
                ]),
            ),
        );
        const { encodeObservation, decodeObservation } = await import(
            '../../../app/src/streaming/observation-codec.js'
        );
        const recovered = await decodeObservation(await encodeObservation(density));
        assert.deepEqual(recovered.provenance, density.provenance);
        assert.deepEqual(
            recovered.artifact.value.density.data,
            density.artifact.value.density.data,
        );
    } finally {
        pipeline.stop();
    }
});

test('registered remote whole-path steps cache one accepted prediction, reject discarded steps and reset on source change', async () => {
    const recipe = builtinWorkflow('remote-visual').flows.find(
        (f) => f.id === 'remote-visual-path-step',
    );
    const registry = createNodeRegistry(),
        state = new StatefulFlow(recipe, registry);
    const mock = mockGazeService(() => ({
        scanpath: [
            { x: 0.1, y: 0.2, duration: 120 },
            { x: 0.3, y: 0.4, duration: 210 },
            { x: 0.5, y: 0.6 },
        ],
        latency: 17,
    }));
    const prepare = (asset = sample) =>
        state.prepare(
            {
                inputs: { sample: { type: 'asset', value: asset } },
                models: serviceOnlyExecution('visual', mock.open),
            },
            signal(),
        );
    assert(eligibleSourceFlow(recipe, registry));
    const output = (step) => step.run.outputs.get('step');
    const a = await prepare();
    assert.equal(output(a).prediction.value.fixation.duration, 120);
    a.commit();
    const b = await prepare();
    assert.equal(output(b).prediction.value.fixation.x, 0.3);
    b.discard();
    const c = await prepare();
    assert.equal(output(c).prediction.value.fixation.x, 0.3);
    c.commit();
    const d = await prepare();
    assert.equal(output(d).decision.value, 1);
    assert.equal(output(d).prediction.value.fixation.x, 0.5);
    d.commit();
    assert.equal(mock.requests.length, 1);
    const e = await prepare();
    assert.equal(output(e).prediction.value.fixation.x, 0.1);
    e.commit();
    const other = { ...sample, blob: new Blob(['new image'], { type: 'image/png' }) };
    const f = await prepare(other);
    assert.equal(output(f).prediction.value.fixation.x, 0.1);
    assert.equal(output(f).prediction.value.sourceHash, await hashBlob(other.blob));
    f.commit();
    assert.equal(mock.requests.length, 3);
    state.dispose();
});

test('whole-path host traversal cannot advance feedback after source ownership changes', async () => {
    const { PathTraversal } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/path-traversal.js'
    );
    const traversal = new PathTraversal();
    let calls = 0,
        current = true;
    const infer = async () => {
        calls++;
        return {
            scanpath: [
                { x: 0.1, y: 0.2 },
                { x: 0.3, y: 0.4 },
            ],
        };
    };
    assert.equal((await traversal.next(infer, 10, signal(), () => current)).fixation.x, 0.1);
    current = false;
    assert.equal(await traversal.next(infer, 20, signal(), () => current), null);
    current = true;
    assert.equal((await traversal.next(infer, 30, signal(), () => current)).fixation.x, 0.3);
    assert.equal(traversal.frameTimeMs, 10);
    assert.equal(calls, 1);
    traversal.reset();
    assert.equal((await traversal.next(infer, 40)).fixation.x, 0.1);
    assert.equal(traversal.frameTimeMs, 40);
    assert.equal(calls, 2);
});
