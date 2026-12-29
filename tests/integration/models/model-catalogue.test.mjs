// tests/integration/models/model-catalogue.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { downloadModel } from '../../../app/src/models/download.js';
import { modelStarters } from '../../../app/src/models/starters.js';
import { nextStaticFixation } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/attention.js';
import { validateSpec } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/onnx.js';
import { checksum } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/model-library.js';
import { publishedModels } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/registry.js';
import { trackFor } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/tracks.js';

test('static exploration suppresses repeatedly visited hotspots without modifying density', () => {
    const width = 32,
        height = 20;
    const map = new Float32Array(width * height);
    map[3 * width + 16] = 1;
    map[16 * width + 16] = 0.02;
    const original = map.slice();
    const first = nextStaticFixation(map, width, height, []);
    assert.ok(first.y < 0.25);
    const points = Array.from({ length: 60 }, () => first);
    const next = nextStaticFixation(map, width, height, points);
    assert.ok(next.y > 0.75);
    assert.equal(next.source, 'derived');
    assert.deepEqual(map, original);
    map[16 * width + 16] = 0;
    assert.equal(nextStaticFixation(map, width, height, points).y, first.y);
});

test('published models have unique pinned hashes and valid preprocessing specs', () => {
    assert.equal(publishedModels.length, 4);
    assert.equal(new Set(publishedModels.map((model) => model.sha256)).size, 4);
    for (const model of publishedModels) {
        assert.match(model.sha256, /^[a-f0-9]{64}$/);
        assert.equal(validateSpec(model.spec).resize, 'letterbox');
        assert.equal(model.spec.width, 320);
        assert.equal(model.spec.height, 240);
        assert.equal(model.spec.scale, 1);
        assert.equal(model.spec.preferredBackend, 'wasm');
        assert.ok(model.url.startsWith('https://github.com/'));
    }
});

test('published downloads verify bytes and fall back without sending credentials', async () => {
    const graph = new Blob(['fixture graph']);
    const source = modelStarters.find((s) => s.id === 'ueyes-msinet-3s-fp16');
    const model = {
        ...source.download,
        url: 'https://release.example/graph',
        mirror: 'https://mirror.example/graph',
        sha256: await checksum(await graph.arrayBuffer()),
    };
    const registry = createNodeRegistry(),
        signal = new AbortController().signal;
    const starter = {
        ...source,
        download: model,
        create: () => ({ ...source.create(), graphHash: model.sha256 }),
    };
    const downloadGraph = async (fetcher) =>
        (await downloadModel(starter, registry, signal, fetcher)).graph;
    const urls = [];
    const downloaded = await downloadGraph(async (url, options) => {
        urls.push(url);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.headers, undefined);
        return new Response(url === model.url ? 'corrupt' : graph);
    });
    assert.deepEqual(urls, [model.url, model.mirror]);
    assert.equal(await downloaded.text(), 'fixture graph');
    await assert.rejects(
        downloadGraph(async () => new Response('corrupt')),
        /checksum/,
    );
    await assert.rejects(
        downloadGraph(async () => new Response('x', { status: 403 })),
        /403/,
    );
});

test('updated static sampling has a distinct track from legacy derived scanpaths', () => {
    const session = { tracks: [], maps: [], events: [] };
    const descriptor = { name: 'same model', kind: 'saliency' };
    const old = trackFor(session, descriptor);
    const updated = trackFor(session, { ...descriptor, sampling: 'static-cumulative-v1' });
    assert.notEqual(old.id, updated.id);
    assert.equal(
        trackFor(session, { ...descriptor, sampling: 'static-cumulative-v1' }).id,
        updated.id,
    );
});

test('device model selection creates an independent client and keeps authenticated routing', async () => {
    const { AttentionService } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/attention-service.js'
    );
    const seen = [];
    const server = new AttentionService(async () => {
        throw Error('Unexpected transport');
    });
    const response = { name: 'Device fixture', kind: 'saliency', checksum: 'a'.repeat(64) };
    server.request = async (path) => {
        seen.push(path);
        return response;
    };
    server.info = { conversion: true, model: { name: 'Default' } };
    const device = await server.withDeviceModel('job1');
    assert.notEqual(server, device);
    assert.equal(server.info.model.name, 'Default');
    assert.equal(device.info.model.name, 'Device fixture');
    assert.deepEqual(seen, ['/api/device-models/job1']);
    const { deviceBenchmarkModel } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/image-benchmark.js'
    );
    const dataset = { name: 'fixture', samples: [] };
    const runner = deviceBenchmarkModel(device, dataset);
    assert.match(runner.key, /device-saliency-v1/);
    assert.match(runner.key, /aaaaaaaa/);
    assert.throws(() => deviceBenchmarkModel(server, dataset), /checksum/);
});

test('shared model downloader requests only selected origins and known release redirects', async () => {
    const { modelDownloadOrigins } = await import('../../../app/src/models/download.js');
    assert.deepEqual(
        modelDownloadOrigins({
            url: 'https://example.org/model.onnx',
            mirror: 'https://example.org/copy.onnx',
        }),
        ['https://example.org/*'],
    );
    assert.deepEqual(
        modelDownloadOrigins({
            url: 'https://github.com/a/b/releases/download/v1/model.onnx',
            mirror: 'https://example.org/model.onnx',
        }),
        [
            'https://github.com/*',
            'https://example.org/*',
            'https://release-assets.githubusercontent.com/*',
            'https://objects.githubusercontent.com/*',
        ],
    );
});

test('new classifiers use pinned official downloads and explicit single-input graph binding', async () => {
    const { bindOnnxInputNames, SINGLE_ONNX_INPUT } = await import(
        '../../../app/src/execution/onnx.js'
    );
    const { parseStarterDefinition } = await import('../../../app/src/models/published.js');
    const { modelDownloadOrigins } = await import('../../../app/src/models/download.js');
    const { readFile } = await import('node:fs/promises');
    const recipe = JSON.parse(
        await readFile('src/recipes/packages/lyrelabs.detection-models/recipe.json', 'utf8'),
    );
    const registry = createNodeRegistry();
    for (const id of ['mobilenetv2-12', 'squeezenet1-1-7', 'resnet50-v2-7', 'mnist-8']) {
        const resource = recipe.contributes.find((r) => r.kind === 'starter' && r.id === id);
        assert.ok(resource);
        const parsed = parseStarterDefinition(resource, registry);
        assert.equal(parsed.model.graphHash, parsed.download.sha256);
        assert.ok(
            modelDownloadOrigins(parsed.download).includes('https://cas-bridge.xethub.hf.co/*'),
        );
        assert.ok(modelStarters.some((s) => s.id === id));
    }
    const tensor = { dtype: 'float32', shape: [1, 3], data: [0.2, 0.5, 0.3] };
    assert.deepEqual(bindOnnxInputNames({ [SINGLE_ONNX_INPUT]: tensor }, ['actual']), {
        actual: tensor,
    });
    assert.throws(() => bindOnnxInputNames({ [SINGLE_ONNX_INPUT]: tensor }, ['a', 'b']));
    assert.deepEqual(bindOnnxInputNames({ explicit: tensor }, ['other']), { explicit: tensor });
    const rank = registry.resolve({ type: 'tensor.class-scores', version: 1 });
    const result = await rank.execute(
        { tensors: { type: 'tensor.map', value: { score: { ...tensor, shape: [1, 3, 1, 1] } } } },
        { classes: 3, top: 2, normalize: 'none' },
    );
    assert.deepEqual(result.scores.value.ranked, [
        { index: 1, score: 0.5 },
        { index: 2, score: 0.3 },
    ]);
});

test('grayscale tensor preprocessing uses one luminance channel without changing RGB behavior', async () => {
    const { imageTensor } = await import('../../../app/src/execution/image-tensor.js');
    const rgba = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 255]);
    const tensor = imageTensor(rgba, {
        width: 3,
        height: 1,
        layout: 'nchw',
        scale: 1 / 255,
        mean: [0],
        std: [1],
        grayscale: true,
    });
    assert.deepEqual(tensor.shape, [1, 1, 1, 3]);
    assert.deepEqual(tensor.data, [0, 1, Math.fround(0.299)]);
    const rgb = imageTensor(rgba, {
        width: 3,
        height: 1,
        layout: 'nchw',
        scale: 1 / 255,
        mean: [0, 0, 0],
        std: [1, 1, 1],
    });
    assert.deepEqual(rgb.shape, [1, 3, 1, 3]);
    assert.deepEqual(rgb.data, [0, 1, 1, 0, 1, 0, 0, 1, 0]);
});
