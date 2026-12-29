// tests/contracts/authoring/annotation-expansion.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateGeometry } from '../../../app/src/annotations/document.js';
import {
    annotationTool,
    annotationToolFamily,
    annotationToolRoot,
    groupAnnotationTools,
} from '../../../app/src/annotations/geometry-types.js';
import { nextPaletteColor, parseColorPalette } from '../../../app/src/annotations/palette.js';
import { primitiveAnnotationTools } from '../../../app/src/annotations/primitive-tools.js';
import { annotationShapes } from '../../../app/src/annotations/svg-shapes.js';
import { VertexDraftHistory } from '../../../app/src/annotations/vertex-draft-history.js';
import { annotationTools as variants } from '../../../app/src/recipes/packages/lyrelabs.scientific-annotations/annotation-tools.js';
import { spatialAnnotationMarks } from '../../../app/src/viewers/renderers/spatial-annotations.js';

const points = [
    [0.5, 0.5],
    [0.8, 0.5],
    [0.5, 0.7],
    [0.3, 0.4],
];
test('primitive and semantic tools share validation, inherited presentation, and families', () => {
    assert.equal(primitiveAnnotationTools.length, 24);
    assert.equal(variants.length, 59);
    const tools = [...primitiveAnnotationTools, ...variants];
    assert.equal(new Set(tools.map((t) => t.id)).size, tools.length);
    for (const entry of tools) {
        const t = annotationTool(entry.id);
        assert.ok(t.iconPath, t.id);
        if (t.parent) {
            assert.notEqual(annotationToolRoot(t.id), t.id);
            assert.equal(annotationToolFamily(t.id), annotationToolFamily(t.parent));
        }
        const count = t.vertexCount ?? t.minVertices ?? 2;
        if (t.shape === 'point' || t.shape === 'path') {
            const g = { type: t.id, points: points.slice(0, t.shape === 'point' ? 1 : count) };
            validateGeometry(g);
            assert.ok(annotationShapes(g).length, t.id);
            assert.throws(() => validateGeometry({ ...g, points: [] }), /Invalid/);
        } else {
            const g = {
                type: t.id,
                vertices: points.slice(0, count).map(([x, y], i) => [x, y, i]),
                frame: 'world',
                units: 'm',
            };
            validateGeometry(g);
            const marks = spatialAnnotationMarks([{ id: t.id, geometry: g, label: t.name }]);
            assert.ok(marks.lines.length || marks.targets.length, t.id);
            assert.throws(() => validateGeometry({ ...g, vertices: [] }), /Invalid/);
        }
    }
    assert.equal(groupAnnotationTools(tools).flatMap(([, g]) => g).length, tools.length);
    assert.equal(annotationTool('electrode-array').numbered, true);
    assert.equal(annotationTool('diameter-marker').presentation, 'double-arrow');
    assert.equal(
        annotationShapes({ type: 'double-arrow', points: points.slice(0, 2) }).filter(
            (s) => s.tag === 'polygon',
        ).length,
        2,
    );
    assert.equal(
        annotationShapes({ type: 'point-set', points }).filter((s) => s.tag === 'polyline').length,
        0,
    );
    assert.equal(annotationShapes({ type: 'closed-contour', points })[0].attrs.d.slice(-1), 'Z');
    assert.equal(
        spatialAnnotationMarks([
            {
                id: 'x',
                geometry: {
                    type: 'spatial-tetrahedron',
                    vertices: points.map(([x, y], i) => [x, y, i]),
                    frame: 'world',
                    units: 'm',
                },
            },
        ]).lines.length,
        6,
    );
});
test('draft undo and redo is vertex granular and a new vertex clears redo', () => {
    const h = new VertexDraftHistory();
    let p = [];
    for (const point of points) p = h.append(p, point);
    p = h.step('undo', p);
    assert.deepEqual(p, points.slice(0, 3));
    p = h.step('undo', p);
    assert.deepEqual(p, points.slice(0, 2));
    p = h.step('redo', p);
    assert.deepEqual(p, points.slice(0, 3));
    p = h.append(p, [0.9, 0.1]);
    assert.equal(h.canRedo, false);
    assert.equal(h.step('redo', p), undefined);
    h.clear();
    assert.equal(h.canRedo, false);
});
test('palette validation, custom order, and new category assignment', () => {
    const p = parseColorPalette('{"name":"Custom","colors":["#FF0000","#00FF00","#0000FF"]}');
    assert.deepEqual(p.colors, ['#ff0000', '#00ff00', '#0000ff']);
    assert.equal(nextPaletteColor(p, ['#FF0000']), '#00ff00');
    assert.equal(nextPaletteColor(p, ['#00ff00']), '#ff0000');
    assert.throws(() => parseColorPalette({ name: 'bad', colors: [] }), /Invalid/);
    assert.throws(() => parseColorPalette({ name: 'bad', colors: ['red'] }), /Invalid/);
});
