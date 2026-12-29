// tests/unit/viewers/annotation-coordinate-context.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    imageCuboid,
    imageDirection,
    projectImageOblique,
} from '../../../app/src/annotations/box3d.js';
import { validateGeometry } from '../../../app/src/annotations/document.js';
import {
    annotationTool,
    annotationToolFamily,
    isSpatialGeometryId,
} from '../../../app/src/annotations/geometry-types.js';
import {
    annotationCoordinateSpace,
    frameGeometry,
    imageGeometry,
} from '../../../app/src/annotations/image-projection.js';
import { annotationShapes } from '../../../app/src/annotations/svg-shapes.js';
import { spatialAnnotationMarks } from '../../../app/src/viewers/renderers/spatial-annotations.js';
import {
    pointHistorySnapshot,
    prunedHistoryIds,
    reviewAnnotationVisible,
} from '../../../app/src/viewers/static-review.js';
import { compatibleSourceTools } from '../../../app/src/viewers/tools.js';

const points = [
    [0.25, 0.4],
    [0.65, 0.3],
    [0.53, 0.42],
];
test('projected direction has explicit nonmetric depth and inherited semantic tools', () => {
    const projection = imageDirection(points);
    assert.ok(Math.abs(projection.tip[2] - 0.2) < 1e-10);
    assert.deepEqual(projectImageOblique(projection.tip), points[1]);
    for (const type of [
        'projected-vector',
        'eye-direction-projected',
        'head-direction-projected',
    ]) {
        const geometry = { type, points };
        validateGeometry(geometry);
        assert.equal(annotationCoordinateSpace(geometry), 'image-projected-3d');
        assert.equal(annotationTool(type).vertexCount, 3);
        assert.equal(annotationToolFamily(type), 'Projected 3D on images');
        assert.equal(isSpatialGeometryId(type), false);
        assert.equal(imageGeometry({ geometry }), true);
        assert.ok(annotationShapes(geometry).some((s) => s.tag === 'polygon'));
        assert.deepEqual(spatialAnnotationMarks([{ id: 'test', geometry }]), {
            lines: [],
            targets: [],
        });
    }
});
test('native XYZ and illustrative cuboids cannot be conflated', () => {
    const projected = imageCuboid([0.2, 0.2], [0.6, 0.6]);
    const native = { ...projected, frame: 'camera', units: 'm' };
    const ray = {
        type: 'eye-direction-3d',
        vertices: [
            [1, 2, 3],
            [4, 5, 6],
        ],
        frame: 'camera',
        units: 'm',
    };
    for (const geometry of [projected, native, ray]) validateGeometry(geometry);
    assert.equal(annotationCoordinateSpace(projected), 'image-projected-3d');
    assert.equal(annotationCoordinateSpace(native), 'native-3d');
    assert.equal(annotationCoordinateSpace(ray), 'native-3d');
    assert.equal(imageGeometry({ geometry: native }), false);
    assert.equal(frameGeometry({ geometry: native }), true);
    assert.equal(annotationShapes(native).length, 0);
    assert.equal(annotationShapes(projected).length, 12);
    assert.throws(
        () => validateGeometry({ ...ray, frame: projected.frame, units: projected.units }),
        /Invalid spatial/,
    );
    assert.throws(() => validateGeometry({ ...native, units: projected.units }), /Image units/);
});
test('renderer capabilities keep projected tools off native scenes and scalar slices', () => {
    const ids = [
        'box3d',
        'projected-vector',
        'eye-direction-projected',
        'eye-direction-3d',
        'point',
    ];
    const profile = { version: 1, tools: ids };
    const image = { name: 'a.png', mime: 'image/png', blob: new Blob() };
    const slice = { name: 'ct.volume-slice.json', mime: 'application/json', blob: new Blob() };
    const available = (source, renderer) =>
        compatibleSourceTools(source, profile, renderer).map((t) => t.id);
    assert.ok(available(image, 'image.reference').includes('projected-vector'));
    assert.ok(available(image, 'image.reference').includes('box3d'));
    assert.ok(!available(image, 'image.reference').includes('eye-direction-3d'));
    assert.ok(available(image, 'spatial.cuboids').includes('eye-direction-3d'));
    assert.ok(!available(image, 'spatial.cuboids').includes('projected-vector'));
    assert.ok(!available(slice, 'volume.slice').includes('projected-vector'));
    assert.ok(!available(slice, 'volume.slice').includes('box3d'));
});
const observation = (id, axis, value, x, extra = {}) => ({
    id,
    assetHash: 'a'.repeat(64),
    streamId: 'scan',
    label: id,
    geometry: { type: 'fixation', points: [[x, 0.3]] },
    [axis]: value,
    ...extra,
});
const style = [
    {
        source: 'standalone',
        id: 'scan',
        name: 'Scanpath',
        pointHistory: true,
        pointHistoryLimit: 2,
    },
];
test('time recall assigns deterministic numbers before visibility and window pruning', () => {
    const a = observation('a', 'timeMs', 100, 0.1),
        b = observation('b', 'timeMs', 100, 0.2),
        c = observation('c', 'timeMs', 200, 0.3);
    const items = [c, b, a];
    const all = pointHistorySnapshot(items, 200, ['scan'], style);
    assert.deepEqual(
        all.markers.map((m) => [m.annotationId, m.ordinal]),
        [
            ['b', 2],
            ['c', 3],
        ],
    );
    assert.deepEqual(all.paths[0].points, [
        [0.2, 0.3],
        [0.3, 0.3],
    ]);
    assert.deepEqual([...prunedHistoryIds(items, 200, style)], ['a']);
    const hidden = pointHistorySnapshot(items, 200, ['scan'], style, undefined, new Set(['c']));
    assert.deepEqual(
        hidden.markers.map((m) => m.ordinal),
        [3],
    );
    assert.equal(hidden.paths.length, 0);
    assert.deepEqual(
        pointHistorySnapshot(items, 100, ['scan'], style).markers.map((m) => m.ordinal),
        [1, 2],
    );
});
test('ordinal scanpath recall is independent of timestamps, sources and pages', () => {
    const a = observation('a', 'ordinal', 0, 0.1),
        b = observation('b', 'ordinal', 2, 0.2),
        c = observation('c', 'ordinal', 3, 0.3);
    const other = observation('other', 'ordinal', 0, 0.4, { sourceInstanceId: 'other' }),
        page = observation('page', 'ordinal', 0, 0.5, { page: 2 }),
        time = observation('time', 'timeMs', 0, 0.6);
    const items = [a, b, c, other, page, time];
    const snap = pointHistorySnapshot(items, 0, ['scan'], style, 3);
    assert.deepEqual(
        snap.markers.map((m) => [m.annotationId, m.ordinal]),
        [
            ['b', 2],
            ['c', 3],
            ['other', 1],
            ['page', 1],
            ['time', 1],
        ],
    );
    assert.equal(snap.paths.length, 1);
    assert.deepEqual(snap.paths[0].points, [
        [0.2, 0.3],
        [0.3, 0.3],
    ]);
    assert.equal(reviewAnnotationVisible(a, 0, ['scan'], 3), true);
    assert.equal(reviewAnnotationVisible(a, 0, [], 3), false);
    assert.equal(reviewAnnotationVisible(c, 0, ['scan'], 2), false);
    assert.deepEqual(
        pointHistorySnapshot(items, 0, ['scan'], style).markers.map((m) => m.annotationId),
        ['time'],
    );
});
