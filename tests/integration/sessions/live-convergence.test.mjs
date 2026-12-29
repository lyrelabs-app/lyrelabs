// tests/integration/sessions/live-convergence.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    assertReviewed,
    stagePredictions,
    validateAnnotations,
} from '../../../app/src/annotations/document.js';
import { retimeAnnotation } from '../../../app/src/annotations/editing.js';
import { AnnotationHistory } from '../../../app/src/annotations/history.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { readCaptureTiming } from '../../../app/src/media/capture-timing.js';
import { modelStarter } from '../../../app/src/models/starters.js';
import { sourceAttachments, sourceCollection } from '../../../app/src/session/source-collection.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { projectObservation } from '../../../app/src/streaming/annotation-projection.js';
import { appendSummary, RecordingJournal } from '../../../app/src/streaming/journal.js';
import {
    LIVE_DRAFT_TRACK,
    mediaTrackForSource,
    projectTrackDraft,
} from '../../../app/src/streaming/live-draft.js';
import {
    encodeObservation,
    OBSERVATION_MIME,
} from '../../../app/src/streaming/observation-codec.js';
import {
    LivePipeline,
    readCaptureReport,
    reviewCapture,
} from '../../../app/src/streaming/runtime.js';
import { savedModelProcessor } from '../../../app/src/streaming/saved-model.js';
import {
    associatedObservationTracks,
    boundedObservationTracks,
    recordingCollectionSample,
    recordingTrackSample,
} from '../../../app/src/streaming/track-sample.js';

const inputHash = 'a'.repeat(64),
    targetHash = 'b'.repeat(64),
    liveHash = 'c'.repeat(64);
const geometry = [
    { type: 'fixation', points: [[0.2, 0.5]] },
    {
        type: 'scanpath',
        points: [
            [0.1, 0.3],
            [0.3, 0.4],
        ],
    },
    { type: 'heatmap', width: 2, height: 2, values: [0, 0.3, 0.5, 1] },
    {
        type: 'box',
        points: [
            [0.1, 0.2],
            [0.4, 0.5],
        ],
    },
];
const row = (overrides = {}) => ({
    processorId: 'model',
    sourceId: 'camera.frames',
    sequence: 0,
    timeMs: 1400,
    sourceHash: inputHash,
    sourceMime: 'image/jpeg',
    format: 'image',
    sourceMetadata: { width: 640, height: 320 },
    runId: 'run',
    output: 'annotations',
    annotations: geometry.map((g, i) => ({
        id: `prediction-${i}`,
        assetHash: inputHash,
        label: g.type,
        geometry: g,
        derivedFrom: 'run',
    })),
    ...overrides,
});
const audioRow = () =>
    row({
        processorId: 'speech',
        sourceId: 'microphone.pcm',
        sourceMime: 'audio/wav',
        format: 'audio',
        durationMs: 1000,
        timeMs: 150,
        sourceMetadata: undefined,
        annotations: [
            {
                id: 'speech',
                assetHash: inputHash,
                label: 'word',
                geometry: { type: 'transcript', startMs: 20, endMs: 500 },
            },
        ],
    });
const makeTarget = (overrides = {}) => ({
    hash: targetHash,
    mime: 'video/webm',
    offsetMs: -200,
    clock: 'recording-estimate',
    durationMs: 3000,
    ...overrides,
});
function memoryStore() {
    const headers = new Map(),
        chunks = new Map();
    return {
        headers,
        chunks,
        async create(m) {
            headers.set(m.id, m);
        },
        async append(id, c) {
            headers.set(id, appendSummary(headers.get(id), c));
            chunks.set(`${id}:${c.trackId}:${c.sequence}`, c);
        },
        async appendBatch(id, batch) {
            const summary = batch.reduce(appendSummary, headers.get(id));
            for (const c of batch) chunks.set(`${id}:${c.trackId}:${c.sequence}`, c);
            headers.set(id, summary);
        },
        async finish(id, state, issue) {
            const m = { ...headers.get(id), state, issue };
            headers.set(id, m);
            return m;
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
    };
}

test('capture projection shares all image geometries with static/video/PDF inference and preserves immutable acquisition provenance', async () => {
    const r = row(),
        original = JSON.stringify(r),
        output = projectObservation(r, makeTarget());
    assert.deepEqual(
        output.map((a) => a.geometry.type),
        geometry.map((g) => g.type),
    );
    assert(
        output.every(
            (a) =>
                a.timeMs === 1200 &&
                a.assetHash === targetHash &&
                a.reviewStatus === 'prediction' &&
                a.captureInput.hash === inputHash &&
                a.captureInput.timeMs === 1400 &&
                a.captureInput.width === 640,
        ),
    );
    assert.equal(JSON.stringify(r), original);
    assert.throws(() => assertReviewed(output), /Review model/);
    const moved = retimeAnnotation(output[0], 2000, 2200);
    assert.deepEqual(moved.captureInput, output[0].captureInput);
    assert.throws(
        () =>
            validateAnnotations({
                version: 1,
                items: [{ ...moved, captureInput: { ...moved.captureInput, sequence: -1 } }],
            }),
        /capture input provenance/,
    );
    assert.equal(projectObservation(r, makeTarget({ mime: 'audio/webm' })).length, 0);
    assert.equal(projectObservation(r, makeTarget({ durationMs: 100 })).length, 0);
    assert.throws(
        () =>
            projectObservation(
                { ...r, annotations: [{ ...r.annotations[0], assetHash: liveHash }] },
                makeTarget(),
            ),
        /identity/,
    );
    const history = new AnnotationHistory(),
        staged = stagePredictions([], output, targetHash);
    history.record([], staged);
    assert.deepEqual(history.undo(staged), []);
    assert.deepEqual(history.redo([]), staged);
    const legacy = projectObservation(row({ sourceMetadata: undefined }), makeTarget());
    assert.equal(legacy[0].captureInput.width, undefined);
    const clipped = projectObservation(
        audioRow(),
        makeTarget({ mime: 'audio/webm', durationMs: 300 }),
    );
    assert.deepEqual(clipped[0].geometry, { type: 'transcript', startMs: 0, endMs: 300 });
});

test('mixed saved attention and detection models share acquisition, capture projection and annotation session persistence', async () => {
    const originalBitmap = globalThis.createImageBitmap,
        originalCanvas = globalThis.OffscreenCanvas;
    globalThis.createImageBitmap = async () => ({ width: 640, height: 320, close() {} });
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
    const graph = new Blob(['graph']),
        sha256 = await hashBlob(graph),
        registry = createNodeRegistry();
    let disposed = 0;
    const makeRuntime = () => ({
        async browser(_graph, tensors) {
            if (tensors.input) {
                const data = Array(48).fill(0);
                data[22] = 1;
                return {
                    backend: 'wasm',
                    sha256,
                    tensors: { output: { dtype: 'float32', shape: [1, 1, 6, 8], data } },
                };
            }
            const data = Array(3549 * 85).fill(0);
            data.splice(0, 6, 20, 10, Math.log(10), Math.log(5), 0.9, 0.9);
            return {
                backend: 'wasm',
                sha256,
                tensors: { output: { dtype: 'float32', shape: [1, 3549, 85], data } },
            };
        },
        async chelys() {
            throw Error('Unexpected service');
        },
        dispose() {
            disposed++;
        },
    });
    const models = ['ueyes-msinet-3s-fp16', 'yolox-nano'].map((id) => ({
        definition: { ...modelStarter(id), graphHash: sha256 },
        graph,
    }));
    const selections = models.map((model) => ({
        definition: savedModelProcessor(model, registry, makeRuntime),
        intervalMs: 100,
        sourceId: 'camera.frames',
    }));
    const rows = [],
        errors = [],
        pipeline = new LivePipeline(
            selections,
            (r) => rows.push(r),
            (_id, e) => errors.push(e),
        );
    try {
        await pipeline.initialize();
        const asset = {
            name: 'frame.jpg',
            mime: 'image/jpeg',
            blob: new Blob(['synthetic frame']),
        };
        pipeline.offer({
            sourceId: 'camera.frames',
            sequence: 0,
            timeMs: 250,
            metadata: { width: 640, height: 320 },
            asset,
        });
        for (
            let i = 0;
            i < 100 && rows.filter((r) => r.annotations?.length).length < 2 && !errors.length;
            i++
        )
            await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(errors, []);
        const source = {
                name: 'capture.webm',
                mime: 'video/webm',
                blob: new Blob(['synthetic video']),
            },
            hash = await hashBlob(source.blob);
        const report = {
            version: 1,
            recording: { name: source.name, hash, mime: source.mime },
            clock: 'session-monotonic-estimate',
            durationMs: 1000,
            observations: rows,
            stats: pipeline.stats(),
        };
        const result = reviewCapture(report, hash);
        assert.deepEqual(result.map((a) => a.geometry.type).sort(), ['box', 'heatmap', 'scanpath']);
        assert(result.every((a) => a.reviewStatus === 'prediction' && a.timeMs === 250));
        const restored = await viewerSessionSample(await createViewerSession(source, result));
        assert.deepEqual(restored.viewerDraft.items, result);
    } finally {
        pipeline.stop();
        globalThis.createImageBitmap = originalBitmap;
        globalThis.OffscreenCanvas = originalCanvas;
    }
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(disposed, 2);
});

async function recorded(presentation) {
    const store = memoryStore(),
        defs = [
            {
                id: 'video',
                name: 'Camera',
                kind: 'media',
                mime: 'video/webm',
                metadata: { sourceIds: ['camera.frames'] },
            },
            {
                id: 'audio',
                name: 'Mic',
                kind: 'media',
                mime: 'audio/webm',
                metadata: { sourceIds: ['microphone.pcm'] },
            },
            {
                id: 'vision',
                name: 'Vision',
                kind: 'observations',
                mime: OBSERVATION_MIME,
                metadata: {
                    processorId: 'model',
                    sourceId: 'camera.frames',
                    mediaTrackId: 'video',
                },
            },
            {
                id: 'speech',
                name: 'Speech',
                kind: 'observations',
                mime: OBSERVATION_MIME,
                metadata: {
                    processorId: 'speech',
                    sourceId: 'microphone.pcm',
                    mediaTrackId: 'audio',
                },
            },
            {
                id: LIVE_DRAFT_TRACK,
                name: 'Draft',
                kind: 'packets',
                mime: 'application/json',
                metadata: { role: 'live-annotation-draft' },
            },
        ];
    const j = await RecordingJournal.open(store, defs, assert.fail);
    j.enqueue('video', new Blob(['v']), 200, 3200);
    j.enqueue('audio', new Blob(['a']), 100, 3100);
    for (const [id, r] of [
        ['vision', row()],
        ['speech', audioRow()],
    ])
        j.enqueue(id, await encodeObservation(r), r.timeMs, r.timeMs);
    const draft = {
        version: 1,
        axis: 'live-session-ms',
        primaryKind: 'video',
        recordingStartMs: 5000,
        recordingEndMs: 8200,
        sourceHash: liveHash,
        ...(presentation ? { presentation } : {}),
        items: [
            {
                id: 'manual',
                assetHash: liveHash,
                label: 'Manual',
                geometry: geometry[0],
                timeMs: 5300,
            },
            { id: 'pre', assetHash: liveHash, label: 'Pre', geometry: geometry[0], timeMs: 1000 },
            ...projectObservation(
                audioRow(),
                makeTarget({ hash: liveHash, offsetMs: 5000, durationMs: 8200 }),
            ),
        ],
    };
    j.enqueue(LIVE_DRAFT_TRACK, new Blob([JSON.stringify(draft)]), 3200, 3200);
    return { store, m: await j.finish(), draft };
}
test('separate-track recording reopens the common editor with matched observations, original live draft and track-relative timing', async () => {
    const { store, m, draft } = await recorded();
    const v = m.tracks[0],
        a = m.tracks[1];
    assert.equal(mediaTrackForSource(m.tracks, 'camera.frames'), 'video');
    assert.deepEqual(
        associatedObservationTracks(m, v).map((t) => t.id),
        ['vision'],
    );
    assert.deepEqual(
        associatedObservationTracks(m, a).map((t) => t.id),
        ['speech'],
    );
    const video = await recordingTrackSample(store, m, 'video', 'test.webm');
    const hash = await hashBlob(video.blob);
    assert.equal(await readCaptureTiming(video), 3);
    assert.equal(video.viewerDraft.items.length, 1);
    assert.equal(video.viewerDraft.items[0].timeMs, 100);
    const report = await readCaptureReport(
        video.attachments.find((x) => x.name.endsWith('.observations.json')).blob,
        hash,
    );
    assert.equal(report.timeOriginMs, 200);
    assert.deepEqual(report.observations, [row()]);
    assert(
        reviewCapture(report, hash).every(
            (x) => x.timeMs === 1200 && x.captureInput.timeMs === 1400,
        ),
    );
    const openedAudio = await recordingTrackSample(store, m, 'audio', 'audio.webm');
    assert.equal(openedAudio.viewerDraft.items.length, 1);
    assert.equal(openedAudio.viewerDraft.items[0].geometry.type, 'transcript');
    assert.equal(openedAudio.viewerDraft.items[0].geometry.startMs, 70);
    assert.equal(
        JSON.stringify(draft),
        await video.attachments.find((x) => x.name.endsWith('.live-draft.json')).blob.text(),
    );
    const original = projectTrackDraft(draft, m, v, hash);
    assert.deepEqual(original, video.viewerDraft.items);
    const reopened = await viewerSessionSample(
        await createViewerSession(video, video.viewerDraft.items),
    );
    assert.deepEqual(reopened.viewerDraft.items, video.viewerDraft.items);
    assert(reopened.attachments.some((a) => a.name.endsWith('.observations.json')));
});
test('ambiguous mappings, oversized observation reports and corrupted journal tracks never silently attach to media', async () => {
    const { store, m } = await recorded();
    const multiple = { ...m, tracks: [...m.tracks, { ...m.tracks[0], id: 'other-video' }] };
    assert.equal(mediaTrackForSource(multiple.tracks, 'camera.frames'), undefined);
    assert.equal(associatedObservationTracks(multiple, multiple.tracks[0]).length, 0);
    assert.equal(boundedObservationTracks([{ bytes: 17 * 1024 * 1024, chunks: 1 }]), false);
    const oversized = {
        ...m,
        tracks: m.tracks.map((t) => (t.id === 'vision' ? { ...t, bytes: 17 * 1024 * 1024 } : t)),
    };
    await assert.rejects(
        recordingTrackSample(store, oversized, 'video', 'v.webm'),
        /portable report limit/,
    );
    const without = await recordingTrackSample(
        store,
        oversized,
        'video',
        'v.webm',
        undefined,
        false,
    );
    assert(!without.attachments.some((a) => a.name.endsWith('.observations.json')));
    assert(without.viewerDraft);
    const corrupt = await store.read(m.id, 'vision', 0);
    corrupt.blob = new Blob(['bad']);
    await assert.rejects(recordingTrackSample(store, m, 'video', 'v.webm'), /corrupt/);
});

test('recorded tracks compose an editable source collection with shared provenance and isolated reports', async () => {
    const { store, m, draft } = await recorded();
    const sample = await recordingCollectionSample(store, m, ['video', 'audio']);
    const [video, audio] = sourceCollection(sample).sources;
    assert.deepEqual(video.ref.timeMapping, {
        sessionStartMs: 200,
        sourceStartMs: 0,
        sourceEndMs: 3000,
    });
    assert.deepEqual(audio.ref.timeMapping, {
        sessionStartMs: 100,
        sourceStartMs: 0,
        sourceEndMs: 3000,
    });
    assert.equal(sample.viewerDraft.items.length, 2);
    assert.equal(await readCaptureTiming(video.sample), 3);
    assert.equal(await readCaptureTiming(audio.sample), 3);
    for (const [source, id] of [
        [video, 'model'],
        [audio, 'speech'],
    ]) {
        const report = await readCaptureReport(
            sourceAttachments(source.sample).find((a) => a.name.endsWith('.observations.json'))
                .blob,
            source.ref.hash,
        );
        assert(report.observations.every((o) => o.processorId === id));
    }
    const original = sample.attachments.filter((a) => a.name.endsWith('.live-draft.json'));
    assert.equal(original.length, 1);
    assert.equal(await original[0].blob.text(), JSON.stringify(draft));
    const saved = await createViewerSession(audio.sample, sample.viewerDraft.items);
    const restored = await viewerSessionSample(saved);
    assert.deepEqual(restored.viewerSources, sample.viewerSources);
    assert.deepEqual(restored.viewerDraft, sample.viewerDraft);
    assert.deepEqual(await store.list(), [m]);
    await assert.rejects(recordingCollectionSample(store, m, ['video']), /at least two/);
    const oversized = {
        ...m,
        tracks: m.tracks.map((t) => (t.id === 'audio' ? { ...t, bytes: 129 * 1024 * 1024 } : t)),
    };
    await assert.rejects(
        recordingCollectionSample(store, oversized, ['video', 'audio']),
        /playback limit/,
    );
});

test('recorded live presentation belongs to the unique primary source and survives collection promotion', async () => {
    const { emptyPresentation, annotationTrackLayerKey, presentationLayerVisible } = await import(
        '../../../app/src/viewers/session-presentation.js'
    );
    const track = { source: 'standalone', id: 'empty', name: 'Empty observations' };
    const presentation = {
        ...emptyPresentation(),
        annotationTracks: [track],
        hiddenLayers: [annotationTrackLayerKey('standalone', track.id)],
    };
    const { store, m } = await recorded(presentation);
    const video = await recordingTrackSample(store, m, 'video', 'video.webm'),
        audio = await recordingTrackSample(store, m, 'audio', 'audio.webm');
    assert.deepEqual(video.viewerPresentation, presentation);
    assert.equal(audio.viewerPresentation, undefined);
    const root = await recordingCollectionSample(store, m, ['audio', 'video']),
        members = sourceCollection(root).sources,
        owner = members[1].ref.instanceId;
    assert.equal(root.viewerPresentation.annotationTracks[0].source, owner);
    assert.equal(
        presentationLayerVisible(root.viewerPresentation, annotationTrackLayerKey(owner, track.id)),
        false,
    );
    const restored = await viewerSessionSample(
        await createViewerSession(root, root.viewerDraft.items),
    );
    assert.deepEqual(restored.viewerPresentation, root.viewerPresentation);
});

test('opening recorded binary observations retains the framed source-owned attachment without coercing bytes into JSON', async () => {
    const { decodeObservation } = await import('../../../app/src/streaming/observation-codec.js');
    const store = memoryStore(),
        j = await RecordingJournal.open(
            store,
            [
                {
                    id: 'video',
                    name: 'Video',
                    kind: 'media',
                    mime: 'video/webm',
                    metadata: { sourceIds: ['camera.frames'] },
                },
                {
                    id: 'vision',
                    name: 'Vision',
                    kind: 'observations',
                    mime: OBSERVATION_MIME,
                    metadata: {
                        processorId: 'model',
                        sourceId: 'camera.frames',
                        mediaTrackId: 'video',
                    },
                },
            ],
            assert.fail,
        );
    j.enqueue('video', new Blob(['media']), 0, 1000);
    const output = {
        ...row(),
        timeMs: 500,
        artifact: {
            type: 'binary.blob',
            value: {
                name: 'output.bin',
                mime: 'application/octet-stream',
                blob: new Blob([Uint8Array.of(0, 255)]),
            },
        },
    };
    delete output.annotations;
    j.enqueue('vision', await encodeObservation(output), 500, 500);
    const manifest = await j.finish();
    const sample = await recordingTrackSample(store, manifest, 'video', 'video.webm');
    const attachment = sample.attachments.find((a) => a.mime === OBSERVATION_MIME);
    assert(attachment);
    const restored = await decodeObservation(attachment.blob);
    assert.deepEqual(
        new Uint8Array(await restored.artifact.value.blob.arrayBuffer()),
        Uint8Array.of(0, 255),
    );
    const report = await readCaptureReport(
        sample.attachments.find((a) => a.name.endsWith('.observations.json')).blob,
        await hashBlob(sample.blob),
    );
    assert.equal(report.observations.length, 0);
});

test('recorded binary snapshots from multiple media sources share editable layers, archive resources and provenance', async () => {
    const { readSessionArtifact, validateSessionArtifactLayer } = await import(
        '../../../app/src/viewers/session-artifacts.js'
    );
    const { packSession, unpackSession } = await import('../../../app/src/session/archive.js');
    const { SampleTabStore } = await import('../../../app/src/viewers/sample-tabs.js');
    const store = memoryStore(),
        tracks = [
            {
                id: 'video',
                name: 'Video',
                kind: 'media',
                mime: 'video/webm',
                metadata: { sourceIds: ['camera.frames'] },
            },
            {
                id: 'audio',
                name: 'Audio',
                kind: 'media',
                mime: 'audio/webm',
                metadata: { sourceIds: ['microphone.pcm'] },
            },
            ...['video', 'audio'].map((id, i) => ({
                id: `results-${id}`,
                name: `Results ${id}`,
                kind: 'observations',
                mime: OBSERVATION_MIME,
                metadata: {
                    mediaTrackId: id,
                    processorId: 'model',
                    sourceId: i ? 'microphone.pcm' : 'camera.frames',
                },
            })),
        ];
    tracks.push({
        id: LIVE_DRAFT_TRACK,
        name: 'Draft',
        kind: 'packets',
        mime: 'application/json',
        metadata: { role: 'live-annotation-draft' },
    });
    const j = await RecordingJournal.open(store, tracks, assert.fail);
    for (const id of ['video', 'audio']) j.enqueue(id, new Blob([id]), 100, 1000);
    const binary = (value) => ({
        type: 'binary.blob',
        value: {
            name: 'output.bin',
            mime: 'application/octet-stream',
            blob: new Blob([Uint8Array.of(value, 255)]),
        },
    });
    for (const [id, index] of [
        ['video', 0],
        ['audio', 1],
    ])
        for (const [sequence, timeMs] of [
            [0, 200],
            [1, 400],
        ]) {
            const output = row({
                processorId: 'model',
                sourceId: index ? 'microphone.pcm' : 'camera.frames',
                sourceMime: index ? 'audio/wav' : 'image/jpeg',
                format: index ? 'audio' : 'image',
                runId: `run-${id}-${sequence}`,
                sequence,
                timeMs,
                output: 'payload',
                artifact: binary(index + sequence * 2),
            });
            delete output.annotations;
            j.enqueue(`results-${id}`, await encodeObservation(output), timeMs, timeMs);
        }
    j.enqueue(
        LIVE_DRAFT_TRACK,
        new Blob(
            [
                JSON.stringify({
                    version: 1,
                    axis: 'live-session-ms',
                    sourceHash: liveHash,
                    primaryKind: 'video',
                    recordingStartMs: 0,
                    recordingEndMs: 1000,
                    items: [],
                }),
            ],
            { type: 'application/json' },
        ),
        1000,
        1000,
    );
    const manifest = await j.finish(),
        root = await recordingCollectionSample(store, manifest, ['video', 'audio']);
    assert.equal(root.attachments.length, 9);
    const layers = root.viewerPresentation.artifactLayers;
    assert.equal(layers.length, 2);
    for (const [index, layer] of layers.entries()) {
        assert.equal(layer.source, root.viewerSources[index].instanceId);
        assert.equal(layer.sourceHash, root.viewerSources[index].hash);
        assert.equal(layer.recordingInput.packetHash, inputHash);
        assert.equal(layer.recordingInput.sourceTimeMs, 300);
        assert.equal(layer.recordingInput.sequence, 1);
        assert.equal(layer.recordingInput.packetMime, index ? 'audio/wav' : 'image/jpeg');
        assert.equal(layer.flowHash, undefined);
        const artifact = await readSessionArtifact(layer);
        assert.deepEqual(
            new Uint8Array(await artifact.value.blob.arrayBuffer()),
            Uint8Array.of(index + 2, 255),
        );
        assert.throws(
            () =>
                validateSessionArtifactLayer({
                    ...layer,
                    recordingInput: { ...layer.recordingInput, sourceTimeMs: -1 },
                }),
            /provenance/,
        );
    }
    const { readRecordedArtifacts, captureRecordedArtifact } = await import(
        '../../../app/src/streaming/recorded-artifacts.js'
    );
    const audio = sourceCollection(root).sources[1].sample;
    const report = await readCaptureReport(
        sourceAttachments(audio).find((a) => a.name.endsWith('.observations.json')).blob,
        root.viewerSources[1].hash,
    );
    const history = await readRecordedArtifacts(audio, report);
    assert.equal(history.length, 2);
    assert.equal(history[0].row.sequence, 0);
    const earlier = await captureRecordedArtifact(audio, report, history[0]);
    assert.equal(earlier.source, root.viewerSources[1].instanceId);
    assert.equal(earlier.recordingInput.sourceTimeMs, 100);
    assert.deepEqual(
        new Uint8Array(await (await readSessionArtifact(earlier)).value.blob.arrayBuffer()),
        Uint8Array.of(1, 255),
    );
    await assert.rejects(
        readRecordedArtifacts(audio, {
            ...report,
            binaryTracks: [{ ...report.binaryTracks[0], hash: 'f'.repeat(64) }],
        }),
        /corrupt/,
    );
    const tabs = new SampleTabStore();
    tabs.open('recording', root, []);
    tabs.editPresentation('recording', {
        type: 'rename-artifact-layer',
        id: layers[0].id,
        name: 'Renamed',
    });
    await tabs.retainArtifact('recording', earlier);
    const edited = tabs.get('recording').presentation;
    assert.equal(edited.artifactLayers.length, 3);
    assert.equal(edited.artifactLayers[0].name, 'Renamed');
    const reopened = await viewerSessionSample(
        await unpackSession(
            await packSession(
                await createViewerSession(root, [], 'Recorded layers', undefined, edited),
            ),
        ),
    );
    assert.deepEqual(reopened.viewerPresentation, edited);
    assert.deepEqual(await store.list(), [manifest]);
    const without = await recordingTrackSample(
        store,
        manifest,
        'video',
        'video.webm',
        undefined,
        false,
    );
    assert.equal(without.viewerPresentation, undefined);
});

test('explicit recording draft editing restores renamed and grouped exact binary observations without automatic re-addition', async () => {
    const {
        draftObservationRef,
        draftScientificLayer,
        editDraftScientificLayers,
        validateLiveDraft,
    } = await import('../../../app/src/streaming/live-draft.js');
    const { readSessionArtifact } = await import('../../../app/src/viewers/session-artifacts.js');
    const store = memoryStore(),
        j = await RecordingJournal.open(
            store,
            [
                {
                    id: 'video',
                    name: 'Video',
                    kind: 'media',
                    mime: 'video/webm',
                    metadata: { sourceIds: ['camera.frames'] },
                },
                {
                    id: 'vision',
                    name: 'Vision',
                    kind: 'observations',
                    mime: OBSERVATION_MIME,
                    metadata: {
                        processorId: 'model',
                        sourceId: 'camera.frames',
                        mediaTrackId: 'video',
                    },
                },
                {
                    id: LIVE_DRAFT_TRACK,
                    name: 'Draft',
                    kind: 'packets',
                    mime: 'application/json',
                    metadata: { role: 'live-annotation-draft' },
                },
            ],
            assert.fail,
        );
    j.enqueue('video', new Blob(['media']), 0, 1000);
    const rows = [0, 1].map((sequence) => {
        const result = row({
            sequence,
            timeMs: 100 + sequence * 100,
            runId: `run-${sequence}`,
            artifact: {
                type: 'binary.blob',
                value: {
                    name: 'output.bin',
                    mime: 'application/octet-stream',
                    blob: new Blob([Uint8Array.of(sequence, 255)]),
                },
            },
        });
        delete result.annotations;
        return result;
    });
    for (const output of rows)
        j.enqueue('vision', await encodeObservation(output), output.timeMs, output.timeMs);
    const ref = draftScientificLayer(draftObservationRef(rows[0]));
    assert(ref);
    const second = draftScientificLayer(draftObservationRef(rows[1]));
    const track = crypto.randomUUID();
    let layers = editDraftScientificLayers([ref, second], {
        type: 'set-artifact-track',
        id: ref.id,
        track,
    });
    layers = editDraftScientificLayers(layers, {
        type: 'set-artifact-track',
        id: second.id,
        track,
    });
    layers = editDraftScientificLayers(layers, {
        type: 'rename-artifact-track',
        track,
        name: 'Selected output',
    });
    const copy = crypto.randomUUID();
    layers = editDraftScientificLayers(layers, {
        type: 'duplicate-artifact-layer',
        id: ref.id,
        newId: copy,
    });
    layers = editDraftScientificLayers(layers, { type: 'remove-artifact-layer', id: second.id });
    const draft = {
        version: 1,
        axis: 'live-session-ms',
        sourceHash: liveHash,
        primaryKind: 'video',
        recordingStartMs: 3000,
        recordingEndMs: 4000,
        items: [],
        scientificLayers: layers,
    };
    assert.throws(
        () => validateLiveDraft({ ...draft, scientificLayers: [ref, ref] }),
        /scientific observation selection/,
    );
    assert.throws(
        () => validateLiveDraft({ ...draft, scientificLayers: [{ ...ref, timeMs: 2000 }] }),
        /scientific observation selection/,
    );
    j.enqueue(
        LIVE_DRAFT_TRACK,
        new Blob([JSON.stringify(draft)], { type: 'application/json' }),
        1000,
        1000,
    );
    const manifest = await j.finish(),
        sample = await recordingTrackSample(store, manifest, 'video', 'video.webm');
    assert.deepEqual(
        sample.viewerPresentation.artifactLayers.map((layer) => layer.recordingInput.sequence),
        [0, 0],
    );
    assert.deepEqual(
        sample.viewerPresentation.artifactLayers.map((layer) => layer.id),
        [ref.id, copy],
    );
    assert.deepEqual(
        sample.viewerPresentation.artifactLayers.map((layer) => layer.name),
        ['Selected output', 'Selected output (copy)'],
    );
    assert.equal(sample.viewerPresentation.artifactLayers[0].temporalTrack, track);
    assert.equal(sample.viewerPresentation.artifactLayers[1].temporalTrack, undefined);
    assert.equal(
        sample.viewerPresentation.artifactLayers[0].binary.hash,
        sample.viewerPresentation.artifactLayers[1].binary.hash,
    );
    assert.deepEqual(
        new Uint8Array(
            await (
                await readSessionArtifact(sample.viewerPresentation.artifactLayers[0])
            ).value.blob.arrayBuffer(),
        ),
        Uint8Array.of(0, 255),
    );
});

test('explicitly empty scientific draft retains its journal without restoring automatic layers', async () => {
    const { draftObservationRef, validateLiveDraft } = await import(
        '../../../app/src/streaming/live-draft.js'
    );
    const store = memoryStore(),
        j = await RecordingJournal.open(
            store,
            [
                {
                    id: 'video',
                    name: 'Video',
                    kind: 'media',
                    mime: 'video/webm',
                    metadata: { sourceIds: ['camera.frames'] },
                },
                {
                    id: 'vision',
                    name: 'Vision',
                    kind: 'observations',
                    mime: OBSERVATION_MIME,
                    metadata: {
                        processorId: 'model',
                        sourceId: 'camera.frames',
                        mediaTrackId: 'video',
                    },
                },
                {
                    id: LIVE_DRAFT_TRACK,
                    name: 'Draft',
                    kind: 'packets',
                    mime: 'application/json',
                    metadata: { role: 'live-annotation-draft' },
                },
            ],
            assert.fail,
        );
    j.enqueue('video', new Blob(['media']), 0, 1000);
    const result = row({
        timeMs: 100,
        artifact: {
            type: 'binary.blob',
            value: {
                name: 'output.bin',
                mime: 'application/octet-stream',
                blob: new Blob(['exact bytes']),
            },
        },
    });
    delete result.annotations;
    j.enqueue('vision', await encodeObservation(result), 100, 100);
    const base = {
        version: 1,
        axis: 'live-session-ms',
        sourceHash: liveHash,
        primaryKind: 'video',
        recordingStartMs: 3000,
        recordingEndMs: 4000,
        items: [],
    };
    const previous = validateLiveDraft({ ...base, observations: [draftObservationRef(result)] });
    assert.equal(previous.observations.length, 1);
    const draft = validateLiveDraft({ ...base, scientificLayers: [] });
    j.enqueue(
        LIVE_DRAFT_TRACK,
        new Blob([JSON.stringify(draft)], { type: 'application/json' }),
        1000,
        1000,
    );
    const manifest = await j.finish(),
        sample = await recordingTrackSample(store, manifest, 'video', 'video.webm');
    assert.equal(sample.viewerPresentation?.artifactLayers?.length ?? 0, 0);
    assert(sample.attachments.some((a) => a.mime === OBSERVATION_MIME));
});
