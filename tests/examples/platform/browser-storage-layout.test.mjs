// tests/examples/platform/browser-storage-layout.test.mjs

import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { test } from 'node:test';

import { resetScenario } from '../../../app/src/domains/simulation/runtime.js';
import { fitSceneExtent } from '../../../app/src/domains/simulation/scene-extent.js';
import { importEnvironmentBundle } from '../../../app/src/recipes/packages/lyrelabs.environment-composition/bundle.js';
import {
    isDesign,
    makeScenario,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/definition.js';
import {
    cacheCategory,
    clearBrowserCache,
    clearInstalledModels,
    contentBytes,
    taskCacheCategory,
} from '../../../app/src/storage/cache-inventory.js';

const url = (target) => `https://lyrelabs.invalid/resource?url=${encodeURIComponent(target)}`;
test('cache inventory classifies known app-owned assets and preserves unknown caches', async () => {
    assert.equal(
        cacheCategory(
            'lyrelabs-resources-v1',
            url('https://huggingface.co/a/resolve/abc/model.onnx'),
        ),
        'models',
    );
    assert.equal(
        cacheCategory('lyrelabs-resources-v1', url('https://cdn.example/ort.wasm')),
        'runtime',
    );
    assert.equal(
        cacheCategory('lyrelabs-static:2', 'https://example/vendor/pyodide/pyodide.js'),
        'runtime',
    );
    assert.equal(cacheCategory('lyrelabs-static:2', 'https://example/index.html'), 'offline');
    assert.equal(cacheCategory('external', url('https://cdn.example/ort.wasm')), undefined);
    assert.equal(cacheCategory('lyrelabs-resources-v1', 'https://example/resource'), undefined);
    assert.equal(taskCacheCategory(JSON.stringify(['alice', 'p']), 'alice'), 'builds');
    assert.equal(
        taskCacheCategory(JSON.stringify([JSON.stringify(['alice', 'p']), 'packages/1']), 'alice'),
        'packages',
    );
    assert.equal(taskCacheCategory(JSON.stringify(['bob', 'p']), 'alice'), undefined);
    assert.equal(
        contentBytes(JSON.stringify(['user:alice', JSON.stringify(['hash', 123, 'text/plain'])])),
        123,
    );
    assert.equal(contentBytes('unrecognized'), 0);
    const stores = new Map([
        ['lyrelabs-resources-v1', [url('https://a/model.onnx'), url('https://a/ort.wasm')]],
        ['unrelated', [url('https://a/ort.wasm')]],
    ]);
    const old = globalThis.caches;
    globalThis.caches = {
        keys: async () => [...stores.keys()],
        open: async (name) => ({
            keys: async () => stores.get(name).map((url) => ({ url })),
            delete: async (request) => {
                stores.set(
                    name,
                    stores.get(name).filter((item) => item !== request.url),
                );
                return true;
            },
        }),
    };
    try {
        assert.equal(await clearBrowserCache('runtime'), 1);
        assert.deepEqual(stores.get('lyrelabs-resources-v1'), [url('https://a/model.onnx')]);
        assert.equal(stores.get('unrelated').length, 1);
    } finally {
        globalThis.caches = old;
    }
    await assert.rejects(() => clearInstalledModels('not-current'), /Account changed/);
});
test('fixed sizing and native studio layout persist through package and simulation contracts', async () => {
    assert.deepEqual(fitSceneExtent(1000, 500, [160, 96], 'fixed'), [160, 96]);
    assert.deepEqual(fitSceneExtent(1000, 500, [160, 96], 'stretch'), [1000, 500]);
    const {
        draft: { design },
    } = await importEnvironmentBundle(await openAsBlob('examples/environments/ai-studio.lenv'));
    assert.ok(isDesign(design));
    assert.equal(design.entities[0].components.media.kind, 'web');
    const modified = structuredClone(design);
    modified.entities[0].components.geometry.angle = 30;
    modified.sceneFit = 'fixed';
    assert.ok(isDesign(modified));
    const snapshot = resetScenario(makeScenario(modified, 42, 100));
    assert.equal(
        snapshot.scene.find((p) => p.id === `entity-${modified.entities[0].id}`).rotation,
        30,
    );
});
