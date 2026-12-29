// tests/integration/authoring/environment-annotation-authoring.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    onVolumePlane,
    validateGeometry,
    validVolumePlaneAddress,
} from '../../../app/src/annotations/document.js';
import { annotationCoordinateSpace } from '../../../app/src/annotations/image-projection.js';
import { tableSelectionContains } from '../../../app/src/annotations/table-selection.js';
import {
    borderAttributes,
    textAttributes,
    validShapeAppearance,
} from '../../../app/src/domains/simulation/appearance.js';
import { resetScenario, stepScenario } from '../../../app/src/domains/simulation/runtime.js';
import { snapSceneBounds } from '../../../app/src/domains/simulation/scene-snapping.js';
import { sceneShapes } from '../../../app/src/domains/simulation/shapes.js';
import {
    emptyDesign,
    isDesign,
    makeScenario,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/definition.js';
import { viewport as tabular } from '../../../app/src/recipes/packages/lyrelabs.tabular-viewport/viewport.js';
import { viewport as ct } from '../../../app/src/recipes/packages/lyrelabs.volume-viewport/viewport.js';

test('table address geometry is sparse, stable across pages and validates exact modes', () => {
    const range = { type: 'table-selection', mode: 'range', rows: [100, 1000000], columns: [1, 3] };
    validateGeometry(range);
    assert.equal(annotationCoordinateSpace(range), 'table');
    assert.equal(tableSelectionContains(range, 1000000, 2), true);
    assert.equal(tableSelectionContains(range, 99, 2), false);
    for (const g of [
        { type: 'table-selection', mode: 'row', rows: [4, 4] },
        { type: 'table-selection', mode: 'column', columns: [1, 1] },
        { type: 'table-selection', mode: 'cell', rows: [0, 0], columns: [3, 3] },
    ])
        validateGeometry(g);
    assert.throws(() => validateGeometry({ ...range, mode: 'cell' }));
    assert.throws(() => validateGeometry({ ...range, rows: [3, 1] }));
    assert.throws(() => validateGeometry({ ...range, rows: [0.2, 2] }));
    assert.ok(
        tabular.editsAnnotations &&
            tabular.displaysAnnotations &&
            tabular.annotationTools.includes('table-selection'),
    );
});
test('CT slice identity is orthogonal to time and axis', () => {
    assert.ok(validVolumePlaneAddress({ axis: 2, index: 12 }));
    assert.equal(validVolumePlaneAddress({ axis: 3, index: 12 }), false);
    assert.equal(validVolumePlaneAddress({ axis: 2, index: -1 }), false);
    assert.equal(
        onVolumePlane({ volumePlane: { axis: 2, index: 12 } }, { axis: 1, index: 12 }),
        false,
    );
    assert.equal(
        onVolumePlane({ volumePlane: { axis: 2, index: 12 } }, { axis: 2, index: 12 }),
        true,
    );
    assert.ok(ct.editsAnnotations && ct.annotationTools.includes('organ-contour'));
});
test('optional grid and nearest shape alignment preserve lattice positions', () => {
    const options = {
        gridStep: 5,
        align: false,
        tolerance: 0.6,
        limits: { minX: 0, minY: 0, maxX: 20, maxY: 20 },
    };
    const bounds = { x: 7.8, y: 3.1, width: 2, height: 2 };
    assert.deepEqual(snapSceneBounds(bounds, [], options).bounds, {
        x: 10,
        y: 5,
        width: 2,
        height: 2,
    });
    assert.deepEqual(snapSceneBounds(bounds, [], { ...options, gridStep: 1 }).bounds, {
        x: 8,
        y: 3,
        width: 2,
        height: 2,
    });
    const r = snapSceneBounds(bounds, [{ x: 10, y: 5, width: 4, height: 4 }], {
        ...options,
        align: true,
    });
    assert.equal(r.bounds.x, 8);
    assert.equal(r.bounds.y, 3);
    assert.equal(r.guides.length, 2);
});
test('appearance is portable and validates border and font inputs', () => {
    const style = {
        borderStyle: 'dashed',
        borderWidth: 0.1,
        borderColor: '#112233',
        fontScale: 0.5,
        textAlign: 'end',
    };
    assert.ok(validShapeAppearance(style));
    assert.equal(borderAttributes(style, 5, 2).strokeWidth, 0.2);
    assert.equal(textAttributes(style, 0, 0, 5, 2).x, 5);
    assert.equal(validShapeAppearance({ ...style, borderWidth: -1 }), false);
    assert.equal(validShapeAppearance({ ...style, borderStyle: ['solid'] }), false);
    assert.ok(sceneShapes.length >= 50);
});
test('native 3D authored layer survives validated scenario reset and step', () => {
    const d = emptyDesign();
    const item = {
        id: 'cube',
        label: 'Cube',
        kind: 'box',
        size: [1, 1, 1],
        position: [0, 1, 0],
        rotation: [0, 0, 0, 1],
        color: '#112233',
    };
    d.scene3d = [item];
    assert.ok(isDesign(d));
    const scenario = makeScenario(d, 1, 5);
    const snapshot = resetScenario(scenario);
    assert.deepEqual(snapshot.scene3d, [item]);
    assert.deepEqual(stepScenario(snapshot, 0).scene3d, [item]);
    assert.equal(isDesign({ ...d, scene3d: [{ ...item, kind: 'mesh', mesh: 'unbound' }] }), false);
    assert.equal(isDesign({ ...d, scene3d: [{ ...item, rotation: [0, 0, 0, 0] }] }), false);
});
