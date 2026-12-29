// tests/unit/models/layout.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateLayoutRegions } from '../../../app/src/document/layout-geometry.js';
import { attentionRegionAt } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/navigation.js';

const box = { id: 'layout-1', label: 'table', x: 0.2, y: 0.2, w: 0.4, h: 0.3, confidence: 0.91 };
test('learned proposals preserve labels, confidence, and unrestricted coordinates', () => {
    const regions = validateLayoutRegions([box]);
    assert.equal(regions[0].source, 'learned-layout');
    assert.equal(attentionRegionAt(regions, { x: 0.3, y: 0.4 }).confidence, 0.91);
    assert.equal(attentionRegionAt(regions, { x: 0.9, y: 0.9 }), null);
    assert.deepEqual(validateLayoutRegions([]), []);
});
test('malformed and duplicate layout regions are rejected', () => {
    for (const input of [
        [{ ...box, w: Infinity }],
        [{ ...box, y: -0.1 }],
        [{ ...box, confidence: 1.5 }],
        [box, box],
        null,
    ])
        assert.throws(() => validateLayoutRegions(input));
});
