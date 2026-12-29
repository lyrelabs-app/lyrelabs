// tests/unit/sessions/document-camera.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DocumentCamera } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/document/camera.js';

function cameraFixture() {
    const calls = [];
    const viewport = {
        offsetWidth: 600,
        offsetHeight: 800,
        clientWidth: 600,
        clientHeight: 800,
        scrollLeft: 0,
        scrollTop: 0,
        getBoundingClientRect: () => ({ left: 0, top: 0 }),
        scrollTo: (...args) => calls.push(args),
        insertBefore: () => {},
        classList: { remove: () => {} },
    };
    const surface = {
        style: {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 800 }),
    };
    const frame = { width: 600, height: 900 };
    const elements = {
        viewport,
        surface,
        frame,
        strip: { replaceChildren: () => {} },
        mode: () => 'page',
        onZoom: (zoom) => {
            elements.displayZoom = zoom;
        },
    };
    const camera = new DocumentCamera(elements, () => {});
    return { camera, elements, calls, page: { page: 1, count: 2 } };
}

test('document camera preserves page pixels and fits or magnifies display geometry only', () => {
    const { camera, elements, calls, page } = cameraFixture();
    camera.layout(page);
    assert.equal(elements.surface.style.height, '800px');
    assert.equal(elements.frame.height, 900);
    camera.setZoom(page, 9, { x: 0.8, y: 0.9 });
    assert.equal(camera.zoom, 4);
    assert.equal(elements.surface.style.height, '3200px');
    assert.equal(elements.displayZoom, 4);
    assert.equal(calls.length, 1);
    camera.follow({ x: 0, y: 0 });
    assert.equal(calls.length, 1, 'stable mode cannot pan on an ordinary fixation');
    camera.setZoom(page, Number.NaN, { x: 0.5, y: 0.5 });
    assert.equal(camera.zoom, 4);
    camera.close();
    assert.equal(camera.zoom, 1);
    assert.equal(elements.surface.style.cssText, '');
});
