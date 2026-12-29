// tests/integration/viewers/annotation-models.test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
    assertReviewed,
    modelAnnotations,
    stagePredictions,
    validateAnnotations,
} from '../../../app/src/annotations/document.js';
import { retimeAnnotation, untimeAnnotation } from '../../../app/src/annotations/editing.js';
import { translateGeometry } from '../../../app/src/annotations/transforms.js';
import { decodeYolox, yoloxMapping, yoloxTensor } from '../../../app/src/domains/vision/yolox.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { clearBitmapCache } from '../../../app/src/media/shared-bitmap.js';
import { downloadModel } from '../../../app/src/models/download.js';
import { modelStarters } from '../../../app/src/models/starters.js';
import { initialTasks, resourceEnabled } from '../../../app/src/projects/tasks.js';
import {
    retimeFixations,
    reviewedFixations,
    setFixationTiming,
    translateFixations,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/fixation-timing.js';

const hash = 'a'.repeat(64);
test('published detector is a task resource with a valid downloadable model definition', async () => {
    const config = initialTasks('gaze', ['attention']);
    assert.equal(resourceEnabled(config, 'starter', 'yolox-nano'), false);
    config.enabled.push('objects');
    assert.equal(resourceEnabled(config, 'starter', 'yolox-nano'), true);
    const starter = modelStarters.find((m) => m.id === 'yolox-nano');
    assert.ok(starter.download.sha256);
    const bytes = Buffer.from('test graph bytes');
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const fixture = {
        ...starter,
        create: () => ({ ...starter.create(), graphHash: checksum }),
        download: { ...starter.download, sha256: checksum },
    };
    const get = async (url, init) => {
        assert.equal(url, starter.download.url);
        assert.equal(init.credentials, 'omit');
        return new Response(bytes);
    };
    const saved = await downloadModel(
        fixture,
        createNodeRegistry(),
        new AbortController().signal,
        get,
    );
    assert.equal(saved.definition.graphHash, checksum);
    assert.equal(saved.graph.size, bytes.length);
    await assert.rejects(
        () => downloadModel(starter, createNodeRegistry(), new AbortController().signal, get),
        /checksum/,
    );
});
test('YOLOX raw anchor offsets decode with aspect ratio, class-aware NMS and BGR input', () => {
    const data = new Array(3549 * 85).fill(0);
    for (const [row, offset, cls] of [
        [0, 20, 0],
        [1, 19, 0],
        [2, 18, 2],
    ]) {
        const i = row * 85;
        data[i] = offset;
        data[i + 1] = 10;
        data[i + 2] = Math.log(10);
        data[i + 3] = Math.log(5);
        data[i + 4] = 0.95;
        data[i + 5 + cls] = 0.9;
    }
    const detections = decodeYolox(
        { dtype: 'float32', shape: [1, 3549, 85], data },
        yoloxMapping(832, 416),
    );
    assert.equal(detections.length, 2);
    assert.deepEqual(
        detections.map((d) => d.label),
        ['person', 'car'],
    );
    assert.ok(Math.abs(detections[0].box[0] - 120 / 416) < 1e-8);
    assert.ok(Math.abs(detections[0].box[1] - 60 / 208) < 1e-8);
    const pixels = new Uint8ClampedArray(416 * 416 * 4);
    pixels.set([10, 20, 30, 255]);
    const tensor = yoloxTensor(pixels);
    assert.equal(tensor.data[0], 30);
    assert.equal(tensor.data[416 * 416], 20);
    assert.equal(tensor.data[416 * 416 * 2], 10);
});
test('model annotation drafts support fixation, scanpath and density data, preserve provenance and timing', () => {
    const raw = modelAnnotations(
        {
            sourceHash: hash,
            annotations: [
                { geometry: { type: 'fixation', points: [[0.2, 0.3]] }, label: 'fixation' },
                {
                    geometry: {
                        type: 'scanpath',
                        points: [
                            [0.1, 0.25],
                            [0.4, 0.4],
                        ],
                    },
                    label: 'path',
                },
                {
                    geometry: { type: 'heatmap', width: 2, height: 2, values: [0, 0.4, 0.6, 1] },
                    label: 'density',
                },
            ],
        },
        hash,
        'run',
    );
    const items = stagePredictions([], raw, hash, { timeMs: 250 });
    assert.equal(items.length, 3);
    assert.ok(items.every((a) => a.timeMs === 250 && a.reviewStatus === 'prediction'));
    assert.equal(stagePredictions(items, raw, hash, { timeMs: 500 }).length, 3);
    assert.throws(() => assertReviewed(items), /Review/);
    const move = {
        ...items[1],
        geometry: translateGeometry(items[1].geometry, 0.1, 0.1),
        reviewStatus: 'reviewed',
    };
    assert.equal(move.geometry.points[0][0], 0.2);
    assertReviewed([move]);
    assert.equal(raw[1].geometry.points[0][0], 0.1);
    const untimed = untimeAnnotation(move);
    assert.equal(untimed.timeMs, undefined);
    assert.equal(retimeAnnotation(untimed, 500, 1000).endTimeMs, 1000);
    assert.throws(() =>
        validateAnnotations({
            version: 1,
            items: [{ ...items[2], geometry: { ...items[2].geometry, values: [2, 0, 0, 0] } }],
        }),
    );
});
test('native fixation and path spatial review is atomic, reversible and retains time edits', () => {
    const events = [
            { id: 'a', timestamp: 100, x: 0.25, y: 0.5 },
            { id: 'b', timestamp: 200, x: 0.5, y: 0.25 },
        ],
        session = { events, edits: [] };
    const old = translateFixations(session, ['a', 'b'], 0.1, -0.1);
    assert.deepEqual(
        reviewedFixations(session, events).map((e) => [e.x, e.y]),
        [
            [0.35, 0.4],
            [0.6, 0.15],
        ],
    );
    const before = structuredClone(session.edits);
    assert.throws(() => translateFixations(session, ['a', 'b'], 0.9, 0));
    assert.deepEqual(session.edits, before);
    const timed = retimeFixations(session, [{ id: 'a', start: 300, end: 350 }], 1000, 0);
    assert.equal(reviewedFixations(session, events).find((e) => e.id === 'a').x, 0.35);
    setFixationTiming(session, timed);
    setFixationTiming(session, old);
    assert.deepEqual(reviewedFixations(session, events), events);
});
test('downloaded detector definition executes a full flow and produces source-bound editable predictions with an injected runtime', async () => {
    const { runSavedModel } = await import('../../../app/src/models/run.js');
    const { predictionLayers } = await import('../../../app/src/viewers/predictions.js');
    const starter = modelStarters.find((m) => m.id === 'yolox-nano'),
        graph = new Blob(['fixture graph']),
        checksum = createHash('sha256').update('fixture graph').digest('hex');
    const definition = { ...starter.create(), graphHash: checksum };
    const sample = {
        name: 'fixture.png',
        mime: 'image/png',
        blob: new Blob(['fixture image'], { type: 'image/png' }),
    };
    const assetHash = createHash('sha256').update('fixture image').digest('hex');
    const oldImage = globalThis.createImageBitmap,
        oldCanvas = globalThis.OffscreenCanvas;
    let closed = false,
        invoked = 0;
    globalThis.createImageBitmap = async () => ({
        width: 416,
        height: 416,
        close() {
            closed = true;
        },
    });
    globalThis.OffscreenCanvas = class {
        getContext() {
            return {
                fillRect() {},
                drawImage() {},
                getImageData() {
                    return { data: new Uint8ClampedArray(416 * 416 * 4) };
                },
            };
        }
    };
    try {
        const run = await runSavedModel(
            { definition, graph },
            sample,
            createNodeRegistry(),
            {
                async browser(blob, tensors) {
                    invoked++;
                    assert.equal(blob, graph);
                    assert.deepEqual(tensors.images.shape, [1, 3, 416, 416]);
                    const data = new Array(3549 * 85).fill(0);
                    data.splice(0, 6, 20, 20, Math.log(10), Math.log(10), 0.9, 0.9);
                    return {
                        backend: 'wasm',
                        sha256: checksum,
                        tensors: { output: { dtype: 'float32', shape: [1, 3549, 85], data } },
                    };
                },
                async chelys() {
                    throw Error('Unexpected remote execution');
                },
            },
            new AbortController().signal,
        );
        const layers = predictionLayers(run, definition.name, sample, assetHash);
        const predictions = layers.flatMap((layer) => layer.annotations);
        assert.equal(invoked, 1);
        await clearBitmapCache();
        assert.equal(closed, true);
        assert.equal(predictions.length, 1);
        assert.equal(predictions[0].label, 'person');
        assert.equal(stagePredictions([], predictions, assetHash, { timeMs: 500 })[0].timeMs, 500);
    } finally {
        globalThis.createImageBitmap = oldImage;
        globalThis.OffscreenCanvas = oldCanvas;
    }
});

test('whole-asset prediction drafts preserve producer time and leave unknown time unset', () => {
    const hash = 'a'.repeat(64),
        base = {
            assetHash: hash,
            label: 'prediction',
            geometry: { type: 'point', points: [[0.4, 0.5]] },
            derivedFrom: 'test-run',
        };
    const result = stagePredictions(
        [],
        [
            { ...base, id: 'unknown' },
            { ...base, id: 'timed', timeMs: 250 },
        ],
        hash,
    );
    assert.equal(result[0].timeMs, undefined);
    assert.equal(result[1].timeMs, 250);
    assert.ok(result.every((item) => item.reviewStatus === 'prediction'));
});

test('native review history isolates sessions, restores coordinates and clears redo after editing', async () => {
    const { FixationReviewHistory } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/fixation-timing.js'
    );
    const first = { events: [{ id: 'a', x: 0.2, y: 0.3, timestamp: 0 }] };
    const second = structuredClone(first);
    const history = new FixationReviewHistory();
    history.record(first, translateFixations(first, ['a'], 0.1, 0));
    assert.deepEqual(history.state(first), { canUndoTiming: true, canRedoTiming: false });
    assert.equal(history.apply(second, 'undo'), false);
    assert.equal(history.apply(first, 'undo'), true);
    assert.deepEqual(first.edits, []);
    assert.equal(history.apply(first, 'redo'), true);
    assert.equal(first.edits[0].reviewX, 0.2 + 0.1);
    assert.equal(history.apply(first, 'undo'), true);
    history.record(first, translateFixations(first, ['a'], 0, 0.1));
    assert.equal(history.apply(first, 'redo'), false);
    for (let i = 0; i < 35; i++)
        history.record(first, retimeFixations(first, [{ id: 'a', start: i, end: i + 1 }], 100, 0));
    let count = 0;
    while (history.apply(first, 'undo')) count++;
    assert.equal(count, 30);
});
