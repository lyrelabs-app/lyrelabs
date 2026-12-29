// tests/integration/evaluation/benchmark.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pathParts, selectedFilesReader } from '../../../app/src/datasets/directory.js';
import { parseEvaluationRun, resultCSV, summarize } from '../../../app/src/evaluation/results.js';
import {
    readAnnotations,
    readDataset,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/datasets/benchmark-dataset.js';
import {
    evaluateSessions,
    sessionScores,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/batch.js';
import {
    evaluateImages,
    spatialBaseline,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/image-benchmark.js';
import {
    GRID_SIZE,
    saliencyMetrics,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/saliency.js';
import { modelMetadata } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/model-metadata.js';
import { sessionMetadata } from '../../../app/src/session/metadata.js';
import { formatBytes, storageUsage } from '../../../app/src/storage/usage.js';

const fixture = {
    id: 'one',
    name: 'Sample',
    kind: 'image',
    recipe: 'lyrelabs.attention-models',
    createdAt: '2026-01-01',
    duration: 1000,
    tracks: [
        { id: 'human', name: 'Human', kind: 'measured' },
        { id: 'model', name: 'Model', kind: 'saliency', checksum: 'checksum' },
        { id: 'demo', kind: 'synthetic', name: 'Demonstration' },
    ],
    events: [
        { trackId: 'human', timestamp: 100, x: 0.5, y: 0.5 },
        { trackId: 'model', timestamp: 100, x: 0.5, y: 0.5 },
    ],
};

const manifest = {
    schema: 1,
    name: 'Test set',
    version: '1',
    split: 'test',
    samples: [
        { id: '1', image: 'images/1.png', annotations: 'truth/1.json' },
        { id: '2', image: 'images/2.png', annotations: 'truth/2.json' },
    ],
};
const annotations = { fixations: [{ x: 0.8, y: 0.7 }] };
const file = (value) => new Blob([JSON.stringify(value)]);

test('metadata contains counts and binary sizes but no media, maps, events or graphs', () => {
    const meta = sessionMetadata({
        ...fixture,
        media: new Blob(['abc']),
        maps: [{ values: new Float32Array(3) }],
    });
    assert.equal(meta.mediaBytes, 3);
    assert.equal(meta.resourceBytes, 12);
    assert.equal(meta.summaries[0].counts.find((c) => c.id === 'fixations').count, 2);
    assert.equal(meta.summaries[0].counts.find((c) => c.id === 'measured').count, 1);
    assert.equal(meta.canOpen, true);
    for (const key of ['events', 'media', 'maps', 'context']) assert.ok(!(key in meta));
    assert.deepEqual(modelMetadata({ id: 'a', graph: new Blob(['x']), bytes: 1 }), {
        id: 'a',
        bytes: 1,
    });
});

test('quota estimates never imply physical disk space and handle unavailable values', async () => {
    assert.equal(formatBytes(1024), '1.0 KiB');
    assert.equal(formatBytes(NaN), 'Unavailable');
    assert.deepEqual(
        await storageUsage({
            estimate: async () => ({ usage: 12, quota: 10 }),
            persisted: async () => true,
        }),
        { usage: 12, quota: 10, remaining: 0, persistent: true },
    );
    assert.equal(await storageUsage({ estimate: async () => ({}) }), null);
});

test('dataset registration reads only the manifest and rejects duplicate IDs and unsafe paths', async () => {
    const accessed = [];
    const dataset = await readDataset(async (path) => {
        accessed.push(path);
        return file(manifest);
    });
    assert.deepEqual(accessed, ['dataset.json']);
    assert.equal(dataset.samples.length, 2);
    for (const path of ['../file', '/file', 'a//b', 'C:\\file', 'a/./b'])
        assert.throws(() => pathParts(path));
    for (let code = 0; code < 32; code++)
        assert.throws(() => pathParts(`a${String.fromCharCode(code)}b`));
    assert.throws(() => pathParts('a:b'));
    assert.deepEqual(pathParts('folder/日本語.png'), ['folder', '日本語.png']);
    const duplicate = { ...manifest, samples: [manifest.samples[0], manifest.samples[0]] };
    await assert.rejects(
        readDataset(async () => file(duplicate)),
        /unique/,
    );
    await assert.rejects(
        readAnnotations(async () => file({ fixations: [{ x: 2, y: 0 }] }), dataset.samples[0]),
        /normalized/,
    );
    const read = selectedFilesReader([new File(['a'], 'a.png')]);
    assert.equal(await (await read('a.png')).text(), 'a');
    await assert.rejects(read('missing.png'), /not found/);
});

test('static saliency scores have explicit missing values and exact perfect and constant cases', () => {
    const constant = saliencyMetrics([1], 1, 1, annotations);
    assert.equal(constant.nss, null);
    assert.equal(constant.auc, 0.5);
    assert.equal(constant.cc, null);
    const values = new Array(GRID_SIZE ** 2).fill(0);
    values[0] = 1;
    const perfect = saliencyMetrics(values, GRID_SIZE, GRID_SIZE, {
        fixations: [{ x: 0, y: 0 }],
        density: { values, width: GRID_SIZE, height: GRID_SIZE },
    });
    assert.equal(perfect.auc, 1);
    assert.ok(Math.abs(perfect.nss - Math.sqrt(GRID_SIZE ** 2 - 1)) < 1e-7);
    assert.ok(Math.abs(perfect.cc - 1) < 1e-7);
    assert.equal(perfect.sim, 1);
    assert.equal(perfect.kl, 0);
    const wrong = saliencyMetrics(values, GRID_SIZE, GRID_SIZE, { fixations: [{ x: 1, y: 1 }] });
    assert.ok(wrong.nss < 0);
    assert.ok(wrong.auc < 0.5);
    assert.throws(() => saliencyMetrics([-1], 1, 1, annotations), /invalid/);
});

test('saved-session batch excludes synthetic tracks, preserves identity, and handles cancellation', async () => {
    const rows = sessionScores(fixture, 100);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].metrics.match, 1);
    assert.equal(rows[0].metrics.distance, 0);
    assert.equal(rows[0].metrics.mapNss, null);
    const controller = new AbortController();
    const loaded = [];
    const result = await evaluateSessions(
        ['one', 'two'],
        async (id) => {
            loaded.push(id);
            return { ...fixture, id };
        },
        100,
        controller.signal,
        () => controller.abort(),
    );
    assert.deepEqual(loaded, ['one', 'two', 'one']);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.rows.length, 1);
    const missing = await evaluateSessions(
        ['bad'],
        async () => undefined,
        100,
        new AbortController().signal,
        () => {},
    );
    assert.equal(missing.status, 'failed');
    assert.equal(missing.errors.length, 1);
});

test('external benchmark opens one model and one sample at a time, records failures and releases models', async () => {
    const accessed = [];
    const read = async (path) => {
        accessed.push(path);
        return path.endsWith('.json') ? file(annotations) : new Blob(['image']);
    };
    let active = 0;
    const progress = [];
    const make = (name) => ({
        name,
        key: name,
        async open() {
            assert.equal(active, 0);
            active++;
            return {
                async predict(_image, truth) {
                    assert.deepEqual(truth, annotations);
                    return {
                        metrics: { nss: 1, auc: 0.7, cc: null, sim: null, kl: null },
                        latency: 5,
                        backend: 'wasm',
                    };
                },
                dispose() {
                    active--;
                },
            };
        },
    });
    const result = await evaluateImages(
        manifest,
        read,
        [
            make('A'),
            {
                name: 'Bad',
                key: 'bad',
                async open() {
                    throw Error('unavailable');
                },
            },
            make('B'),
        ],
        new AbortController().signal,
        (done, total) => progress.push([done, total]),
    );
    assert.equal(active, 0);
    assert.equal(result.rows.length, 4);
    assert.equal(result.errors.length, 1);
    assert.deepEqual(progress.at(-1), [6, 6]);
    assert.deepEqual(accessed, [
        'images/1.png',
        'truth/1.json',
        'images/2.png',
        'truth/2.json',
        'images/1.png',
        'truth/1.json',
        'images/2.png',
        'truth/2.json',
    ]);
    const controller = new AbortController();
    const cancelled = await evaluateImages(
        manifest,
        read,
        [make('A'), make('B')],
        controller.signal,
        () => controller.abort(),
    );
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.rows.length, 1);
    assert.equal(active, 0);
});

test('summary does not combine distinct configurations or treat missing data as zero', () => {
    const rows = [
        { model: 'Same', modelKey: 'a', sample: '=formula', reference: 'r', metrics: { nss: 1 } },
        { model: 'Same', modelKey: 'a', sample: 'second', reference: 'r', metrics: { nss: null } },
        { model: 'Same', modelKey: 'b', sample: 'third', reference: 'r', metrics: { nss: 3 } },
    ];
    assert.deepEqual(
        summarize(rows, 'nss').map((row) => [row.mean, row.n, row.total]),
        [
            [1, 1, 2],
            [3, 1, 1],
        ],
    );
    assert.match(resultCSV(rows), /'=formula/);
});

test('exported reports can be reopened and malformed rows rejected', () => {
    const result = {
        schema: 1,
        protocol: 'example-v1',
        dataset: 'Example',
        startedAt: '2026-01-01',
        rows: sessionScores(fixture, 100),
        errors: [],
        status: 'complete',
    };
    assert.deepEqual(
        parseEvaluationRun(JSON.stringify(result)).rows[0].metrics,
        result.rows[0].metrics,
    );
    assert.throws(
        () =>
            parseEvaluationRun(
                JSON.stringify({
                    ...result,
                    rows: [{ ...result.rows[0], metrics: { nss: 'not numeric' } }],
                }),
            ),
        /Invalid evaluation row/,
    );
});

test('fixed spatial baselines use identical metrics without decoding stimulus media', async () => {
    const dataset = { ...manifest, samples: manifest.samples.slice(0, 1) };
    const accessed = [];
    const truth = { fixations: [{ x: 0.5, y: 0.5 }] };
    const read = async (path) => {
        accessed.push(path);
        assert.equal(path, 'truth/1.json');
        return file(truth);
    };
    const models = [spatialBaseline('center-bias'), spatialBaseline('uniform-density')];
    const report = await evaluateImages(
        dataset,
        read,
        models,
        new AbortController().signal,
        () => {},
    );
    assert.deepEqual(accessed, ['truth/1.json', 'truth/1.json']);
    assert.equal(report.status, 'complete');
    assert.deepEqual(report.errors, []);
    assert.equal(report.rows[0].metrics.auc, 1 - 1.5 / (GRID_SIZE ** 2 - 1));
    assert.ok(report.rows[0].metrics.nss > 1);
    assert.equal(report.rows[1].metrics.auc, 0.5);
    assert.equal(report.rows[1].metrics.nss, null);
    assert.equal(report.rows[0].metrics.latency, null);
    assert.equal(report.rows[1].metrics.latency, null);
    assert.notEqual(models[0].key, models[1].key);
    assert.throws(() => spatialBaseline('unknown'), /Unknown/);
    const restored = parseEvaluationRun(JSON.stringify(report));
    const resumed = await evaluateImages(
        dataset,
        () => {
            throw Error('No repeated reads');
        },
        models,
        new AbortController().signal,
        () => {},
        restored,
    );
    assert.deepEqual(resumed.rows, report.rows);
});

test('saved-session retries preserve committed comparisons and reject changed scoring inputs', async () => {
    const { assertCheckpointAdvance, validateJobResume } = await import(
        '../../../app/src/evaluation/job-store.js'
    );
    const session = {
        ...structuredClone(fixture),
        tracks: [...fixture.tracks, { ...fixture.tracks[1], id: 'second' }],
        maps: [
            {
                id: 'map',
                trackId: 'model',
                timeMs: 100,
                width: 2,
                height: 1,
                values: Float32Array.of(1, 2),
                encoding: 'float32',
                normalization: 'none',
            },
        ],
    };
    const other = { ...structuredClone(fixture), id: 'two' };
    const sessions = new Map([
        ['one', session],
        ['two', other],
    ]);
    const load = async (id) => sessions.get(id);
    const cancel = new AbortController();
    const partial = parseEvaluationRun(
        JSON.stringify(
            await evaluateSessions(['one', 'two'], load, 100, cancel.signal, () => cancel.abort()),
        ),
    );
    assert.equal(partial.rows.length, 1);
    assert.equal(partial.sequenceTotal, 3);
    assert.equal(partial.status, 'cancelled');
    const resumed = await evaluateSessions(
        ['one', 'two'],
        load,
        100,
        new AbortController().signal,
        () => {},
        partial,
    );
    assert.equal(resumed.rows.length, 3);
    assert.equal(resumed.startedAt, partial.startedAt);
    assert.deepEqual(resumed.rows[0], partial.rows[0]);
    assert.equal(resumed.rows[0].modelKey, resumed.rows[1].modelKey);
    assert.notEqual(resumed.rows[0].benchmarkKey, resumed.rows[1].benchmarkKey);
    assertCheckpointAdvance(partial, resumed);
    assert.deepEqual(
        validateJobResume(
            { operation: 'attention.benchmarks', status: 'cancelled', hasReport: true },
            'attention.benchmarks',
            partial,
            partial,
        ),
        { done: 1, total: 3 },
    );
    await assert.rejects(
        evaluateSessions(
            ['one', 'two'],
            load,
            200,
            new AbortController().signal,
            () => {},
            partial,
        ),
        /original sequence/,
    );
    session.maps[0].values[0] = 3;
    await assert.rejects(
        evaluateSessions(
            ['one', 'two'],
            load,
            100,
            new AbortController().signal,
            () => {},
            partial,
        ),
        /original sequence/,
    );
    session.maps[0].values[0] = 1;
    session.events[0].x = 0.7;
    await assert.rejects(
        evaluateSessions(
            ['one', 'two'],
            load,
            100,
            new AbortController().signal,
            () => {},
            partial,
        ),
        /original sequence/,
    );
});

test('saved-session evaluation detects changed content between plan and scoring pass', async () => {
    let reads = 0;
    await assert.rejects(
        evaluateSessions(
            ['one'],
            async () => {
                const snapshot = structuredClone(fixture);
                if (++reads > 1) snapshot.events[0].x = 0.2;
                return snapshot;
            },
            100,
            new AbortController().signal,
            () => {},
        ),
        /changed during evaluation/,
    );
});
