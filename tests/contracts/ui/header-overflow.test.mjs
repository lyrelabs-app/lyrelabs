// tests/contracts/ui/header-overflow.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    measuredToolbarCapacity,
    toolbarCapacity,
} from '../../../app/src/services/responsive-toolbar.js';

test('mixed-width toolbar preserves action order and reserves overflow only if required', () => {
    const widths = [92, 28, 145, 28];
    assert.equal(measuredToolbarCapacity(widths, 305, 28, 4), 4);
    assert.equal(measuredToolbarCapacity(widths, 304, 28, 4), 2);
    assert.equal(measuredToolbarCapacity(widths, 128, 28, 4), 1);
    assert.equal(measuredToolbarCapacity(widths, 123, 28, 4), 0);
    assert.equal(measuredToolbarCapacity([], 0, 28, 4), 0);
    assert.equal(toolbarCapacity(7, 120, 28, 2), 3);
});
