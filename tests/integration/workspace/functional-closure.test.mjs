// tests/integration/workspace/functional-closure.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { tensorBinary } from '../../../app/src/execution/tensor-binary.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { setFeedbackRoute, setOutputRoute, validateGraph } from '../../../app/src/flows/graph.js';
import { contextSlots } from '../../../app/src/flows/inputs.js';
import {
    decodeRun,
    encodeRun,
    FlowRunArchive,
    flowArchiveRange,
    matchesFlowArchive,
    readFlowRun,
} from '../../../app/src/flows/run-archive.js';
import { runSessionFlow, sessionInputProviders } from '../../../app/src/flows/session-context.js';
import { playbackArchives } from '../../../app/src/models/playback-archive.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    composeSourceCollection,
    sourceCollection,
    sourceInstanceKey,
} from '../../../app/src/session/source-collection.js';
import {
    createViewerSession,
    validateViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { AlignedPacketBuffer } from '../../../app/src/streaming/aligned-packets.js';
import { appendSummary } from '../../../app/src/streaming/journal.js';
import { observationTracks } from '../../../app/src/streaming/media-journal.js';
import { LivePipeline } from '../../../app/src/streaming/runtime.js';
import { eligibleLiveWorkflow, workflowProcessor } from '../../../app/src/streaming/workflow.js';
import { routedPredictionLayers } from '../../../app/src/viewers/predictions.js';
import { SampleTabStore, sampleTabKey } from '../../../app/src/viewers/sample-tabs.js';
import { SessionClock } from '../../../app/src/viewers/session-clock.js';
import { savedFlowBindings } from '../../../app/src/viewers/session-presentation.js';

const file = (name, mime, text = 'same') => ({
    name,
    mime,
    blob: new Blob([text], { type: mime }),
});
const node = (id, type, settings = {}) => ({ id, type, version: 1, x: 0, y: 0, settings });
const edge = (id, from, out, to, input) => ({ id, from, out, to, in: input });
const flow = (nodes, edges = []) => ({
    schemaVersion: 1,
    id: 'test-closure',
    name: 'Functional closure',
    nodes,
    edges,
});
const signal = () => new AbortController().signal;
const bind = (...pairs) => new Map(pairs.map(([key, s]) => [key, sourceInstanceKey(s)]));
const packet = (sourceId, sequence, timeMs, asset, durationMs, metadata) => ({
    sourceId,
    sequence,
    timeMs,
    asset,
    ...(durationMs ? { durationMs } : {}),
    ...(metadata ? { metadata } : {}),
});
const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
async function until(predicate) {
    for (let i = 0; i < 100 && !predicate(); i++) await pause();
    assert(predicate());
}
function memoryStore() {
    const headers = new Map(),
        chunks = new Map();
    return {
        headers,
        chunks,
        async create(m) {
            headers.set(m.id, structuredClone(m));
        },
        async append(id, c) {
            headers.set(id, appendSummary(headers.get(id), c));
            chunks.set(`${id}:${c.trackId}:${c.sequence}`, c);
        },
        async finish(id, state, issue) {
            const next = { ...headers.get(id), state, ...(issue ? { issue } : {}) };
            headers.set(id, next);
            return next;
        },
        async list() {
            return [...headers.values()];
        },
        async read(id, t, s) {
            return chunks.get(`${id}:${t}:${s}`);
        },
        async remove(id) {
            headers.delete(id);
        },
        async sourceRange(id, t, start, end, limit, after) {
            return [...chunks]
                .filter(
                    ([key, c]) =>
                        key.startsWith(`${id}:${t}:`) &&
                        c.sourceTimeMs >= start &&
                        c.sourceTimeMs <= end &&
                        (!after ||
                            c.sourceTimeMs > after.timeMs ||
                            (c.sourceTimeMs === after.timeMs && c.sequence > after.sequence)),
                )
                .map(([, c]) => ({ timeMs: c.sourceTimeMs, sequence: c.sequence }))
                .sort((a, b) => a.timeMs - b.timeMs || a.sequence - b.sequence)
                .slice(0, limit);
        },
    };
}
const sensor = file(
    'sensor.csv',
    'text/csv',
    'time_ms,x,y\n0,1,10\n500,2,20\n1000,3,30\n1500,4,40\n2000,5,50\n2500,6,60\n3000,7,70',
);
const mapping = { sessionStartMs: 100, sourceStartMs: 500, sourceEndMs: 3000 };
async function sensorHost() {
    const sample = await composeSourceCollection([
            { sample: sensor, timeMapping: mapping },
            { sample: file('reference.txt', 'text/plain') },
        ]),
        clock = new SessionClock();
    clock.configurePlayback(2600);
    clock.seekPlayback(1600);
    return { sample, clock };
}
const seriesNode = (id, slot, duration = 1000) =>
    node(id, 'input.bound-series', { slot, 'window-ms': duration });
const audioNode = (id, slot, duration = 1000) =>
    node(id, 'input.bound-audio', { slot, 'window-ms': duration });
const bound = (id, slot, format = 'any') => node(id, 'input.bound-asset', { slot, format });

test('mapped numeric windows preserve original sample timestamps and independently configured slot options', async () => {
    const registry = createNodeRegistry(),
        host = await sensorHost(),
        g = flow([seriesNode('long', 'long'), seriesNode('short', 'short', 500)]);
    const bindings = bind(['long', host.sample], ['short', host.sample]);
    const r = await runSessionFlow(g, registry, host, bindings, signal());
    assert.deepEqual(r.outputs.get('long').series.value.time, [1000, 1500, 2000]);
    assert.deepEqual(r.outputs.get('short').series.value.channels[0].values, [4, 5]);
    const [a, b] = r.inputProvenance;
    assert.equal(a.sourceWindowStartMs, 1000);
    assert.equal(b.sourceWindowStartMs, 1500);
    assert.notEqual(a.windowHash, b.windowHash);
    assert.match(
        validateGraph(
            flow([seriesNode('a', 'same'), seriesNode('b', 'same', 500)]),
            registry,
        ).errors.join(' '),
        /Conflicting/,
    );
    host.clock.seekPlayback(200);
    await assert.rejects(runSessionFlow(g, registry, host, bindings, signal()), /coverage/);
});

test('recorded audio windows share PCM encoding and reject missing coverage', async () => {
    const old = globalThis.OfflineAudioContext;
    let calls = 0;
    globalThis.OfflineAudioContext = class {
        constructor(_c, _l, r) {
            assert.equal(r, 16000);
        }
        async decodeAudioData() {
            calls++;
            return {
                sampleRate: 16000,
                numberOfChannels: 2,
                length: 48000,
                duration: 3,
                getChannelData: () => new Float32Array(48000).fill(0.5),
            };
        }
    };
    try {
        const registry = createNodeRegistry(),
            sample = await composeSourceCollection([
                { sample: file('audio.wav', 'audio/wav'), timeMapping: mapping },
                { sample: file('reference.txt', 'text/plain') },
            ]),
            clock = new SessionClock();
        clock.configurePlayback(2600);
        clock.seekPlayback(1600);
        const g = flow([audioNode('a', 'a'), audioNode('b', 'b', 500)]),
            bindings = bind(['a', sample], ['b', sample]);
        const run = await runSessionFlow(g, registry, { sample, clock }, bindings, signal());
        assert.equal(calls, 1);
        const audio = run.outputs.get('a').asset.value.blob,
            view = new DataView(await audio.arrayBuffer());
        assert.equal(view.getUint32(24, true), 16000);
        assert.equal(view.getUint16(22, true), 1);
        assert.equal(view.getInt16(44, true), 16384);
        assert.equal(audio.size, 32044);
        assert.equal(run.inputProvenance[0].windowHash, await hashBlob(audio));
        assert.equal(run.inputProvenance[0].sourceWindowEndMs, 2000);
        clock.seekPlayback(200);
        await assert.rejects(
            runSessionFlow(g, registry, { sample, clock }, bindings, signal()),
            /coverage/,
        );
    } finally {
        globalThis.OfflineAudioContext = old;
    }
});

test('live numeric input uses explicit packet-local timing and refuses ambiguous sensor clocks', async () => {
    const registry = createNodeRegistry(),
        slot = contextSlots(flow([seriesNode('sensor', 'sensor', 500)]), registry)[0],
        provider = sessionInputProviders.get(slot);
    const raw = packet(
        'sensor.reading',
        1,
        2000,
        file('window.csv', 'text/csv', 'time_ms,x\n0,1\n500,2\n1000,3'),
        1000,
        { timeBasis: 'packet-relative-ms' },
    );
    const input = await provider.resolveLive(raw, slot, signal());
    assert.deepEqual(input.artifact.value.time, [0, 500]);
    assert.equal(input.packet.timeMs, 2500);
    assert.equal(input.packet.durationMs, 500);
    await assert.rejects(
        provider.resolveLive({ ...raw, metadata: undefined }, slot, signal()),
        /packet-relative/,
    );
});

test('saved source bindings use session transactions, survive promotion and manifest v5 round-trip', async () => {
    const sample = file('a.txt', 'text/plain'),
        tabs = new SampleTabStore(),
        key = sampleTabKey(sample);
    tabs.open(key, sample, []);
    tabs.editPresentation(key, {
        type: 'bind-flow',
        flow: 'recipe@1:flow',
        slot: 'left',
        source: sourceInstanceKey(sample),
    });
    assert.equal(
        savedFlowBindings(tabs.get(key).presentation, 'recipe@1:flow').get('left'),
        'a.txt',
    );
    await tabs.edit(key, { type: 'add', files: [file('b.txt', 'text/plain')] });
    const entry = tabs.get(key),
        [a, b] = sourceCollection(entry.sample).sources;
    assert.equal(
        savedFlowBindings(entry.presentation, 'recipe@1:flow').get('left'),
        a.ref.instanceId,
    );
    tabs.editPresentation(key, {
        type: 'bind-flow',
        flow: 'recipe@1:flow',
        slot: 'right',
        source: b.ref.instanceId,
    });
    tabs.step(key, 'undo');
    assert.equal(savedFlowBindings(entry.presentation, 'recipe@1:flow').has('right'), false);
    tabs.step(key, 'redo');
    const saved = await createViewerSession(
        entry.sample,
        [],
        'Saved flow bindings',
        undefined,
        entry.presentation,
    );
    assert.equal(saved.viewer.version, 8);
    const reopened = await viewerSessionSample(await unpackSession(await packSession(saved)));
    assert.deepEqual(reopened.viewerPresentation, entry.presentation);
    const broken = structuredClone(saved);
    broken.viewer.version = 4;
    await assert.rejects(validateViewerSession(broken));
    assert.throws(
        () =>
            tabs.editPresentation(key, {
                type: 'bind-flow',
                flow: 'recipe@1:flow',
                slot: 'right',
                source: 'missing',
            }),
        /not in this session/,
    );
});

test('bounded live alignment selects recent packets by end time, rejects gaps and prevents reuse', () => {
    const buffer = new AlignedPacketBuffer(
        [
            { name: 'camera', sourceId: 'camera.frames', formats: ['image'] },
            { name: 'audio', sourceId: 'microphone.pcm', formats: ['audio'] },
        ],
        150,
    );
    const image = file('frame.png', 'image/png'),
        audio = file('window.wav', 'audio/wav');
    assert.equal(buffer.offer(packet('camera.frames', 0, 200, image)), undefined);
    assert.equal(buffer.offer(packet('microphone.pcm', 0, 0, audio, 1000)), undefined);
    const set = buffer.offer(packet('camera.frames', 1, 1050, image));
    assert.equal(set.packets.get('audio').sequence, 0);
    assert.equal(set.timeMs, 1050);
    buffer.accept(set.packets);
    assert.equal(buffer.offer(packet('camera.frames', 2, 1150, image)), undefined);
    const next = buffer.offer(packet('microphone.pcm', 1, 1000, audio, 150));
    assert.equal(next.packets.get('camera').sequence, 2);
});

function countGraph(registry) {
    const g = flow(
        [
            bound('a', 'left'),
            bound('b', 'right'),
            node('length-a', 'asset.byte-length'),
            node('length-b', 'asset.byte-length'),
        ],
        [
            edge('a', 'a', 'asset', 'length-a', 'asset'),
            edge('b', 'b', 'asset', 'length-b', 'asset'),
        ],
    );
    return setOutputRoute(
        setOutputRoute(g, registry, 'length-a', 'length', 'left'),
        registry,
        'length-b',
        'length',
        'right',
    );
}

test('named live workflow executes one graph on two input packets and retains each output on its bound source', async () => {
    const registry = createNodeRegistry(),
        g = countGraph(registry);
    assert(eligibleLiveWorkflow(g, registry));
    const definition = workflowProcessor(g, registry, ['text']),
        selection = {
            definition,
            bindings: { left: 'left.sensor', right: 'right.sensor' },
            intervalMs: 1,
        };
    const rows = [],
        errors = [],
        pipeline = new LivePipeline(
            [selection],
            (row) => rows.push(row),
            (_id, e) => errors.push(e),
        );
    await pipeline.initialize();
    try {
        const a = file('a.txt', 'text/plain', 'a'),
            b = file('b.txt', 'text/plain', 'bbbb');
        pipeline.offer(packet('left.sensor', 0, 100, a));
        pipeline.offer(packet('right.sensor', 0, 130, b));
        await until(() => rows.length === 2);
        assert.deepEqual(
            rows.map((r) => [r.sourceId, r.artifact.value]),
            [
                ['left.sensor', 1],
                ['right.sensor', 4],
            ],
        );
        assert.equal(rows[0].sourceHash, await hashBlob(a.blob));
        assert.equal(rows[1].sourceHash, await hashBlob(b.blob));
        assert.equal(rows[0].provenance.liveInputs.length, 2);
        assert.deepEqual(
            observationTracks([selection]).map((t) => [t.id, t.metadata.sourceId]),
            [
                ['observations-0-0', 'left.sensor'],
                ['observations-0-1', 'right.sensor'],
            ],
        );
        assert.equal(errors.length, 0);
        pipeline.offer(packet('left.sensor', 1, 200, a));
        await pause();
        assert.equal(rows.length, 2);
    } finally {
        pipeline.stop();
    }
});

test('binary tensor codec preserves numeric types and rejects corrupted payloads', async () => {
    const value = {
        float: { dtype: 'float32', shape: [2], data: Float32Array.of(0.125, -1) },
        int: { dtype: 'int32', shape: [2], data: Int32Array.of(-2147483648, 2147483647) },
    };
    const blob = tensorBinary.encode(value),
        result = await tensorBinary.decode(blob);
    assert.deepEqual({ ...result }, value);
    await assert.rejects(tensorBinary.decode(blob.slice(0, -1)), /descriptor|data/);
    await assert.rejects(
        tensorBinary.decode(new Blob([new Uint8Array([255, 255, 255, 255])])),
        /header/,
    );
});

function annotationGraph(registry) {
    registry.register({
        id: 'test.archive-output',
        name: 'Archive output',
        category: 'Test',
        version: 1,
        inputs: [{ id: 'asset', type: 'asset' }],
        outputs: [
            { id: 'annotation', type: 'viewer.annotations' },
            { id: 'tensor', type: 'tensor.map' },
        ],
        defaults: {},
        validateSettings: () => true,
        async execute(i) {
            return {
                annotation: {
                    type: 'viewer.annotations',
                    value: {
                        sourceHash: await hashBlob(i.asset.value.blob),
                        annotations: [
                            { label: 'Point', geometry: { type: 'point', points: [[0.25, 0.75]] } },
                        ],
                    },
                },
                tensor: {
                    type: 'tensor.map',
                    value: { x: { dtype: 'float32', shape: [3], data: Float32Array.of(1, 2, 3) } },
                },
            };
        },
    });
    return setOutputRoute(
        flow(
            [bound('a', 'left'), node('output', 'test.archive-output')],
            [edge('a', 'a', 'asset', 'output', 'asset')],
        ),
        registry,
        'output',
        'annotation',
        'left',
    );
}

test('local Flow archives retain binary and routed JSON results, verify checksums, and rebind only to the exact reopened session', async () => {
    const registry = createNodeRegistry(),
        g = annotationGraph(registry),
        root = await composeSourceCollection([
            { sample: file('a.png', 'image/png') },
            { sample: file('b.png', 'image/png') },
        ]);
    const [a, b] = sourceCollection(root).sources,
        run = await runSessionFlow(
            g,
            registry,
            { sample: root },
            bind(['left', b.sample]),
            signal(),
        ),
        store = memoryStore();
    const archive = await FlowRunArchive.open(store, root, registry, run, 'untimed');
    assert.equal(await archive.append(run, 0), 0);
    const manifest = await archive.finish();
    assert.equal(manifest.tracks[0].chunks, 1);
    const reopened = await viewerSessionSample(
        await unpackSession(await packSession(await createViewerSession(root, [], 'Experiment'))),
    );
    assert(await matchesFlowArchive(manifest, reopened));
    assert.deepEqual(await playbackArchives(store, root), []);
    const positions = await flowArchiveRange(store, manifest, 0, 0, 10);
    assert.deepEqual(positions, [{ timeMs: 0, sequence: 0 }]);
    const value = await readFlowRun(store, manifest, reopened, registry, positions[0]);
    assert.deepEqual(value.run.outputs.get('output').tensor.value.x.data, Float32Array.of(1, 2, 3));
    const layers = await routedPredictionLayers(value.run, registry, reopened);
    assert.equal(layers[0].layer.annotations[0].sourceInstanceId, b.ref.instanceId);
    assert.notEqual(layers[0].layer.annotations[0].sourceInstanceId, a.ref.instanceId);
    const unrelated = await composeSourceCollection([
        { sample: file('a.png', 'image/png') },
        { sample: file('b.png', 'image/png') },
    ]);
    await assert.rejects(
        readFlowRun(store, manifest, unrelated, registry, positions[0]),
        /another session/,
    );
    const key = `${manifest.id}:flow-runs:0`,
        chunk = store.chunks.get(key);
    store.chunks.set(key, { ...chunk, hash: '0'.repeat(64) });
    await assert.rejects(readFlowRun(store, manifest, reopened, registry, positions[0]), /corrupt/);
});

test('timed archives reject an inconsistent session axis and preserve sampled numeric windows', async () => {
    const registry = createNodeRegistry(),
        host = await sensorHost(),
        g = flow([seriesNode('a', 'sensor')]),
        run = await runSessionFlow(g, registry, host, bind(['sensor', host.sample]), signal()),
        store = memoryStore();
    const archive = await FlowRunArchive.open(store, host.sample, registry, run, 'session');
    await assert.rejects(archive.append(run, 1700), /axis/);
    await archive.append(run, 1600);
    const manifest = await archive.finish();
    const value = await readFlowRun(store, manifest, host.sample, registry, {
        timeMs: 1600,
        sequence: 0,
    });
    assert.equal(value.timeMs, 1600);
    assert.deepEqual(value.run.outputs.get('a').series.value.time, [1000, 1500, 2000]);
    const encoded = await encodeRun(run, registry, 0, 1600);
    await assert.rejects(
        decodeRun(encoded.blob.slice(0, -1), registry, {
            flowHash: run.flowHash,
            sequence: 0,
            timeMs: 1600,
        }),
        /framing/,
    );
});

test('continuous archive callback keeps accepted full results with sequential backpressure and source time', async () => {
    const { runSessionPlaybackFlow } = await import('../../../app/src/flows/explore.js');
    const registry = createNodeRegistry(),
        host = await sensorHost(),
        g = flow([seriesNode('a', 'sensor')]),
        store = memoryStore();
    let archive;
    const samples = [];
    host.clock.startPlayback();
    await runSessionPlaybackFlow({
        flow: g,
        registry,
        host,
        bindings: bind(['sensor', host.sample]),
        signal: signal(),
        intervalMs: 250,
        async archiveSample(run, timeMs) {
            archive ??= await FlowRunArchive.open(store, host.sample, registry, run, 'session');
            await archive.append(run, timeMs);
        },
        onSample(value) {
            samples.push(value);
            assert.equal(store.headers.get(archive.manifest.id).tracks[0].chunks, samples.length);
            host.clock.pausePlayback();
            host.clock.seekPlayback(samples.length === 1 ? 2100 : 2600);
            if (samples.length === 1) host.clock.startPlayback();
        },
    });
    const manifest = await archive.finish();
    assert.equal(samples.length, 2);
    assert.deepEqual(await flowArchiveRange(store, manifest, 0, 2600, 10), [
        { timeMs: 1600, sequence: 0 },
        { timeMs: 2100, sequence: 1 },
    ]);
    assert.deepEqual(
        (
            await readFlowRun(store, manifest, host.sample, registry, { timeMs: 2100, sequence: 1 })
        ).run.outputs.get('a').series.value.time,
        [1500, 2000, 2500],
    );
});

test('camera and microphone packets run through the same typed live workflow with exact adapted audio identity', async () => {
    const old = globalThis.OfflineAudioContext;
    globalThis.OfflineAudioContext = class {
        async decodeAudioData() {
            return {
                sampleRate: 16000,
                numberOfChannels: 1,
                length: 16000,
                duration: 1,
                getChannelData: () => new Float32Array(16000),
            };
        }
    };
    const registry = createNodeRegistry();
    let g = flow(
        [
            node('video', 'input.bound-frame', { slot: 'video' }),
            audioNode('audio', 'audio', 500),
            node('image-bytes', 'asset.byte-length'),
            node('audio-bytes', 'asset.byte-length'),
        ],
        [
            edge('v', 'video', 'asset', 'image-bytes', 'asset'),
            edge('a', 'audio', 'asset', 'audio-bytes', 'asset'),
        ],
    );
    g = setOutputRoute(
        setOutputRoute(g, registry, 'image-bytes', 'length', 'video'),
        registry,
        'audio-bytes',
        'length',
        'audio',
    );
    const definition = workflowProcessor(g, registry, ['image', 'audio']),
        rows = [],
        errors = [],
        pipeline = new LivePipeline(
            [
                {
                    definition,
                    bindings: { video: 'camera.frames', audio: 'microphone.pcm' },
                    intervalMs: 1,
                },
            ],
            (row) => rows.push(row),
            (_id, e) => errors.push(e),
        );
    try {
        await pipeline.initialize();
        pipeline.offer(packet('camera.frames', 0, 980, file('frame.png', 'image/png', 'image')));
        pipeline.offer(
            packet('microphone.pcm', 0, 0, file('audio.wav', 'audio/wav', 'audio'), 1000),
        );
        await until(() => rows.length === 2 || errors.length > 0);
        assert.deepEqual(errors, []);
        const image = rows.find((r) => r.sourceId === 'camera.frames'),
            audio = rows.find((r) => r.sourceId === 'microphone.pcm');
        assert.equal(image.timeMs, 980);
        assert.equal(audio.timeMs, 500);
        assert.equal(audio.durationMs, 500);
        assert.equal(audio.artifact.value, 16044);
        assert.notEqual(
            audio.provenance.liveInputs.find((i) => i.slot === 'audio').packetHash,
            audio.sourceHash,
        );
        assert.equal(
            audio.provenance.liveInputs.find((i) => i.slot === 'audio').inputHash,
            audio.sourceHash,
        );
    } finally {
        pipeline.stop();
        globalThis.OfflineAudioContext = old;
    }
});

test('explicit binary retention uses the shared contextual archive and rejects malformed binary framing', async () => {
    const registry = createNodeRegistry(),
        sample = file('data.bin', 'application/octet-stream', new Uint8Array([0, 255, 23, 19])),
        g = flow(
            [bound('a', 'asset'), node('retain', 'asset.retain-bytes')],
            [edge('a', 'a', 'asset', 'retain', 'asset')],
        );
    const run = await runSessionFlow(g, registry, { sample }, bind(['asset', sample]), signal()),
        store = memoryStore();
    const archive = await FlowRunArchive.open(store, sample, registry, run, 'untimed');
    await archive.append(run, 0);
    const manifest = await archive.finish();
    const value = (
        await readFlowRun(store, manifest, sample, registry, { timeMs: 0, sequence: 0 })
    ).run.outputs.get('retain').file.value;
    assert.equal(value.name, 'data.bin');
    assert.deepEqual(
        new Uint8Array(await value.blob.arrayBuffer()),
        new Uint8Array([0, 255, 23, 19]),
    );
    const { binaryArtifact } = await import('../../../app/src/data/binary-artifact.js');
    await assert.rejects(
        binaryArtifact.binary.decode(new Blob([new Uint8Array([255, 255, 255, 255])])),
        /metadata/,
    );
});

test('contextual playback exports committed feedback and resumes from its exact bound source scope', async () => {
    const { runSessionPlaybackFlow, feedbackSessionScope } = await import(
        '../../../app/src/flows/explore.js'
    );
    const registry = createNodeRegistry(),
        { sample } = await sensorHost(),
        clock = new SessionClock(() => 0);
    clock.configurePlayback(2600);
    clock.seekPlayback(1600);
    let g = flow(
        [
            seriesNode('sensor', 'sensor'),
            node('previous', 'input.previous-number', { slot: 'total', initial: 0 }),
            node('value', 'input.number', { value: 2 }),
            node('sum', 'math.add'),
        ],
        [edge('a', 'previous', 'number', 'sum', 'a'), edge('b', 'value', 'number', 'sum', 'b')],
    );
    g = setFeedbackRoute(g, registry, 'total', { node: 'sum', port: 'sum' });
    const bindings = bind(['sensor', sample]),
        scope = await feedbackSessionScope(sample, bindings);
    let checkpoint;
    const first = [];
    clock.startPlayback();
    await runSessionPlaybackFlow({
        flow: g,
        registry,
        host: { sample, clock },
        bindings,
        signal: signal(),
        intervalMs: 250,
        feedbackScope: scope,
        onSample(v) {
            first.push(v.run.outputs.get('sum').sum.value);
        },
        onCheckpoint(c) {
            if (c) {
                checkpoint = c;
                clock.seekPlayback(2600);
            }
        },
    });
    assert.deepEqual(first, [2]);
    assert.equal(checkpoint.nextIndex, 1);
    assert.equal(checkpoint.timeMs, 1600);
    clock.seekPlayback(2100);
    clock.startPlayback();
    const next = [];
    await runSessionPlaybackFlow({
        flow: g,
        registry,
        host: { sample, clock },
        bindings,
        signal: signal(),
        intervalMs: 250,
        feedbackScope: scope,
        resume: checkpoint,
        onSample(v) {
            next.push([v.run.outputs.get('sum').sum.value, v.run.feedback.index]);
        },
        onCheckpoint(c) {
            if (c) clock.seekPlayback(2600);
        },
    });
    assert.deepEqual(next, [[4, 1]]);
    assert.notEqual(scope, await feedbackSessionScope(sample, new Map()));
});

test('source-bound Flow archives reopen whole-source and timed-page scientific outputs without input bytes', async () => {
    const { runSourceFlow, sourceRunReceipt } = await import(
        '../../../app/src/flows/source-run.js'
    );
    const { sourceRunPredictionLayers } = await import('../../../app/src/viewers/predictions.js');
    const { captureSessionArtifact } = await import('../../../app/src/viewers/retain-artifact.js');
    const registry = createNodeRegistry();
    annotationGraph(registry);
    const g = flow(
        [node('source', 'input.sample'), node('output', 'test.archive-output')],
        [edge('a', 'source', 'asset', 'output', 'asset')],
    );
    g.inputFormats = ['image'];
    const store = memoryStore(),
        image = file('image.png', 'image/png');
    const still = await runSourceFlow(g, registry, image, null, 'asset', signal());
    const stillArchive = await FlowRunArchive.open(store, image, registry, still.run, 'untimed');
    await stillArchive.append(still.run, 0);
    const stillManifest = await stillArchive.finish(),
        restoredImage = { ...image };
    const stillRun = (
        await readFlowRun(store, stillManifest, restoredImage, registry, { sequence: 0, timeMs: 0 })
    ).run;
    assert.equal(stillRun.outputs.has('source'), false);
    assert.equal(
        (await sourceRunPredictionLayers(stillRun, g.name, restoredImage))[0].annotations[0]
            .geometry.type,
        'point',
    );
    const pdf = {
            ...file('document.pdf', 'application/pdf'),
            viewerDocumentTimeline: {
                durationMs: 1500,
                visits: [
                    { page: 1, timeMs: 0 },
                    { page: 2, timeMs: 500 },
                ],
            },
        },
        input = file('page.png', 'image/png', 'page two');
    const frame = {
        source: pdf,
        input,
        sourceHash: await hashBlob(pdf.blob),
        frameHash: await hashBlob(input.blob),
        timeMs: 700,
        width: 10,
        height: 20,
        page: 2,
    };
    const result = await runSourceFlow(
        g,
        registry,
        pdf,
        { source: pdf, capture: async () => frame },
        'frame',
        signal(),
    );
    await assert.rejects(
        FlowRunArchive.open(store, { ...pdf }, registry, result.run, 'source'),
        /receipt changed/,
    );
    const archive = await FlowRunArchive.open(store, pdf, registry, result.run, 'source');
    await assert.rejects(archive.append(result.run, 600), /axis/);
    const wrongPage = await runSourceFlow(
        g,
        registry,
        pdf,
        { source: pdf, capture: async () => ({ ...frame, page: 1 }) },
        'frame',
        signal(),
    );
    await assert.rejects(archive.append(wrongPage.run, 700), /document page/);
    assert.equal(await archive.append(result.run, 700), 0);
    const manifest = await archive.finish(),
        source = { ...pdf };
    const changed = {
        ...pdf,
        viewerDocumentTimeline: {
            durationMs: 1500,
            visits: [
                { page: 1, timeMs: 0 },
                { page: 2, timeMs: 800 },
            ],
        },
    };
    assert.equal(await matchesFlowArchive(manifest, changed), false);
    const value = await readFlowRun(store, manifest, source, registry, {
        sequence: 0,
        timeMs: 700,
    });
    assert.equal(value.timeMs, 700);
    assert.deepEqual(sourceRunReceipt(value.run, source).frame, {
        hash: frame.frameHash,
        timeMs: 700,
        width: 10,
        height: 20,
        page: 2,
    });
    assert.deepEqual(value.run.outputs.get('output').tensor.value.x.data, Float32Array.of(1, 2, 3));
    const layers = await sourceRunPredictionLayers(value.run, g.name, source),
        annotation = layers.find((l) => l.annotations.length).annotations[0];
    assert.equal(annotation.page, 2);
    assert.equal(annotation.timeMs, 700);
    assert.equal(annotation.assetHash, frame.sourceHash);
    assert.equal(annotation.frameInput.hash, frame.frameHash);
    const layer = await captureSessionArtifact(value.run, registry, source, 'output', 'tensor');
    assert.equal(layer.frameInput.page, 2);
    assert(layer.binary);
    const { archivedTemporalLayers, retainArchivedTemporalTrack } = await import(
        '../../../app/src/viewers/retain-artifact.js'
    );
    const { artifactStreamKey, readSessionArtifact } = await import(
        '../../../app/src/viewers/session-artifacts.js'
    );
    const positions = await flowArchiveRange(store, manifest, 0, 1500, 10),
        temporal = await archivedTemporalLayers(store, manifest, source, registry, positions[0]);
    assert.equal(temporal.length, 1);
    assert.equal(temporal[0].frameInput.page, 2);
    const kept = await retainArchivedTemporalTrack(
        store,
        manifest,
        source,
        registry,
        positions,
        artifactStreamKey(temporal[0]),
        signal(),
    );
    assert(kept[0].temporalTrack);
    assert.deepEqual(
        (await readSessionArtifact(kept[0], registry.data)).value.x.data,
        Float32Array.of(1, 2, 3),
    );
    assert.deepEqual(
        await archivedTemporalLayers(store, stillManifest, restoredImage, registry, {
            sequence: 0,
            timeMs: 0,
        }),
        [],
    );
    await assert.rejects(
        sourceRunPredictionLayers(value.run, g.name, { ...source }),
        /receipt changed/,
    );
});

test('source playback archives persist complete terminal binary outputs before exposing sampled results', async () => {
    const { runPlaybackFlow } = await import('../../../app/src/flows/explore.js');
    const registry = createNodeRegistry();
    annotationGraph(registry);
    const g = flow(
        [node('source', 'input.sample'), node('output', 'test.archive-output')],
        [edge('a', 'source', 'asset', 'output', 'asset')],
    );
    g.inputFormats = ['image'];
    const source = file('movie.webm', 'video/webm'),
        input = file('frame.png', 'image/png', 'frame'),
        store = memoryStore();
    let ended = false,
        archive;
    const frame = {
        source,
        input,
        sourceHash: await hashBlob(source.blob),
        frameHash: await hashBlob(input.blob),
        timeMs: 500,
        width: 10,
        height: 20,
    };
    const frames = {
        source,
        capture: async () => frame,
        playback: {
            position: () => ({ timeMs: 500, playing: !ended, ended, revision: 0 }),
            capture: async () => frame,
            inspect() {},
        },
    };
    await runPlaybackFlow({
        flow: g,
        registry,
        source,
        frames,
        intervalMs: 250,
        signal: signal(),
        async archiveSample(run, timeMs) {
            archive ??= await FlowRunArchive.open(store, source, registry, run, 'source');
            await archive.append(run, timeMs);
        },
        onSample(value) {
            assert.equal(store.headers.get(archive.manifest.id).tracks[0].chunks, 1);
            assert.equal(value.layers.length, 1);
            assert.equal('full' in value, false);
            ended = true;
        },
    });
    const manifest = await archive.finish();
    assert.deepEqual(
        (
            await readFlowRun(store, manifest, source, registry, { sequence: 0, timeMs: 500 })
        ).run.outputs.get('output').tensor.value.x.data,
        Float32Array.of(1, 2, 3),
    );
});

test('runtime binding receipts pin model bytes and services across saved runs and exclude configuration', async () => {
    const { boundExecution } = await import('../../../app/src/execution/flow-bindings.js');
    const { runSourceFlow } = await import('../../../app/src/flows/source-run.js');
    const { validateRuntimeBindings } = await import(
        '../../../app/src/execution/binding-identity.js'
    );
    const registry = createNodeRegistry();
    annotationGraph(registry);
    const source = file('image.png', 'image/png'),
        g = flow(
            [node('source', 'input.sample'), node('output', 'test.archive-output')],
            [edge('a', 'source', 'asset', 'output', 'asset')],
        ),
        store = memoryStore();
    const graph = new Blob(['weights']),
        graphs = new Map([['model', graph]]),
        remote = new Map([
            ['remote', { id: 'service', protocol: 'media-execution/1', secret: 'never stored' }],
        ]);
    const stub = {
        browser() {
            throw Error('unused');
        },
        chelys() {
            throw Error('unused');
        },
    };
    const runtime = boundExecution({ graphs, remote }, stub);
    graphs.set('model', new Blob(['replacement']));
    remote.set('remote', { id: 'different', protocol: 'media-execution/1' });
    const first = (await runSourceFlow(g, registry, source, null, 'asset', signal(), runtime)).run;
    assert.deepEqual(first.runtimeBindings, {
        graphs: [{ slot: 'model', hash: await hashBlob(graph) }],
        services: [{ slot: 'remote', id: 'service', protocol: 'media-execution/1' }],
    });
    assert(!JSON.stringify(first.runtimeBindings).includes('secret'));
    const second = (
        await runSourceFlow(
            g,
            registry,
            source,
            null,
            'asset',
            signal(),
            boundExecution({ graphs, remote }, stub),
        )
    ).run;
    const archive = await FlowRunArchive.open(store, source, registry, first, 'untimed');
    await assert.rejects(archive.append(second, 0), /bindings changed/);
    await archive.append(first, 0);
    const manifest = await archive.finish();
    assert.deepEqual(
        (await readFlowRun(store, manifest, source, registry, { timeMs: 0, sequence: 0 })).run
            .runtimeBindings,
        first.runtimeBindings,
    );
    assert.throws(
        () =>
            validateRuntimeBindings({
                graphs: [first.runtimeBindings.graphs[0], first.runtimeBindings.graphs[0]],
                services: [],
            }),
        /identity/,
    );
});

test('analysis identity is stable across presentation edits and rejects changed auxiliary input or source instance', async () => {
    const { scientificSessionHash, scientificSourceHash } = await import(
        '../../../app/src/session/source-identity.js'
    );
    const { feedbackSessionScope } = await import('../../../app/src/flows/explore.js');
    const source = {
        ...file('movie.webm', 'video/webm'),
        attachments: [file('calibration.json', 'application/json', '{}')],
    };
    const changed = {
        ...source,
        attachments: [file('calibration.json', 'application/json', '{"x":1}')],
    };
    const edited = { ...source, viewerDraft: { version: 1, items: [] } };
    assert.equal(await scientificSourceHash(source), await scientificSourceHash(edited));
    assert.notEqual(await scientificSourceHash(source), await scientificSourceHash(changed));
    assert.notEqual(await scientificSessionHash(source), await scientificSessionHash(changed));
    assert.notEqual(
        await feedbackSessionScope(source, new Map()),
        await feedbackSessionScope(changed, new Map()),
    );
    const first = await composeSourceCollection([
            { sample: source },
            { sample: file('ref.txt', 'text/plain') },
        ]),
        second = await composeSourceCollection([
            { sample: source },
            { sample: file('ref.txt', 'text/plain') },
        ]);
    assert.notEqual(await scientificSessionHash(first), await scientificSessionHash(second));
});

test('untimed adaptive document Flow advances and repeats with committed feedback and original page receipts', async () => {
    const { runDocumentFlow, documentDecisionPorts } = await import(
        '../../../app/src/flows/document-run.js'
    );
    const { bindDocumentFrames } = await import('../../../app/src/viewers/frame-input.js');
    const { sourceRunReceipt, sourceModes } = await import('../../../app/src/flows/source-run.js');
    const registry = createNodeRegistry(),
        source = file('document.pdf', 'application/pdf', 'pdf bytes');
    registry.register({
        id: 'test.page-policy',
        version: 1,
        name: 'Page policy',
        category: 'Test',
        inputs: [{ id: 'sum', type: 'number' }],
        outputs: [{ id: 'decision', type: 'number' }],
        defaults: {},
        validateSettings: () => true,
        execute(input) {
            return {
                decision: {
                    type: 'number',
                    value: input.sum.value >= 4 ? 2 : input.sum.value % 2 === 0 ? 1 : 0,
                },
            };
        },
    });
    const g = setFeedbackRoute(
        flow(
            [
                node('sample', 'input.sample'),
                node('size', 'asset.byte-length'),
                node('prev', 'input.previous-number', { slot: 'total', initial: 0 }),
                node('sum', 'math.add'),
                node('policy', 'test.page-policy'),
            ],
            [
                edge('a', 'sample', 'asset', 'size', 'asset'),
                edge('b', 'size', 'length', 'sum', 'a'),
                edge('c', 'prev', 'number', 'sum', 'b'),
                edge('d', 'sum', 'sum', 'policy', 'sum'),
            ],
        ),
        registry,
        'total',
        { node: 'sum', port: 'sum' },
    );
    let page = 1,
        revision = 0,
        ready = true;
    const visits = [];
    const binding = bindDocumentFrames(source, {
        rendered: () =>
            ready
                ? { page, blob: new Blob(['x'], { type: 'image/png' }), width: 10, height: 10 }
                : null,
        position: () => ({ timeMs: 0, playing: false, ended: false, revision }),
        pause() {},
        inspect() {},
        document: {
            position: () => ({ page, count: 3, revision, ready }),
            navigate(next) {
                revision++;
                ready = false;
                setTimeout(() => {
                    page = next;
                    ready = true;
                }, 5);
                return revision;
            },
        },
    });
    assert(sourceModes(g, source, binding.source).includes('document'));
    assert.deepEqual(documentDecisionPorts(g, registry), [{ node: 'policy', port: 'decision' }]);
    const store = memoryStore();
    let archive;
    try {
        const count = await runDocumentFlow({
            flow: g,
            registry,
            source,
            frames: binding.source,
            stepsPerPage: 3,
            decision: { node: 'policy', port: 'decision' },
            signal: signal(),
            async persist(run) {
                archive ??= await FlowRunArchive.open(store, source, registry, run, 'untimed');
                await archive.append(run, 0);
            },
            publish(result) {
                visits.push([
                    result.frame.page,
                    result.run.feedback.index,
                    result.run.outputs.get('sum').sum.value,
                ]);
            },
        });
        assert.equal(count, 4);
        assert.deepEqual(visits, [
            [1, 0, 1],
            [1, 1, 2],
            [2, 2, 3],
            [2, 3, 4],
        ]);
        const manifest = await archive.finish(),
            read = await readFlowRun(store, manifest, source, registry, { sequence: 2, timeMs: 0 });
        assert.equal(read.timeMs, undefined);
        assert.equal(sourceRunReceipt(read.run, source).frame.page, 2);
        assert.equal(read.run.feedback.index, 2);
    } finally {
        binding.dispose();
    }
});
test('document traversal rejects stale publication and bounds repeat decisions', async () => {
    const { runDocumentFlow } = await import('../../../app/src/flows/document-run.js');
    const registry = createNodeRegistry(),
        source = file('document.pdf', 'application/pdf', 'pdf bytes');
    registry.register({
        id: 'test.repeat',
        version: 1,
        name: 'Repeat',
        category: 'Test',
        inputs: [{ id: 'asset', type: 'asset' }],
        outputs: [{ id: 'decision', type: 'number' }],
        defaults: {},
        validateSettings: () => true,
        execute() {
            return { decision: { type: 'number', value: 0 } };
        },
    });
    const g = flow(
        [node('sample', 'input.sample'), node('policy', 'test.repeat')],
        [edge('a', 'sample', 'asset', 'policy', 'asset')],
    );
    let page = 1,
        revision = 0;
    const input = file('page.png', 'image/png', 'x'),
        sourceHash = await hashBlob(source.blob),
        frameHash = await hashBlob(input.blob);
    const frames = {
        source,
        async capture() {
            return { source, input, sourceHash, frameHash, page, timeMs: 0, width: 10, height: 10 };
        },
        document: {
            position: () => ({ page, count: 2, revision, ready: true }),
            navigate(next) {
                page = next;
                return ++revision;
            },
        },
    };
    let published = 0,
        persisted = 0;
    await assert.rejects(
        runDocumentFlow({
            flow: g,
            registry,
            source,
            frames,
            stepsPerPage: 2,
            signal: signal(),
            async persist() {
                persisted++;
                revision++;
            },
            publish() {
                published++;
            },
        }),
        /navigation changed/,
    );
    assert.equal(published, 0);
    assert.equal(persisted, 1);
    await assert.rejects(
        runDocumentFlow({
            flow: g,
            registry,
            source,
            frames,
            stepsPerPage: 2,
            decision: { node: 'policy', port: 'decision' },
            signal: signal(),
            publish() {
                published++;
            },
        }),
        /step limit/,
    );
    assert.equal(published, 2);
    assert.equal(page, 1);
});

test('generic numeric nodes support editable traversal policies without a domain-specific node', async () => {
    const { executeFlow } = await import('../../../app/src/flows/execution.js');
    const registry = createNodeRegistry();
    const g = flow(
        [
            node('constant', 'input.number', { value: 4 }),
            node('threshold', 'math.threshold', { threshold: 4, below: 0, equal: 1, above: 2 }),
        ],
        [edge('a', 'constant', 'number', 'threshold', 'number')],
    );
    for (const [value, expected] of [
        [3, 0],
        [4, 1],
        [5, 2],
    ]) {
        const next = structuredClone(g);
        next.nodes[0].settings.value = value;
        const result = await executeFlow(next, registry, signal());
        assert.equal(result.outputs.get('threshold').decision.value, expected);
    }
});

test('pane track filters persist independently and keep source-local PDF state out of companions', async () => {
    const { validateViewportLayout, companionViewportState, viewportRegistry, viewportSources } =
        await import('../../../app/src/viewers/viewport.js');
    const { viewportAnnotationTracks, viewportTrackMatches } = await import(
        '../../../app/src/session/annotation-tracks.js'
    );
    const layout = {
        version: 1,
        mode: 'split',
        primaryTrack: 'left',
        views: [
            {
                id: 'right',
                renderer: { id: 'image.reference', version: 1 },
                source: 'primary',
                annotationTrack: 'right',
            },
        ],
    };
    assert.deepEqual(validateViewportLayout(layout), layout);
    assert.throws(() => validateViewportLayout({ ...layout, primaryTrack: '\u0000' }), /track/);
    const source = file('doc.pdf', 'application/pdf'),
        items = [
            {
                id: 'a',
                streamId: 'left',
                streamName: 'Left',
                geometry: { type: 'point', points: [[0, 0]] },
            },
            {
                id: 'b',
                streamId: 'right',
                streamName: 'Right',
                geometry: { type: 'point', points: [[1, 1]] },
            },
        ];
    assert.deepEqual(
        viewportAnnotationTracks(items, source).map((t) => t.id),
        ['left', 'right'],
    );
    assert.deepEqual(
        items.filter((a) => viewportTrackMatches(a, 'left')).map((a) => a.id),
        ['a'],
    );
    const descriptor = viewportRegistry.get(layout.views[0].renderer);
    assert(descriptor.supports(source));
    assert(descriptor.supports(source, 'companion'));
    assert(
        !descriptor.supports(
            {
                ...source,
                viewerDocumentTimeline: { durationMs: 100, visits: [{ page: 1, timeMs: 0 }] },
            },
            'companion',
        ),
    );
    assert.equal(viewportSources(layout.views[0], source, descriptor)[0], source);
    const result = companionViewportState(
        source,
        file('image.png', 'image/png'),
        {
            annotations: items,
            positionMs: 0,
            sourceVisible: true,
            annotationsVisible: true,
            documentPage: 2,
            documentFrameUrl: 'blob:page',
        },
        items,
    );
    assert.equal(result.documentPage, undefined);
    assert.equal(result.documentFrameUrl, undefined);
});

test('linked dataset annotation ownership rejects ambiguous and stale asset positions', async () => {
    const { resolveLinkedAsset } = await import('../../../app/src/session/annotation.js');
    const record = {
        assets: [
            { hash: 'a', name: 'a' },
            { hash: 'b', name: 'b' },
        ],
    };
    assert.equal(resolveLinkedAsset(record, { hash: 'b', assetIndex: 1 }).asset.name, 'b');
    assert.throws(
        () => resolveLinkedAsset(record, { hash: 'b', assetIndex: 0 }),
        /position changed/,
    );
    const repeated = { assets: [...record.assets, { hash: 'b', name: 'b-copy' }] };
    assert.equal(
        resolveLinkedAsset(repeated, { hash: 'b', assetIndex: 1 }).instanceId,
        'record-asset-1',
    );
    assert.equal(resolveLinkedAsset(repeated, { hash: 'b', assetIndex: 2 }).asset.name, 'b-copy');
    assert.throws(() => resolveLinkedAsset(repeated, { hash: 'b' }), /ambiguous/);
});

test('registered document attention coverage recipe shares the adaptive executor and clears feedback after advancement', async (t) => {
    const { builtinWorkflow } = await import('../../../app/src/recipes/catalogue.js');
    const { runDocumentFlow } = await import('../../../app/src/flows/document-run.js');
    const { coverageStep, isCoverageState, emptyCoverageState } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/coverage-flow.js'
    );
    const registry = createNodeRegistry(),
        recipe = builtinWorkflow('document-attention-coverage').flows[0];
    assert.deepEqual(validateGraph(recipe, registry).errors, []);
    assert.deepEqual(validateGraph(recipe, registry).missingInputs, []);
    assert.equal(recipe.nodes.find((n) => n.id === 'contrast').settings.motion, false);
    const source = file('document.pdf', 'application/pdf', 'document'),
        input = file('page.png', 'image/png', 'identical page bytes'),
        sourceHash = await hashBlob(source.blob),
        frameHash = await hashBlob(input.blob);
    const prediction = {
        sourceHash: frameHash,
        model: { backend: 'heuristic', algorithm: 'contrast-motion-v1' },
        density: { type: 'heatmap', width: 12, height: 12, values: Array(144).fill(0.5) },
    };
    const exact = { map: new Float32Array(144).fill(0.5), width: 12, height: 12 };
    const oldBitmap = globalThis.createImageBitmap;
    globalThis.createImageBitmap = async () => ({ width: 120, height: 60, close() {} });
    t.after(() => {
        globalThis.createImageBitmap = oldBitmap;
    });
    assert.equal(
        coverageStep(
            { ...prediction, density: { ...prediction.density, values: Array(144).fill(0) } },
            { ...exact, map: new Float32Array(144) },
            emptyCoverageState(),
            0.8,
            10,
            120,
            60,
        ).decision,
        1,
    );
    assert.throws(
        () =>
            coverageStep(
                prediction,
                { ...exact, map: new Float32Array(144) },
                emptyCoverageState(),
                0.8,
                10,
                120,
                60,
            ),
        /does not match/,
    );
    assert.throws(
        () =>
            coverageStep(
                prediction,
                exact,
                { sourceHash: null, history: [{ x: 0.1, y: 0.2 }] },
                0.8,
                10,
                120,
                60,
            ),
        /valid density/,
    );
    assert(!isCoverageState({ sourceHash: frameHash, history: [{ x: -1, y: 0 }] }));
    registry.register({
        id: 'test.static-density',
        version: 1,
        name: 'Static density',
        category: 'Test',
        inputs: [{ id: 'asset', type: 'asset' }],
        outputs: [
            { id: 'prediction', type: 'attention.visual-result' },
            { id: 'exact', type: 'attention.runtime-prediction' },
        ],
        defaults: {},
        validateSettings: () => true,
        execute() {
            return {
                prediction: { type: 'attention.visual-result', value: prediction },
                exact: { type: 'attention.runtime-prediction', value: exact },
            };
        },
    });
    const graph = setFeedbackRoute(
        flow(
            [
                node('sample', 'input.sample'),
                node('density', 'test.static-density'),
                node('policy', 'attention.document-coverage', {
                    slot: 'coverage-state',
                    threshold: 1,
                    budget: 2,
                }),
            ],
            [
                edge('source-density', 'sample', 'asset', 'density', 'asset'),
                edge('density-policy', 'density', 'prediction', 'policy', 'prediction'),
                edge('exact-policy', 'density', 'exact', 'policy', 'exact'),
                edge('sample-policy', 'sample', 'asset', 'policy', 'asset'),
            ],
        ),
        registry,
        'coverage-state',
        { node: 'policy', port: 'state' },
    );
    let page = 1,
        revision = 0;
    const frames = {
        source,
        async capture() {
            return { source, input, sourceHash, frameHash, page, timeMs: 0, width: 12, height: 12 };
        },
        document: {
            position: () => ({ page, count: 2, revision, ready: true }),
            navigate(next) {
                page = next;
                return ++revision;
            },
        },
    };
    const steps = [],
        store = memoryStore();
    let archive;
    const count = await runDocumentFlow({
        flow: graph,
        registry,
        source,
        frames,
        stepsPerPage: 2,
        decision: { node: 'policy', port: 'decision' },
        signal: signal(),
        async persist(run) {
            archive ??= await FlowRunArchive.open(store, source, registry, run, 'untimed');
            await archive.append(run, 0);
        },
        publish(result) {
            const values = result.run.outputs.get('policy');
            steps.push([
                result.frame.page,
                values.decision.value,
                values.prediction.value.fixation,
                values.coverage.value,
                values.state.value.history.length,
            ]);
        },
    });
    assert.equal(count, 4);
    assert.deepEqual(
        steps.map((s) => [s[0], s[1], s[4]]),
        [
            [1, 0, 1],
            [1, 1, 0],
            [2, 0, 1],
            [2, 1, 0],
        ],
    );
    assert.deepEqual(steps[0][2], steps[2][2]);
    assert.notDeepEqual(steps[0][2], steps[1][2]);
    assert(steps[1][3] >= steps[0][3]);
    const manifest = await archive.finish(),
        reopened = await readFlowRun(store, manifest, source, registry, { sequence: 2, timeMs: 0 });
    assert.deepEqual(reopened.run.outputs.get('policy').prediction.value.fixation, steps[2][2]);
    assert.deepEqual(reopened.run.outputs.get('policy').density.value.density.data, exact.map);
});

test('registered coverage matches the native document policy on original non-square density and frame dimensions', async () => {
    const { coverageStep, emptyCoverageState } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/coverage-flow.js'
    );
    const { DocumentAttentionPass } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/document-pass.js'
    );
    const { retainSourceVisualPrediction } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/visual-flow.js'
    );
    const width = 257,
        height = 173,
        frameWidth = 1600,
        frameHeight = 900;
    const map = Float32Array.from({ length: width * height }, (_, i) => ((i * 23) % 251) / 250);
    const exact = { map, width, height },
        hash = 'a'.repeat(64),
        preview = retainSourceVisualPrediction(exact, hash, {
            backend: 'heuristic',
            algorithm: 'contrast-motion-v1',
        });
    assert.equal(preview.density.width, 128);
    assert(preview.density.height < height);
    const native = new DocumentAttentionPass(),
        history = [];
    let state = emptyCoverageState();
    for (let i = 0; i < 3; i++) {
        const step = coverageStep(preview, exact, state, 1, 5, frameWidth, frameHeight);
        const result = native.applyDensity(exact, { frameWidth, frameHeight }, history, [], true),
            fixation = { ...result.fixation };
        native.visit(fixation, true);
        history.push(fixation);
        state = step.state;
        assert.deepEqual(
            [step.prediction.fixation.x, step.prediction.fixation.y],
            [fixation.x, fixation.y],
        );
        assert.equal(step.coverage, fixation.coverage);
        assert.deepEqual(step.tensor.density.shape, [height, width]);
        assert.equal(step.tensor.density.data, map);
    }
});

test('independent document panes isolate source and page without borrowing timed playback state', async () => {
    const { supportsIndependentDocument, independentDocumentViewportState } = await import(
        '../../../app/src/viewers/viewport.js'
    );
    const { composeSourceCollection, sourceCollection, bindSampleAnnotations } = await import(
        '../../../app/src/session/source-collection.js'
    );
    const root = await composeSourceCollection([
        { sample: file('first.pdf', 'application/pdf', 'same') },
        { sample: file('other.pdf', 'application/pdf', 'same') },
    ]);
    const [a, b] = sourceCollection(root).sources;
    const point = (id, page, extra = {}) => ({
        id,
        assetHash: a.ref.hash,
        geometry: { type: 'point', points: [[0.1, 0.2]] },
        label: id,
        page,
        ...extra,
    });
    const items = [
        ...bindSampleAnnotations(
            [point('first', 1), point('second', 2), point('timed', 2, { timeMs: 25 })],
            a.sample,
        ),
        ...bindSampleAnnotations([point('foreign', 2)], b.sample),
    ];
    const state = {
        annotations: items,
        positionMs: 500,
        sessionPositionMs: 600,
        ordinal: 4,
        sourceVisible: true,
        annotationsVisible: true,
        sourceActive: true,
    };
    const pane = independentDocumentViewportState(a.sample, state, items, 2, 'blob:page');
    assert.deepEqual(
        pane.annotations.map((a) => a.id),
        ['second'],
    );
    assert.equal(pane.positionMs, 0);
    assert.equal(pane.sessionPositionMs, undefined);
    assert.equal(pane.ordinal, undefined);
    assert.equal(pane.documentPage, 2);
    assert.equal(pane.documentTimed, false);
    assert.equal(
        independentDocumentViewportState(a.sample, state, items, 2, '').sourceActive,
        false,
    );
    assert(
        !supportsIndependentDocument({
            ...a.sample,
            viewerDocumentTimeline: { durationMs: 100, visits: [{ page: 1, timeMs: 0 }] },
        }),
    );
    assert.throws(
        () => independentDocumentViewportState(a.sample, state, items, 0, 'blob:page'),
        /untimed/,
    );
});

test('retained Flow samples atomically keep resumable feedback with exact run identity', async () => {
    const { runSessionPlaybackFlow, feedbackSessionScope } = await import(
        '../../../app/src/flows/explore.js'
    );
    const { readFlowArchiveCheckpoint } = await import('../../../app/src/flows/run-archive.js');
    const registry = createNodeRegistry(),
        { sample } = await sensorHost(),
        clock = new SessionClock(() => 0);
    clock.configurePlayback(2600);
    clock.seekPlayback(1600);
    let g = flow(
        [
            seriesNode('sensor', 'sensor'),
            node('previous', 'input.previous-number', { slot: 'total', initial: 0 }),
            node('value', 'input.number', { value: 2 }),
            node('sum', 'math.add'),
        ],
        [edge('a', 'previous', 'number', 'sum', 'a'), edge('b', 'value', 'number', 'sum', 'b')],
    );
    g = setFeedbackRoute(g, registry, 'total', { node: 'sum', port: 'sum' });
    const bindings = bind(['sensor', sample]),
        scope = await feedbackSessionScope(sample, bindings, new Map(), {
            axis: 'session',
            intervalMs: 250,
        }),
        store = memoryStore();
    let archive, firstId;
    assert.notEqual(
        scope,
        await feedbackSessionScope(sample, bindings, new Map(), {
            axis: 'source',
            intervalMs: 250,
        }),
    );
    assert.notEqual(
        scope,
        await feedbackSessionScope(sample, bindings, new Map(), {
            axis: 'session',
            intervalMs: 500,
        }),
    );
    clock.startPlayback();
    await runSessionPlaybackFlow({
        flow: g,
        registry,
        host: { sample, clock },
        bindings,
        signal: signal(),
        intervalMs: 250,
        feedbackScope: scope,
        async archiveSample(run, timeMs, checkpoint) {
            assert.equal(checkpoint.previousRunId, run.id);
            firstId = run.id;
            archive = await FlowRunArchive.open(store, sample, registry, run, 'session', scope);
            await assert.rejects(
                archive.append(run, timeMs, 0, { ...checkpoint, previousRunId: 'wrong' }),
                /does not match/,
            );
            await assert.rejects(archive.append(run, timeMs), /scope (or axis )?changed/);
            await archive.append(run, timeMs, 0, checkpoint);
        },
        onSample() {
            clock.seekPlayback(2600);
        },
    });
    const manifest = await archive.finish('Interrupted');
    const checkpoint = await readFlowArchiveCheckpoint(store, manifest, sample, registry);
    assert.equal(checkpoint.previousRunId, firstId);
    assert.equal(checkpoint.nextIndex, 1);
    assert.equal(checkpoint.timeMs, 1600);
    clock.seekPlayback(2100);
    clock.startPlayback();
    const values = [];
    await runSessionPlaybackFlow({
        flow: g,
        registry,
        host: { sample, clock },
        bindings,
        signal: signal(),
        intervalMs: 250,
        feedbackScope: scope,
        resume: checkpoint,
        onSample(v) {
            values.push([v.run.outputs.get('sum').sum.value, v.run.feedback.previousRunId]);
        },
        onCheckpoint(c) {
            if (c) clock.seekPlayback(2600);
        },
    });
    assert.deepEqual(values, [[4, firstId]]);
    const key = `${manifest.id}:flow-runs:0`,
        chunk = store.chunks.get(key);
    store.chunks.set(key, { ...chunk, hash: '0'.repeat(64) });
    await assert.rejects(readFlowArchiveCheckpoint(store, manifest, sample, registry), /corrupt/);
});

test('document archive recovery preserves page budget, feedback and the next traversal position', async () => {
    const { runDocumentFlow } = await import('../../../app/src/flows/document-run.js');
    const { readFlowArchiveCheckpoint } = await import('../../../app/src/flows/run-archive.js');
    const source = file('document.pdf', 'application/pdf', 'pdf bytes'),
        input = file('frame.png', 'image/png', 'x'),
        registry = createNodeRegistry();
    const sourceHash = await hashBlob(source.blob),
        frameHash = await hashBlob(input.blob);
    const g = setFeedbackRoute(
        flow(
            [
                node('sample', 'input.sample'),
                node('size', 'asset.byte-length'),
                node('prev', 'input.previous-number', { slot: 'total', initial: 0 }),
                node('sum', 'math.add'),
            ],
            [
                edge('a', 'sample', 'asset', 'size', 'asset'),
                edge('b', 'size', 'length', 'sum', 'a'),
                edge('c', 'prev', 'number', 'sum', 'b'),
            ],
        ),
        registry,
        'total',
        { node: 'sum', port: 'sum' },
    );
    let page = 1,
        revision = 0;
    const frames = {
        source,
        async capture() {
            return { source, input, sourceHash, frameHash, page, timeMs: 0, width: 10, height: 10 };
        },
        document: {
            position: () => ({ page, count: 2, revision, ready: true }),
            navigate(next) {
                page = next;
                return ++revision;
            },
        },
    };
    const store = memoryStore();
    let archive, firstId;
    const options = { flow: g, registry, source, frames, stepsPerPage: 2, signal: signal() };
    await assert.rejects(
        runDocumentFlow({
            ...options,
            async persist(run, c) {
                firstId = run.id;
                archive = await FlowRunArchive.open(
                    store,
                    source,
                    registry,
                    run,
                    'untimed',
                    c.scope,
                );
                await archive.append(run, 0, 0, c);
            },
            publish() {
                throw Error('Interrupted');
            },
        }),
        /Interrupted/,
    );
    const manifest = await archive.finish('Interrupted'),
        checkpoint = await readFlowArchiveCheckpoint(store, manifest, source, registry);
    assert.equal(checkpoint.nextPage, 1);
    assert.equal(checkpoint.stepsOnNextPage, 1);
    assert.equal(checkpoint.previousRunId, firstId);
    await assert.rejects(
        runDocumentFlow({
            ...options,
            stepsPerPage: 3,
            resume: checkpoint,
            publish() {
                assert.fail('Invalid resume executed');
            },
        }),
        /configuration/,
    );
    frames.document.navigate(2);
    const visits = [];
    let final;
    assert.equal(
        await runDocumentFlow({
            ...options,
            resume: checkpoint,
            async persist(_run, c) {
                final = c;
            },
            publish(result, index) {
                visits.push([
                    result.frame.page,
                    index,
                    result.run.outputs.get('sum').sum.value,
                    result.run.feedback.previousRunId,
                ]);
            },
        }),
        4,
    );
    assert.deepEqual(
        visits.map((row) => row.slice(0, 3)),
        [
            [1, 1, 2],
            [2, 2, 3],
            [2, 3, 4],
        ],
    );
    assert.equal(visits[0][3], firstId);
    assert.equal(final.nextPage, null);
    await assert.rejects(
        runDocumentFlow({
            ...options,
            resume: final,
            publish() {
                assert.fail('Completed run resumed');
            },
        }),
        /has finished/,
    );
});

test('stateless playback checkpoints resume after the last archived source position', async () => {
    const { runSessionPlaybackFlow, feedbackSessionScope } = await import(
        '../../../app/src/flows/explore.js'
    );
    const { readFlowArchiveCheckpoint } = await import('../../../app/src/flows/run-archive.js');
    const registry = createNodeRegistry(),
        { sample } = await sensorHost(),
        clock = new SessionClock(() => 0);
    clock.configurePlayback(2600);
    clock.seekPlayback(1600);
    const g = flow([seriesNode('sensor', 'sensor')]),
        bindings = bind(['sensor', sample]),
        scope = await feedbackSessionScope(sample, bindings),
        store = memoryStore();
    let archive;
    clock.startPlayback();
    const options = {
        flow: g,
        registry,
        host: { sample, clock },
        bindings,
        signal: signal(),
        intervalMs: 250,
        feedbackScope: scope,
    };
    await runSessionPlaybackFlow({
        ...options,
        async archiveSample(run, timeMs, checkpoint) {
            assert.equal(checkpoint.nextIndex, 1);
            assert.deepEqual(checkpoint.state, {});
            archive = await FlowRunArchive.open(store, sample, registry, run, 'session', scope);
            await archive.append(run, timeMs, 0, checkpoint);
        },
        onSample() {
            clock.seekPlayback(2600);
        },
    });
    const manifest = await archive.finish('Interrupted'),
        checkpoint = await readFlowArchiveCheckpoint(store, manifest, sample, registry);
    clock.seekPlayback(2100);
    clock.startPlayback();
    const next = [];
    await runSessionPlaybackFlow({
        ...options,
        resume: checkpoint,
        onSample(v) {
            next.push(v.timeMs);
        },
        onCheckpoint(c) {
            if (c) {
                assert.equal(c.nextIndex, 2);
                clock.seekPlayback(2600);
            }
        },
    });
    assert.deepEqual(next, [2100]);
    clock.seekPlayback(2100);
    clock.startPlayback();
    await assert.rejects(
        runSessionPlaybackFlow({
            ...options,
            resume: { ...checkpoint, state: { bad: { type: 'number', value: 1 } } },
            onSample() {
                assert.fail('Invalid resume executed');
            },
        }),
        /match graph/,
    );
});
