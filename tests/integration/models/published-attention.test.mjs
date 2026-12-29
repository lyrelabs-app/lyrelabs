// tests/integration/models/published-attention.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assertReviewed, stagePredictions } from '../../../app/src/annotations/document.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { clearBitmapCache } from '../../../app/src/media/shared-bitmap.js';
import { downloadModel } from '../../../app/src/models/download.js';
import { modelInventory, projectModels } from '../../../app/src/models/project-library.js';
import { runSavedModels } from '../../../app/src/models/run.js';
import { modelStarters, projectModelStarters } from '../../../app/src/models/starters.js';
import {
    initialTasks,
    installScopeRecipe,
    resourceEnabled,
} from '../../../app/src/projects/tasks.js';
import { inputGeometry } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/geometry.js';
import { publishedModels } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/registry.js';
import { decodeSaliency } from '../../../app/src/recipes/packages/lyrelabs.attention-models/nodes.js';
import { predictionLayers } from '../../../app/src/viewers/predictions.js';

const registry = createNodeRegistry();
const signal = () => new AbortController().signal;
const plane = (w, h, data) => ({ dtype: 'float32', shape: [1, 1, h, w], data });
test('published saliency models use original pinned weights and task-scoped shared catalogue', () => {
    assert.deepEqual(
        modelStarters
            .filter((s) => s.download && s.id.startsWith('ueyes-'))
            .map((s) => s.id)
            .sort(),
        publishedModels.map((s) => s.id).sort(),
    );
    const attention = initialTasks('gaze', ['attention']),
        objects = initialTasks('vision');
    for (const original of publishedModels) {
        const item = modelStarters.find((s) => s.id === original.id);
        assert.equal(item.download.sha256, original.sha256);
        assert.equal(item.download.url, original.url);
        assert.equal(item.download.mirror, original.mirror);
        assert.equal(resourceEnabled(attention, 'starter', item.id, false), true);
        assert.equal(resourceEnabled(objects, 'starter', item.id, false), false);
        assert.equal(item.create().graphHash, original.sha256);
        const input = item
            .create()
            .flow.nodes.find((n) => n.type === 'tensor.image-letterbox').settings;
        assert.deepEqual([input.width, input.height, input.scale, input.pad], [320, 240, 1, 126]);
    }
    assert.equal(resourceEnabled(attention, 'starter', 'yolox-nano', false), false);
    attention.enabled.push('objects');
    assert.equal(resourceEnabled(attention, 'starter', 'yolox-nano', false), true);
});
test('density decoding excludes padding, bounds annotation size and does not invent timing', () => {
    const mapping = inputGeometry(640, 320, 320, 240, 'letterbox');
    const map = new Array(8 * 6).fill(0);
    map[2] = 100;
    map[2 * 8 + 6] = 50;
    const out = decodeSaliency(plane(8, 6, map), mapping, 1);
    assert.deepEqual([out[0].geometry.width, out[0].geometry.height], [8, 4]);
    assert.equal(out[1].geometry.type, 'fixation');
    assert.ok(out[1].geometry.points[0][0] > 0.7);
    assert.ok(out.every((a) => a.timeMs === undefined));
    const uniform = decodeSaliency(plane(8, 6, new Array(48).fill(1)), mapping, 7);
    assert.equal(uniform.length, 1);
    const big = decodeSaliency(
        plane(
            320,
            240,
            Array.from({ length: 76800 }, (_, i) => i),
        ),
        mapping,
        7,
    );
    assert.equal(big[0].geometry.width, 128);
    assert.ok(big[0].geometry.values.length <= 16384);
    assert.equal(big[1].geometry.points.length, 7);
    assert.throws(() => decodeSaliency(plane(8, 6, [1]), mapping, 1));
    assert.throws(() => decodeSaliency(plane(8, 6, new Array(48).fill(NaN)), mapping, 1));
});
test('attention and detection execute through the same model pipeline and editable annotation document', async () => {
    const sample = {
        name: 'fixture.png',
        mime: 'image/png',
        blob: new Blob(['fixture image'], { type: 'image/png' }),
    };
    const graph = new Blob(['fixture graph']),
        sha256 = await hashBlob(graph),
        assetHash = await hashBlob(sample.blob);
    const models = ['ueyes-msinet-3s-fp16', 'yolox-nano'].map((id) => ({
        definition: { ...modelStarters.find((s) => s.id === id).create(), graphHash: sha256 },
        graph,
    }));
    const oldBitmap = globalThis.createImageBitmap,
        oldCanvas = globalThis.OffscreenCanvas;
    let closed = 0;
    const draws = [],
        calls = [];
    globalThis.createImageBitmap = async () => ({
        width: 640,
        height: 320,
        close() {
            closed++;
        },
    });
    globalThis.OffscreenCanvas = class {
        constructor(w, h) {
            this.width = w;
            this.height = h;
        }
        getContext() {
            return {
                fillRect() {},
                drawImage(...args) {
                    draws.push(args.slice(1));
                },
                getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }),
            };
        }
    };
    try {
        const results = await runSavedModels(
            models,
            sample,
            registry,
            (model) => ({
                async browser(blob, tensors) {
                    assert.equal(blob, graph);
                    calls.push(model.definition.id);
                    if (tensors.input) {
                        assert.deepEqual(tensors.input.shape, [1, 3, 240, 320]);
                        const data = new Array(48).fill(0);
                        data[22] = 1;
                        return { backend: 'wasm', sha256, tensors: { output: plane(8, 6, data) } };
                    }
                    assert.deepEqual(tensors.images.shape, [1, 3, 416, 416]);
                    const data = new Array(3549 * 85).fill(0);
                    data.splice(0, 6, 20, 10, Math.log(10), Math.log(5), 0.9, 0.9);
                    return {
                        backend: 'wasm',
                        sha256,
                        tensors: { output: { dtype: 'float32', shape: [1, 3549, 85], data } },
                    };
                },
                async chelys() {
                    throw Error('Unexpected remote execution');
                },
            }),
            signal(),
        );
        for (const result of results) if ('error' in result) throw result.error;
        assert.deepEqual(
            calls,
            models.map((m) => m.definition.id),
        );
        await clearBitmapCache();
        assert.equal(closed, 1);
        assert.deepEqual(draws[0], [0, 40, 320, 160]);
        const annotations = results.flatMap((r) =>
            predictionLayers(r.result, r.model.definition.name, sample, assetHash).flatMap(
                (l) => l.annotations,
            ),
        );
        const staged = stagePredictions([], annotations, assetHash);
        assert.deepEqual(staged.map((a) => a.geometry.type).sort(), ['box', 'heatmap', 'scanpath']);
        assert.ok(
            staged.every(
                (a) =>
                    a.assetHash === assetHash &&
                    a.reviewStatus === 'prediction' &&
                    a.timeMs === undefined,
            ),
        );
        assert.throws(() => assertReviewed(staged), /Review/);
    } finally {
        globalThis.createImageBitmap = oldBitmap;
        globalThis.OffscreenCanvas = oldCanvas;
    }
});
test('runtime starter recipes validate without downloading and enforce explicit pinned acquisition', async () => {
    const source = modelStarters.find((s) => s.id === 'ueyes-msinet-3s-fp16'),
        blob = new Blob(['test weights']),
        sha256 = await hashBlob(blob),
        id = 'test-saliency';
    const definition = {
        model: { ...source.create(), id, name: 'Test saliency', graphHash: sha256 },
        description: 'Fixture',
        download: { ...source.download, sha256, maxBytes: 32 },
    };
    const manifest = {
        schemaVersion: 1,
        id: 'test.saliency',
        name: 'Test saliency',
        version: '1.0.0',
        requires: [],
        contributes: [
            {
                kind: 'starter',
                id,
                name: 'Test saliency',
                classifications: ['attention'],
                definition,
            },
        ],
    };
    const config = installScopeRecipe(initialTasks('vision'), manifest);
    assert.equal(resourceEnabled(config, 'starter', id, false), false);
    assert.equal(resourceEnabled(config, 'model', `${id}@1`), false);
    config.enabled.push('attention');
    assert.equal(resourceEnabled(config, 'starter', id, false), true);
    assert.equal(resourceEnabled(config, 'model', `${id}@1`), true);
    const starter = projectModelStarters(config).find((s) => s.id === id);
    const urls = [];
    const saved = await downloadModel(starter, registry, signal(), async (url, options) => {
        urls.push(url);
        assert.equal(options.credentials, 'omit');
        return new Response(url === starter.download.url ? 'wrong' : blob);
    });
    assert.equal(await hashBlob(saved.graph), sha256);
    assert.deepEqual(urls, [starter.download.url, starter.download.mirror]);
    assert.throws(
        () =>
            installScopeRecipe(initialTasks('vision'), {
                ...manifest,
                contributes: [
                    {
                        ...manifest.contributes[0],
                        definition: {
                            ...definition,
                            download: {
                                ...definition.download,
                                url: 'http://example.com/model.onnx',
                            },
                        },
                    },
                ],
            }),
        /download/,
    );
    await assert.rejects(
        downloadModel(
            { ...starter, download: { ...starter.download, maxBytes: 1 } },
            registry,
            signal(),
            async () => new Response(blob),
        ),
        /size limit/,
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        downloadModel(starter, registry, controller.signal, () => {
            throw Error('Must not fetch');
        }),
        { name: 'AbortError' },
    );
});

test('saved models cannot shadow a project-pinned published download', () => {
    const definition = modelStarters.find((s) => s.id === 'ueyes-msinet-1s-fp16').create();
    const config = initialTasks('gaze', ['attention']);
    const saved = { definition, graph: new Blob(['fixture']) };
    assert.equal(projectModels([saved], config).length, 1);
    const conflict = { ...saved, definition: { ...definition, graphHash: '0'.repeat(64) } };
    assert.throws(() => projectModels([conflict], config), /Conflicting published/);
    const unrelated = { definition: modelStarters.find((s) => s.id === 'chelys').create() };
    const inventory = modelInventory([conflict, unrelated], config);
    assert.equal(inventory.models.length, 1);
    assert.equal(inventory.models[0], unrelated);
});
