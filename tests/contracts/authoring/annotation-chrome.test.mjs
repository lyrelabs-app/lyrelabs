// tests/contracts/authoring/annotation-chrome.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { registeredAnnotationTools } from '../../../app/src/annotations/geometry-types.js';
import { decodeMask, encodeMask, transformMask } from '../../../app/src/annotations/mask.js';
import { annotationShapes, projectedMarkerScale } from '../../../app/src/annotations/svg-shapes.js';
import { variableVertices } from '../../../app/src/annotations/transforms.js';
import {
    annotationSymbolPath,
    annotationToolbarCapacity,
    prioritizeAnnotationTools,
} from '../../../app/src/viewers/annotation-chrome.js';
import { LayerRegistry } from '../../../app/src/viewers/layers.js';

test('toolbar reserves space for overflow only when necessary', () => {
    assert.equal(annotationToolbarCapacity(3, 110), 3);
    assert.equal(annotationToolbarCapacity(4, 110), 2);
    assert.equal(annotationToolbarCapacity(4, 34), 0);
    assert.equal(annotationToolbarCapacity(0, 0), 0);
    assert.equal(annotationToolbarCapacity(3, 88), 3);
    assert.equal(annotationToolbarCapacity(3, 87), 1);
    assert.equal(annotationToolbarCapacity(3, 28), 0);
    assert.equal(annotationToolbarCapacity(3, 110, 34, 4), 3);
    assert.equal(annotationToolbarCapacity(4, 110, 34, 4), 2);
});

test('registered scientific tools have distinct symbols shared with the picker', () => {
    const ids = [
        'scanpath',
        'reading-path',
        'geo-route',
        'geo-traffic',
        'geo-weather',
        'fixation',
        'eye-direction',
        'head-direction',
        'gaze-target',
        'eye-direction-3d',
        'head-direction-3d',
        'gaze-target-3d',
    ];
    const symbols = ids.map((id) => {
        const tool = registeredAnnotationTools.find((item) => item.id === id);
        assert.ok(tool?.iconPath, id);
        assert.equal(annotationSymbolPath(id), tool.iconPath);
        return tool.iconPath;
    });
    assert.equal(new Set(symbols).size, ids.length);
    assert.match(
        readFileSync('src/components/viewer/ToolFigure.tsx', 'utf8'),
        /annotationSymbolPath\(id\)/,
    );
});

test('fullscreen is available in single and multiple pane layouts', () => {
    const source = readFileSync('src/components/viewer/ResizableViewports.tsx', 'utf8');
    assert.match(
        source,
        /<FullscreenButton target=\{ref\} label=\{uiText\('Full screen view'\)\} \/>/,
    );
    assert.doesNotMatch(source, /multiple\s*&&\s*<FullscreenButton/);
    assert.doesNotMatch(source, /heading \|\| multiple \|\| onClose/);
});

test('mask transformations preserve the source grid and original raster', () => {
    const pixels = new Uint8Array(64);
    pixels[26] = pixels[27] = pixels[28] = 1;
    const mask = encodeMask(8, 8, pixels);
    const shifted = transformMask(mask, 1 / 8, 1 / 8);
    assert.deepEqual(shifted.runs, [35, 3]);
    assert.deepEqual(decodeMask(mask), pixels);
    assert.deepEqual(transformMask(mask, 0, 0, Math.PI / 2).runs, [19, 1, 27, 1, 35, 1]);
    assert.throws(() => transformMask(mask, 2), /empty/);
});

test('stroke vertex editing retains stroke width and does not mutate the original', () => {
    const stroke = {
        type: 'stroke',
        width: 0.01,
        points: [
            [0.2, 0.2],
            [0.8, 0.8],
        ],
    };
    const inserted = variableVertices(stroke, 0, 'insert');
    assert.equal(inserted.width, stroke.width);
    assert.deepEqual(inserted.points[1], [0.5, 0.5]);
    assert.deepEqual(variableVertices(inserted, 1, 'remove'), stroke);
});

test('the same annotation track can be hidden in one view without changing another', () => {
    const registry = new LayerRegistry();
    const layer = { id: 'stream:survey', name: 'Survey', group: 'Annotations' };
    registry.register('view-one', [layer]);
    registry.register('view-two', [layer]);
    registry.setVisible(LayerRegistry.key('view-one', layer.id), false);
    assert.equal(registry.visible('view-one', layer), false);
    assert.equal(registry.visible('view-two', layer), true);
});

test('the active overflow tool stays visible without removing any tools or shifting navigation', () => {
    const actions = [
        'pan',
        'select',
        'point',
        'box',
        'polygon',
        'stroke',
        'mask',
        'scanpath',
        'geo-route',
    ].map((id) => ({ id, label: id, pressed: id === 'geo-route', run() {} }));
    const arranged = prioritizeAnnotationTools(actions, 7);
    assert.deepEqual(
        arranged.slice(0, 2).map((a) => a.id),
        ['pan', 'select'],
    );
    assert.equal(arranged[6].id, 'geo-route');
    assert.equal(new Set(arranged.map((a) => a.id)).size, actions.length);
    assert.deepEqual(
        arranged.slice(7).map((a) => a.id),
        ['mask', 'scanpath'],
    );
    assert.equal(prioritizeAnnotationTools(actions, 2), actions);
    assert.equal(actions.at(-1).id, 'geo-route');
});

test('projected scanpath markers remain compact at different zoom levels and pane aspect ratios', () => {
    for (const [width, height] of [
        [1400, 170],
        [400, 300],
        [320, 640],
    ]) {
        for (const zoom of [0.1, 1, 10]) {
            const box = [0, 0, (width / 600) * zoom, (height / 600) * zoom];
            const scale = projectedMarkerScale(box, width, height);
            const shapes = annotationShapes(
                {
                    type: 'scanpath',
                    points: [
                        [0.2, 0.3],
                        [0.4, 0.5],
                    ],
                },
                false,
                '#70e4c7',
                scale,
            );
            const marker = shapes.find((shape) => shape.tag === 'circle');
            const number = shapes.find((shape) => shape.tag === 'text');
            assert.ok(Math.abs((marker.attrs.r / box[2]) * width - 10.2) < 1e-9);
            assert.ok(Math.abs((number.attrs.fontSize / box[3]) * height - 9.6) < 1e-9);
            assert.equal(number.text, '1');
        }
    }
    const stretched = projectedMarkerScale([0, 0, 10, 1], 1400, 170);
    assert.ok((0.017 * stretched * 1400) / 10 <= 10.2 + 1e-9);
});
