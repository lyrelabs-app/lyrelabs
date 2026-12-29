// tests/integration/sessions/viewer-workflows.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    mergeAssetAnnotations,
    modelAnnotations,
    validateAnnotations,
} from '../../../app/src/annotations/document.js';
import {
    decodeMask,
    emptyMask,
    encodeMask,
    maskPath,
    paintMask,
    rasterizeRegion,
    validateMask,
} from '../../../app/src/annotations/mask.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { clearFlowSample, selectedFlowSample } from '../../../app/src/flows/sample.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import { presentSession } from '../../../app/src/session/library-operations.js';
import { sessionMetadata } from '../../../app/src/session/metadata.js';
import {
    createViewerSession,
    validateViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { reviewCapture } from '../../../app/src/streaming/runtime.js';
import { eligibleLiveWorkflow } from '../../../app/src/streaming/workflow.js';
import {
    eligibleViewerWorkflow,
    regionMaskFlow,
    runViewerWorkflow,
} from '../../../app/src/viewers/workflow-tools.js';

const sample = {
    name: 'sample.png',
    mime: 'image/png',
    blob: new Blob(['test'], { type: 'image/png' }),
};
const hash = await hashBlob(sample.blob);
const box = {
    id: 'region',
    assetHash: hash,
    geometry: {
        type: 'box',
        points: [
            [0.25, 0.25],
            [0.75, 0.75],
        ],
    },
    label: 'object',
    entity: 'object-1',
    timeMs: 120,
};

test('raster masks use canonical row-major runs, reject invalid data, and paint and erase without mutating original', () => {
    const initial = emptyMask(1024, 512);
    assert.deepEqual([initial.width, initial.height], [512, 256]);
    const pixels = Uint8Array.from([0, 1, 1, 0, 1, 1, 1, 0]);
    const mask = encodeMask(4, 2, pixels);
    assert.deepEqual(mask.runs, [1, 2, 4, 3]);
    assert.deepEqual(decodeMask(mask), pixels);
    assert.equal(maskPath(mask), 'M1 0h2v1h-2ZM0 1h3v1h-3Z');
    assert.throws(() => validateMask({ ...mask, runs: [0, 2, 2, 2] }));
    assert.throws(() => validateMask({ ...mask, runs: [7, 2] }));
    assert.throws(() => decodeMask({ ...mask, width: 2049 }));
    const blank = emptyMask(32, 32),
        path = [
            [0.25, 0.25],
            [0.75, 0.75],
        ];
    const painted = paintMask(blank, path, 0.15);
    assert.ok(decodeMask(painted).filter(Boolean).length > 20);
    assert.deepEqual(paintMask(painted, path, 0.15, true).runs, []);
    assert.deepEqual(blank.runs, []);
});

test('selection rasterization produces the correct pixels and typed annotations from the selected source', async () => {
    const registry = createNodeRegistry(),
        selection = { sourceHash: hash, annotation: box, dimensions: [8, 8] };
    assert.equal(eligibleViewerWorkflow(regionMaskFlow, registry), true);
    assert.equal(eligibleLiveWorkflow(regionMaskFlow, registry), false);
    const { items } = await runViewerWorkflow(
        regionMaskFlow,
        registry,
        sample,
        selection,
        new AbortController().signal,
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].assetHash, hash);
    assert.equal(items[0].entity, 'object-1');
    assert.equal(items[0].timeMs, 120);
    const expected = Uint8Array.from({ length: 64 }, (_, i) =>
        i % 8 >= 2 && i % 8 < 6 && Math.floor(i / 8) >= 2 && Math.floor(i / 8) < 6 ? 1 : 0,
    );
    assert.deepEqual(decodeMask(items[0].geometry), expected);
    assert.deepEqual(
        items[0].geometry,
        rasterizeRegion(
            [
                [0.25, 0.25],
                [0.75, 0.25],
                [0.75, 0.75],
                [0.25, 0.75],
            ],
            8,
            8,
        ),
    );
    assert.throws(() =>
        validateAnnotations({
            version: 1,
            items: [{ ...items[0], geometry: { ...items[0].geometry, runs: [0, -1] } }],
        }),
    );
    await assert.rejects(
        runViewerWorkflow(
            regionMaskFlow,
            registry,
            { ...sample, blob: new Blob(['wrong']) },
            selection,
            new AbortController().signal,
        ),
        /source changed/,
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        runViewerWorkflow(regionMaskFlow, registry, sample, selection, controller.signal),
        /abort/i,
    );
    assert.equal(
        eligibleViewerWorkflow(
            {
                ...regionMaskFlow,
                edges: regionMaskFlow.edges.filter((e) => e.from !== 'selection'),
            },
            registry,
        ),
        false,
    );
});

test('custom selection workflows route the prompt through an external model and validate typed outputs', async () => {
    const registry = createNodeRegistry();
    const flow = {
        schemaVersion: 1,
        id: 'custom-prompt',
        name: 'Segment',
        nodes: [
            ...regionMaskFlow.nodes.slice(0, 2),
            {
                id: 'prompt',
                type: 'viewer.selection-json',
                version: 1,
                x: 240,
                y: 20,
                settings: {},
            },
            {
                id: 'model',
                type: 'model.chelys-media',
                version: 1,
                x: 450,
                y: 20,
                settings: { slot: 'external', provider: 'custom', options: '{}', row: '{}' },
            },
            {
                id: 'decode',
                type: 'viewer.decode-annotations',
                version: 1,
                x: 650,
                y: 20,
                settings: {},
            },
        ],
        edges: [
            { id: 's-p', from: 'selection', out: 'selection', to: 'prompt', in: 'selection' },
            { id: 'p-m', from: 'prompt', out: 'asset', to: 'model', in: 'b' },
            { id: 's-m', from: 'sample', out: 'asset', to: 'model', in: 'a' },
            { id: 's-d', from: 'sample', out: 'asset', to: 'decode', in: 'asset' },
            { id: 'm-d', from: 'model', out: 'metadata', to: 'decode', in: 'metadata' },
        ],
    };
    const selection = { sourceHash: hash, annotation: box, dimensions: [8, 8] };
    let called = 0;
    const result = await runViewerWorkflow(
        flow,
        registry,
        sample,
        selection,
        new AbortController().signal,
        {
            browser: () => assert.fail('unexpected browser run'),
            async chelys(slot, request) {
                called++;
                assert.equal(slot, 'external');
                assert.equal(await hashBlob(request.inputs[0].blob), hash);
                assert.deepEqual(JSON.parse(await request.inputs[1].blob.text()), selection);
                return {
                    fields: {
                        viewerAnnotations: {
                            sourceHash: hash,
                            annotations: [{ geometry: emptyMask(8, 8), label: 'mask' }],
                        },
                    },
                    assets: [sample],
                    descriptors: [
                        { name: sample.name, mime: sample.mime, hash, size: sample.blob.size },
                    ],
                    recipeHash: 'c'.repeat(64),
                };
            },
        },
    );
    assert.equal(called, 1);
    assert.equal(result.items.length, 1);
    assert.ok(result.items.every((item) => item.geometry.type === 'mask' && item.timeMs === 120));
});

test('standalone viewer sessions retain raw audio, companion observations, annotations and archive integrity', async () => {
    const media = new Blob(['audio data'], { type: 'audio/wav' });
    const mediaHash = await hashBlob(media);
    const report = new Blob(
        [
            JSON.stringify({
                version: 1,
                recording: { name: 'recording.wav', mime: 'audio/wav', hash: mediaHash },
                clock: 'session-monotonic-estimate',
                observations: [],
                stats: {},
            }),
        ],
        { type: 'application/json' },
    );
    const item = {
        id: 'transcript',
        assetHash: mediaHash,
        geometry: { type: 'transcript', startMs: 0, endMs: 1000, channels: ['Left'] },
        label: 'test',
    };
    const row = await createViewerSession(
        {
            name: 'recording.wav',
            mime: 'audio/wav',
            blob: media,
            attachments: [
                { name: 'recording.wav.observations.json', mime: report.type, blob: report },
            ],
        },
        [item],
        'Recording',
    );
    const result = await unpackSession(await packSession(row), row.id);
    assert.deepEqual(result.viewer, row.viewer);
    assert.equal(await result.media.text(), 'audio data');
    assert.equal(await result.viewerAssets[0].text(), await report.text());
    assert.deepEqual(sessionMetadata(result), sessionMetadata(row));
    assert.equal(sessionMetadata(result).resourceBytes, report.size);
    assert.deepEqual((await viewerSessionSample(result)).viewerDraft.items, [item]);
    await assert.rejects(
        validateViewerSession({
            ...row,
            viewerAssets: [new Blob(['tampered'], { type: 'application/json' })],
        }),
        /checksum/,
    );
    await assert.rejects(
        packSession({ ...row, media: new Blob(['tampered'], { type: 'audio/wav' }) }),
        /checksum/,
    );
    clearFlowSample();
    await presentSession(result);
    assert.deepEqual(selectedFlowSample().viewerDraft.items, [item]);
    clearFlowSample();
});

test('capture review supports raster masks without losing their frame timestamp', () => {
    const [annotation] = modelAnnotations(
        { sourceHash: hash, annotations: [{ label: 'mask', geometry: emptyMask(8, 8) }] },
        hash,
        'run',
    );
    const recordingHash = 'b'.repeat(64);
    const items = reviewCapture(
        {
            version: 1,
            recording: { name: 'video.webm', hash: recordingHash, mime: 'video/webm' },
            clock: 'session-monotonic-estimate',
            stats: {},
            observations: [
                {
                    processorId: 'detector',
                    sourceId: 'camera',
                    sequence: 1,
                    timeMs: 1000,
                    sourceHash: hash,
                    sourceMime: 'image/jpeg',
                    format: 'image',
                    runId: 'run',
                    output: 'mask',
                    annotations: [annotation],
                },
            ],
        },
        recordingHash,
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].timeMs, 1000);
    assert.equal(items[0].assetHash, recordingHash);
});

test('browser selection models receive named prompt tensors and decode raster masks', async () => {
    const registry = createNodeRegistry();
    const selection = { sourceHash: hash, annotation: box, dimensions: [8, 8] };
    const flow = {
        schemaVersion: 1,
        id: 'browser-prompt',
        name: 'Mask model',
        nodes: [
            ...regionMaskFlow.nodes.slice(0, 2),
            {
                id: 'prompt',
                type: 'viewer.selection-tensor',
                version: 1,
                x: 240,
                y: 160,
                settings: { name: 'prompt', coordinates: 'pixels' },
            },
            {
                id: 'model',
                type: 'model.onnx',
                version: 1,
                x: 450,
                y: 160,
                settings: { slot: 'model', backend: 'wasm' },
            },
            {
                id: 'decode',
                type: 'viewer.decode-mask',
                version: 1,
                x: 650,
                y: 20,
                settings: { name: 'mask', threshold: 0.5, label: 'Object' },
            },
        ],
        edges: [
            { id: 's-p', from: 'selection', out: 'selection', to: 'prompt', in: 'selection' },
            { id: 'p-m', from: 'prompt', out: 'tensors', to: 'model', in: 'tensors' },
            { id: 's-d', from: 'sample', out: 'asset', to: 'decode', in: 'asset' },
            { id: 'm-d', from: 'model', out: 'tensors', to: 'decode', in: 'tensors' },
        ],
    };
    const { items } = await runViewerWorkflow(
        flow,
        registry,
        sample,
        selection,
        new AbortController().signal,
        {
            async browser(slot, tensors) {
                assert.equal(slot, 'model');
                assert.deepEqual(tensors.prompt, {
                    dtype: 'float32',
                    shape: [1, 4],
                    data: [2, 2, 6, 6],
                });
                return {
                    tensors: {
                        mask: { dtype: 'float32', shape: [2, 2], data: [0.1, 0.9, 0.8, 0.3] },
                    },
                    backend: 'wasm',
                    sha256: 'f'.repeat(64),
                };
            },
            chelys: () => assert.fail('unexpected remote run'),
        },
    );
    assert.deepEqual(decodeMask(items[0].geometry), Uint8Array.from([0, 1, 1, 0]));
    const merge = registry.get('tensor.merge', 1);
    const a = { type: 'tensor.map', value: { x: { dtype: 'float32', shape: [1], data: [1] } } },
        b = { type: 'tensor.map', value: { y: { dtype: 'float32', shape: [1], data: [2] } } };
    assert.deepEqual(
        Object.keys(
            merge.execute({ a, b }, {}, new AbortController().signal, { inputs: {} }).tensors.value,
        ),
        ['x', 'y'],
    );
    assert.throws(
        () => merge.execute({ a, b: a }, {}, new AbortController().signal, { inputs: {} }),
        /Duplicate tensor/,
    );
});

test('linked viewer saves include deletions, preserve other assets and reject stale drafts', () => {
    const another = { ...box, id: 'another', assetHash: 'b'.repeat(64) };
    const doc = { version: 1, items: [box, another] };
    assert.deepEqual(mergeAssetAnnotations(doc, hash, [box], []).items, [another]);
    assert.throws(() => mergeAssetAnnotations(doc, hash, [], []), /changed since opening/);
    assert.throws(() => mergeAssetAnnotations(doc, hash, [box], [another]), /another asset/);
});

test('original attention sessions retain their analysis and common annotations in one archive', async () => {
    const { attachViewerData, hasViewerData, isViewerSession } = await import(
        '../../../app/src/session/viewer-session.js'
    );
    const original = {
        recipe: 'lyrelabs.attention-models',
        id: crypto.randomUUID(),
        kind: 'image',
        name: 'Attention',
        createdAt: new Date().toISOString(),
        events: [{ x: 0.4, y: 0.5, timestamp: 0, duration: 100 }],
        regions: [],
        media: sample.blob,
    };
    const combined = await attachViewerData(original, sample, [box]);
    assert.equal(combined.kind, original.kind);
    assert.deepEqual(combined.events, original.events);
    assert.equal(isViewerSession(combined), false);
    assert.equal(hasViewerData(combined), true);
    const reopened = await unpackSession(await packSession(combined));
    assert.equal(reopened.kind, original.kind);
    assert.deepEqual(reopened.events, original.events);
    assert.deepEqual((await viewerSessionSample(reopened)).viewerDraft.items, [box]);
    await assert.rejects(
        attachViewerData({ ...original, media: new Blob(['other']) }, sample, [box]),
        /does not match/,
    );
    await assert.rejects(
        validateViewerSession({ ...combined, media: new Blob(['other']) }),
        /checksum/,
    );
    const erased = await attachViewerData(reopened, sample, []);
    assert.deepEqual(
        (await viewerSessionSample(await unpackSession(await packSession(erased)))).viewerDraft
            .items,
        [],
    );
});

test('selection discovery and projection use a recipe-owned annotation adapter', async () => {
    const registry = createNodeRegistry();
    registry.data.register({
        id: 'test.annotation-result',
        name: 'Custom annotations',
        persistence: 'json',
        validate: (v) => !!v && typeof v.sourceHash === 'string' && Array.isArray(v.annotations),
        assertSource(v, s) {
            if (v.sourceHash !== s.hash) throw Error('Custom source mismatch');
        },
        annotations: { decode: modelAnnotations },
    });
    registry.register({
        id: 'test.selection-result',
        version: 1,
        name: 'Custom selection',
        category: 'Transform',
        inputs: [{ id: 'selection', type: 'viewer.selection' }],
        outputs: [{ id: 'annotations', type: 'test.annotation-result' }],
        defaults: { wrong: false },
        validateSettings: (s) => typeof s.wrong === 'boolean',
        execute(inputs, settings) {
            return {
                annotations: {
                    type: 'test.annotation-result',
                    value: {
                        sourceHash: settings.wrong
                            ? '0'.repeat(64)
                            : inputs.selection.value.sourceHash,
                        annotations: [
                            { geometry: { type: 'point', points: [[0.4, 0.5]] }, label: 'custom' },
                            {
                                geometry: { type: 'point', points: [[0.5, 0.5]] },
                                label: 'timed',
                                timeMs: 600,
                            },
                        ],
                    },
                },
            };
        },
    });
    const flow = {
        schemaVersion: 1,
        id: 'custom-selection-output',
        name: 'Custom selection',
        nodes: [
            {
                id: 'selected',
                type: 'input.viewer-selection',
                version: 1,
                x: 0,
                y: 0,
                settings: {},
            },
            {
                id: 'transform',
                type: 'test.selection-result',
                version: 1,
                x: 100,
                y: 0,
                settings: { wrong: false },
            },
        ],
        edges: [
            {
                id: 'selected-transform',
                from: 'selected',
                out: 'selection',
                to: 'transform',
                in: 'selection',
            },
        ],
    };
    assert.ok(eligibleViewerWorkflow(flow, registry));
    const selection = { sourceHash: hash, annotation: { ...box, endTimeMs: 180, page: 1 } };
    const { items } = await runViewerWorkflow(
        flow,
        registry,
        sample,
        selection,
        new AbortController().signal,
    );
    assert.equal(items.length, 2);
    assert.equal(items[0].timeMs, 120);
    assert.equal(items[0].endTimeMs, 180);
    assert.equal(items[0].page, 1);
    assert.equal(items[0].entity, box.entity);
    assert.equal(items[1].timeMs, 600);
    flow.nodes[1].settings.wrong = true;
    await assert.rejects(
        runViewerWorkflow(flow, registry, sample, selection, new AbortController().signal),
        /Custom source mismatch/,
    );
});

test('companion selection results commit through shared history and reject stale or cross-instance results', async () => {
    const { createSourceCollection, sourceCollection } = await import(
        '../../../app/src/session/source-collection.js'
    );
    const { acceptViewportPredictions } = await import(
        '../../../app/src/viewers/viewport-editing.js'
    );
    const { AnnotationHistory } = await import('../../../app/src/annotations/history.js');
    const root = await createSourceCollection([
        { ...sample, name: 'a.png' },
        { ...sample, name: 'b.png' },
    ]);
    const [a, b] = sourceCollection(root).sources;
    const first = { ...box, id: 'first', sourceInstanceId: a.ref.instanceId },
        second = { ...box, id: 'second', sourceInstanceId: b.ref.instanceId };
    const before = [first, second];
    const { items } = await runViewerWorkflow(
        regionMaskFlow,
        createNodeRegistry(),
        b.sample,
        { sourceHash: hash, annotation: second, dimensions: [8, 8] },
        new AbortController().signal,
    );
    assert.equal(items[0].sourceInstanceId, b.ref.instanceId);
    const accept = (draft, results, replace = false) =>
        acceptViewportPredictions(a.sample, b.sample, hash, draft, second, results, replace);
    const after = accept(before, items, true);
    assert.deepEqual(after[0], first);
    assert.equal(after.length, 2);
    assert.equal(after[1].reviewStatus, 'prediction');
    assert.equal(after[1].sourceInstanceId, b.ref.instanceId);
    const history = new AnnotationHistory();
    history.record(before, after);
    assert.deepEqual(history.undo(after), before);
    assert.deepEqual(history.redo(before), after);
    assert.throws(() => accept([first, { ...second, label: 'changed' }], items), /changed/);
    assert.throws(
        () => accept(before, [{ ...items[0], sourceInstanceId: a.ref.instanceId }]),
        /unrelated/,
    );
    assert.throws(() => accept(before, [items[0], items[0]]), /duplicate/);
});
