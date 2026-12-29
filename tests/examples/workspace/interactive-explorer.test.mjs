// tests/examples/workspace/interactive-explorer.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { cuboidCorners } from '../../../app/src/annotations/box3d.js';
import { validateAnnotations, validateGeometry } from '../../../app/src/annotations/document.js';
import { annotationRange, finalizeLiveDraft } from '../../../app/src/annotations/editing.js';
import { decodeMask } from '../../../app/src/annotations/mask.js';
import {
    boxCorners,
    dragAnnotationRange,
    packAnnotationLanes,
    polygonVertex,
    resizeBox,
    rotateGeometry,
    scaleGeometry,
    translateGeometry,
} from '../../../app/src/annotations/transforms.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { parseDatasetLibrary, recommendedDatasetEntry } from '../../../app/src/datasets/library.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { defaultToolGroups } from '../../../app/src/projects/tools.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { regionMaskFlow, runViewerWorkflow } from '../../../app/src/viewers/workflow-tools.js';

const hash = 'a'.repeat(64);
const geometry = {
    type: 'box',
    points: [
        [0.35, 0.4],
        [0.65, 0.6],
    ],
};
const box = {
    id: 'box',
    assetHash: hash,
    geometry,
    label: 'object',
    timeMs: 1000,
    endTimeMs: 4000,
};
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('oriented box transforms preserve true source pixel geometry and fixed opposite corner', () => {
    const rotated = rotateGeometry(geometry, Math.PI / 2, 2);
    const points = boxCorners(rotated);
    near(points[0][0], 0.55);
    near(points[0][1], 0.2);
    near(points[2][0], 0.45);
    near(points[2][1], 0.8);
    const resized = resizeBox(rotated, 0, [0.58, 0.15]);
    const opposite = boxCorners(resized)[2];
    near(opposite[0], points[2][0]);
    near(opposite[1], points[2][1]);
    const shifted = translateGeometry(rotated, 0.1, 0);
    near(boxCorners(shifted)[0][0], points[0][0] + 0.1);
    assert.throws(() => translateGeometry(rotated, 0, 0.3), /outside/);
    assert.throws(() => validateGeometry({ ...geometry, aspect: 0, angle: 1 }), /orientation/);
    assert.deepEqual(geometry.points, [
        [0.35, 0.4],
        [0.65, 0.6],
    ]);
});
test('polygon editing supports inserting, removing and transforming vertices', () => {
    const p = {
        type: 'polygon',
        points: [
            [0.2, 0.2],
            [0.6, 0.2],
            [0.4, 0.6],
        ],
    };
    const expanded = polygonVertex(p, 0, 'insert');
    near(expanded.points[1][0], 0.4);
    near(expanded.points[1][1], 0.2);
    assert.deepEqual(polygonVertex(expanded, 1, 'remove'), p);
    assert.throws(() => polygonVertex(p, 0, 'remove'), /coordinates/);
    assert.equal(rotateGeometry(scaleGeometry(p, 0.8), Math.PI / 8, 1).points.length, 3);
});
test('timeline move, trim, point expansion and overlapping lane packing', () => {
    assert.deepEqual(annotationRange(dragAnnotationRange(box, 4000, 'move', 6000)), {
        start: 3000,
        end: 6000,
    });
    assert.deepEqual(annotationRange(dragAnnotationRange(box, 2000, 'start', 6000)), {
        start: 3000,
        end: 4000,
    });
    assert.deepEqual(
        annotationRange(dragAnnotationRange({ ...box, endTimeMs: undefined }, 2000, 'end', 6000)),
        { start: 1000, end: 3000 },
    );
    const other = { ...box, id: 'other', timeMs: 2000, endTimeMs: 3000 };
    const last = { ...box, id: 'last', timeMs: 5000, endTimeMs: 6000 };
    assert.deepEqual(
        packAnnotationLanes([last, other, box]).map((row) => row.map((a) => a.id)),
        [['box', 'last'], ['other']],
    );
    assert.deepEqual(annotationRange(box), { start: 1000, end: 4000 });
});
test('live annotations bind only to the matching finalized recording', async () => {
    const sample = { name: 'capture.webm', mime: 'video/webm', blob: new Blob(['capture']) };
    const recordingHash = await hashBlob(sample.blob);
    const draft = finalizeLiveDraft([box], hash, recordingHash);
    assert.equal(draft[0].assetHash, recordingHash);
    assert.equal(box.assetHash, hash);
    assert.throws(() => finalizeLiveDraft([box], 'b'.repeat(64), recordingHash), /identity/);
    const reopened = await viewerSessionSample(
        await unpackSession(
            await packSession(await createViewerSession(sample, draft, sample.name)),
        ),
    );
    assert.deepEqual(reopened.viewerDraft.items, draft);
});
test('3D box uses explicit physical frame and preserves orientation through an archive', async () => {
    const sample = {
        name: 'trajectory.csv',
        mime: 'text/csv',
        blob: new Blob(['time,x,y,z\n0,0,0,0']),
    };
    const g = {
        type: 'box3d',
        center: [4, 5, 6],
        size: [2, 4, 6],
        rotation: [0, 0, Math.PI / 2],
        frame: 'world',
        units: 'm',
    };
    validateGeometry(g);
    const corners = cuboidCorners(g);
    near(corners[0][0], 6);
    near(corners[0][1], 4);
    near(corners[0][2], 3);
    assert.throws(() => validateGeometry({ ...g, frame: '' }), /3D/);
    assert.throws(() => validateGeometry({ ...g, size: [1, -2, 3] }), /3D/);
    const draft = [{ ...box, assetHash: await hashBlob(sample.blob), geometry: g }];
    validateAnnotations({ version: 1, items: draft });
    const reopened = await viewerSessionSample(
        await unpackSession(
            await packSession(await createViewerSession(sample, draft, sample.name)),
        ),
    );
    assert.deepEqual(reopened.viewerDraft.items, draft);
});
test('rasterization respects rotated box orientation and time ranges', async () => {
    const sample = { name: 'image.png', mime: 'image/png', blob: new Blob(['image']) };
    const sourceHash = await hashBlob(sample.blob);
    const annotation = {
        ...box,
        assetHash: sourceHash,
        geometry: rotateGeometry(geometry, Math.PI / 2, 1),
    };
    const result = await runViewerWorkflow(
        regionMaskFlow,
        createNodeRegistry(),
        sample,
        { sourceHash, annotation, dimensions: [100, 100] },
        new AbortController().signal,
    );
    const mask = result.items[0].geometry;
    const pixels = decodeMask(mask);
    assert.equal(pixels[36 * 100 + 50], 1);
    assert.equal(pixels[50 * 100 + 36], 0);
    assert.equal(result.items[0].endTimeMs, 4000);
});
test('dataset examples respect enabled tool groups and remain discoverable in full library', () => {
    const entries = parseDatasetLibrary(
        JSON.parse(readFileSync('examples/datasets/index.json', 'utf8')),
    );
    const groups = defaultToolGroups('signals');
    const recommended = entries.filter((e) => recommendedDatasetEntry(e, groups));
    assert.ok(recommended.some((e) => e.path.includes('signals-pilot')));
    assert.ok(!recommended.some((e) => e.path.includes('genomics-pilot')));
    assert.ok(entries.some((e) => e.path.includes('genomics-pilot')));
});

test('Explore tab snapshots preserve local identity, order and draft annotations', async () => {
    const { SampleTabStore, sampleTabKey } = await import(
        '../../../app/src/viewers/sample-tabs.js'
    );
    const store = new SampleTabStore(),
        a = { name: 'a.png', mime: 'image/png', blob: new Blob(['a']) },
        b = { name: 'b.png', mime: 'image/png', blob: new Blob(['b']) };
    const first = sampleTabKey(a),
        second = sampleTabKey(b);
    store.open(first, a, []);
    store.open(second, b, []);
    store.patch(first, { items: [box] });
    store.move(second, -1);
    const restored = new SampleTabStore();
    restored.restore(structuredClone(store.snapshot()));
    assert.deepEqual(
        restored.list().map((t) => t.key),
        [second, first],
    );
    assert.equal(sampleTabKey(restored.get(first).sample), first);
    assert.deepEqual(restored.get(first).items, [box]);
    assert.equal(restored.dirty(first), true);
    assert.equal(restored.dirty(second), false);
});
