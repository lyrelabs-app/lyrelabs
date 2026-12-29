// tests/unit/sessions/image-histogram.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { histogramPixels, imageLuma } from '../../../app/src/media/transforms.js';

test('encoded image histograms accumulate native 8-bit bins across strips', () => {
    const first = Uint8ClampedArray.from([255, 0, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255]);
    const second = Uint8ClampedArray.from([0, 0, 255, 128, 0, 0, 0, 255]);
    const rgb = histogramPixels(second, 'rgb', histogramPixels(first, 'rgb'));
    assert.equal(rgb.length, 3);
    for (const channel of rgb)
        assert.equal(
            channel.reduce((a, b) => a + b, 0),
            4,
        );
    assert.equal(rgb[0][255], 2);
    assert.equal(rgb[1][255], 1);
    assert.equal(rgb[2][255], 2);

    const [luma] = histogramPixels(second, 'luma', histogramPixels(first, 'luma'));
    assert.equal(luma.length, 256);
    assert.equal(luma[0], 1);
    assert.equal(luma[255], 1);
    assert.equal(luma[Math.round(imageLuma(255, 0, 0))], 1);
    assert.equal(luma[Math.round(imageLuma(0, 0, 255))], 1);
    assert.equal(
        luma.reduce((a, b) => a + b, 0),
        4,
    );
});

test('image histogram exposes a figure before its table and optional comparison input', () => {
    const registry = createNodeRegistry();
    const definition = registry.get('media.image-histogram', 1);
    assert.deepEqual(
        definition.outputs.map(({ type }) => type),
        ['plotly.figure', 'tabular.table'],
    );
    assert.equal(definition.inputs.find(({ id }) => id === 'comparison').optional, true);
    assert.equal(definition.validateSettings({ channels: 'rgb' }), true);
    assert.equal(definition.validateSettings({ channels: 'unknown' }), false);
});
