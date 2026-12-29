// tests/integration/evaluation/benchmark-resume.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BenchmarkCheckpoint } from '../../../app/src/evaluation/checkpoint.js';
import { pairedComparison } from '../../../app/src/evaluation/paired.js';
import { combineReports, parseEvaluationRun } from '../../../app/src/evaluation/results.js';
import { readDataset } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/datasets/benchmark-dataset.js';
import {
    evaluateImages,
    precomputedModel,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/image-benchmark.js';
import { saliencyMetrics } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/saliency.js';

const manifest = {
    schema: 1,
    name: 'Test',
    version: '1',
    split: 'test',
    samples: [
        { id: '1', image: 'images/1.png', annotations: 'truth/1.json' },
        { id: '2', image: 'images/2.png', annotations: 'truth/2.json' },
    ],
};
const annotations = { fixations: [{ x: 0.8, y: 0.7 }] };
const file = (value) => new Blob([JSON.stringify(value)]);
const signal = () => new AbortController().signal;
const noop = () => {};

test('checkpoint resumes missing samples, retries failures and retains successful rows', async () => {
    const accessed = [];
    const read = async (path) => {
        accessed.push(path);
        return path.endsWith('.json') ? file(annotations) : new Blob(['image']);
    };
    let opened = 0;
    let fail = true;
    const models = [
        {
            name: 'First',
            key: 'first',
            async open() {
                opened++;
                return {
                    async predict() {
                        if (fail && accessed.includes('images/2.png'))
                            throw Error('temporarily unavailable');
                        return {
                            metrics: { nss: 2, auc: 0.8, cc: null, sim: null, kl: null },
                            latency: 5,
                            backend: 'wasm',
                        };
                    },
                    dispose() {},
                };
            },
        },
    ];
    const controller = new AbortController();
    const partial = await evaluateImages(manifest, read, models, controller.signal, () =>
        controller.abort(),
    );
    assert.equal(partial.status, 'cancelled');
    assert.equal(partial.rows.length, 1);
    const restored = parseEvaluationRun(JSON.stringify(partial));
    const progress = [];
    accessed.length = 0;
    const failed = await evaluateImages(
        manifest,
        read,
        models,
        signal(),
        (done, total) => progress.push([done, total]),
        restored,
    );
    assert.deepEqual(accessed, ['images/2.png', 'truth/2.json']);
    assert.deepEqual(progress, [
        [1, 2],
        [2, 2],
    ]);
    assert.equal(failed.rows.length, 1);
    assert.equal(failed.errors.length, 1);
    fail = false;
    const complete = await evaluateImages(manifest, read, models, signal(), noop, failed);
    assert.equal(complete.rows.length, 2);
    assert.deepEqual(complete.rows[0], partial.rows[0]);
    assert.equal(complete.startedAt, partial.startedAt);
    assert.deepEqual(complete.errors, []);
    await evaluateImages(manifest, read, models, signal(), noop, complete);
    assert.equal(opened, 3);
    await assert.rejects(
        evaluateImages({ ...manifest, version: 'changed' }, read, models, signal(), noop, partial),
        /original dataset/,
    );
    await assert.rejects(
        evaluateImages(manifest, read, [{ ...models[0], key: 'changed' }], signal(), noop, partial),
        /original dataset/,
    );
    await assert.rejects(
        evaluateImages(manifest, read, [...models, ...models], signal(), noop),
        /Duplicate model/,
    );
    await assert.rejects(
        evaluateImages(manifest, read, models, signal(), noop, {
            ...partial,
            rows: [...partial.rows, ...partial.rows],
        }),
        /duplicate sample/,
    );
    await assert.rejects(
        evaluateImages(manifest, read, models, signal(), noop, {
            ...partial,
            rows: [{ ...partial.rows[0], modelKey: '["wrong","wasm"]' }],
        }),
        /invalid model configuration/,
    );
});

test('precomputed maps share the benchmark protocol without opening images', async () => {
    const predictions = [
        { id: 'imported', name: 'External model', version: '1', maps: { 1: 'predictions/1.json' } },
    ];
    const density = { width: 2, height: 2, values: [1, 2, 3, 4] };
    const accessed = [];
    const read = async (path) => {
        accessed.push(path);
        if (path === 'dataset.json') return file({ ...manifest, predictions });
        if (path === 'predictions/1.json') return file(density);
        if (path === 'truth/1.json') return file(annotations);
        throw Error(`Unexpected read: ${path}`);
    };
    const dataset = await readDataset(read);
    assert.deepEqual(dataset.predictions, predictions);
    const result = await evaluateImages(
        dataset,
        read,
        [precomputedModel(dataset.predictions[0])],
        signal(),
        noop,
    );
    assert.deepEqual(accessed, ['dataset.json', 'predictions/1.json', 'truth/1.json']);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].metrics.latency, null);
    assert.equal(
        result.rows[0].metrics.nss,
        saliencyMetrics(density.values, 2, 2, annotations).nss,
    );
    assert.match(result.errors[0], /No precomputed map/);
    for (const maps of [{ 1: '../map.json' }, { unknown: 'map.json' }]) {
        await assert.rejects(
            readDataset(async () =>
                file({ ...manifest, predictions: [{ ...predictions[0], maps }] }),
            ),
            /relative|known sample/,
        );
    }
});

test('paired comparison weights shared samples equally, not replicate tracks or missing references', () => {
    const row = (sample, reference, modelKey, nss) => ({
        sample,
        reference,
        modelKey,
        model: modelKey,
        metrics: { nss },
    });
    const rows = [
        row('1', 'r', 'a', 4),
        row('1', 'r', 'a', 6),
        row('1', 'r', 'b', 2),
        row('1', 'unshared', 'a', 99),
        row('2', 'r', 'a', 3),
        row('2', 'r', 'b', 2),
        row('2', 's', 'a', 5),
        row('2', 's', 'b', 4),
        row('3', 'r', 'a', 100),
        row('3', 'r', 'b', null),
        row('4', 'r', 'b', 2),
    ];
    const result = pairedComparison(rows, 'a', 'b', 'nss');
    assert.equal(result.n, 2);
    assert.equal(result.availableA, 3);
    assert.equal(result.availableB, 3);
    assert.equal(result.meanA, 4.5);
    assert.equal(result.meanB, 2.5);
    assert.equal(result.difference, 2);
    assert.deepEqual(
        result.observations.map((o) => [o.sample, o.references, o.difference]),
        [
            ['1', 1, 3],
            ['2', 2, 1],
        ],
    );
    assert.ok(Math.abs(result.lower - (2 - 12.707)) < 1e-8);
    assert.ok(Math.abs(result.upper - (2 + 12.707)) < 1e-8);
    const single = pairedComparison(rows.slice(0, 3), 'a', 'b', 'nss');
    assert.equal(single.lower, null);
    const none = pairedComparison(rows, 'a', 'other', 'nss');
    assert.equal(none.difference, null);
    assert.throws(() => pairedComparison(rows, 'a', 'a', 'nss'), /distinct/);
});

test('external checkpoint commits initial, periodic and final snapshots, and aborts failed writes', async () => {
    const writes = [];
    let aborted = 0;
    let fails = false;
    const target = {
        async createWritable() {
            let pending = '';
            return {
                async write(text) {
                    if (fails) throw Error('disk full');
                    pending = text;
                },
                async close() {
                    writes.push(parseEvaluationRun(pending));
                },
                async abort() {
                    aborted++;
                },
            };
        },
    };
    const saver = new BenchmarkCheckpoint(target);
    const run = {
        schema: 1,
        protocol: 'test',
        dataset: 'Test',
        startedAt: '2026-01-01',
        rows: [],
        errors: [],
        status: 'complete',
    };
    assert.equal(await saver.write(run, 0, true, false, 0), true);
    assert.equal(writes[0].status, 'cancelled');
    assert.equal(await saver.write(run, 1, false, false, 1000), false);
    assert.equal(await saver.write(run, 25, false, false, 1001), true);
    assert.equal(await saver.write(run, 26, false, false, 11001), true);
    assert.equal(await saver.write(run, 26, true, true, 11002), true);
    assert.equal(writes.at(-1).status, 'complete');
    fails = true;
    await assert.rejects(saver.write(run, 27, true, false), /disk full/);
    assert.equal(writes.length, 4);
    assert.equal(aborted, 1);
});

test('runner emits resumable snapshots before inference, at progress and after cancellation', async () => {
    const controller = new AbortController();
    const saved = [];
    const model = precomputedModel({
        id: 'm',
        name: 'Model',
        version: '1',
        maps: { 1: 'map1', 2: 'map2' },
    });
    const run = await evaluateImages(
        manifest,
        async (path) =>
            file(path.startsWith('map') ? { width: 1, height: 1, values: [1] } : annotations),
        [model],
        controller.signal,
        () => controller.abort(),
        undefined,
        async (snapshot, count, force, final) => {
            saved.push([snapshot.rows.length, count, force, final]);
        },
    );
    assert.deepEqual(saved, [
        [0, 0, true, false],
        [1, 1, false, false],
        [1, 1, true, false],
        [1, 1, true, true],
    ]);
    assert.equal(run.status, 'cancelled');
});

test('compare independent reports only for the same manifest and protocol, with distinct configurations', async () => {
    const models = ['A', 'B', 'C'].map((id) =>
        precomputedModel({ id, name: id, version: '1', maps: { 1: 'map1', 2: 'map2' } }),
    );
    const read = async (path) =>
        file(path.startsWith('map') ? { width: 1, height: 1, values: [1] } : annotations);
    const reports = await Promise.all(
        models.map((model) => evaluateImages(manifest, read, [model], signal(), noop)),
    );
    const combined = combineReports(reports[0], reports[1]);
    assert.equal(combined.rows.length, 4);
    assert.equal(combined.plan, undefined);
    assert.equal(combined.comparison.sources.length, 2);
    const restored = parseEvaluationRun(JSON.stringify(combined));
    assert.deepEqual(restored, combined);
    const three = combineReports(restored, reports[2]);
    assert.equal(three.comparison.sources.length, 3);
    assert.equal(three.rows.length, 6);
    assert.throws(() => combineReports(three, reports[1]), /overlapping/);
    assert.throws(
        () => combineReports(reports[0], { ...reports[1], protocol: 'different' }),
        /same evaluation protocol/,
    );
    assert.throws(
        () =>
            combineReports(reports[0], {
                ...reports[1],
                plan: { ...reports[1].plan, dataset: { ...manifest, version: '2' } },
            }),
        /dataset manifest/,
    );
    assert.throws(
        () =>
            parseEvaluationRun(
                JSON.stringify({ ...combined, rows: [...combined.rows, combined.rows[0]] }),
            ),
        /duplicate/,
    );
    assert.throws(
        () =>
            parseEvaluationRun(
                JSON.stringify({ ...reports[0], plan: { dataset: {}, models: [] } }),
            ),
        /Invalid benchmark plan/,
    );
});

test('durable image job retries retain identity and committed comparisons', async () => {
    const { validateJobResume, assertCheckpointAdvance } = await import(
        '../../../app/src/evaluation/job-store.js'
    );
    const { executeEvaluation } = await import('../../../app/src/evaluation/operation.js');
    const models = [
        {
            name: 'First',
            key: 'first',
            async open() {
                return {
                    async predict() {
                        return { metrics: { nss: 2 }, latency: 5, backend: 'wasm' };
                    },
                    dispose() {},
                };
            },
        },
    ];
    const read = async (path) => (path.endsWith('.json') ? file(annotations) : new Blob(['image']));
    const abort = new AbortController();
    const partial = parseEvaluationRun(
        JSON.stringify(
            await evaluateImages(manifest, read, models, abort.signal, () => abort.abort()),
        ),
    );
    const job = {
        id: 'job-1',
        operation: 'images',
        status: 'interrupted',
        hasReport: true,
        done: 2,
        total: 2,
    };
    assert.deepEqual(validateJobResume(job, 'images', partial, structuredClone(partial)), {
        done: 1,
        total: 2,
    });
    assert.throws(
        () => validateJobResume({ ...job, status: 'running' }, 'images', partial, partial),
        /interrupt/,
    );
    assert.throws(() => validateJobResume(job, 'other', partial, partial), /cannot be resumed/);
    const changed = structuredClone(partial);
    changed.rows[0].metrics.nss = 99;
    assert.throws(() => validateJobResume(job, 'images', partial, changed), /checkpoint changed/);
    assert.throws(() => assertCheckpointAdvance(partial, changed), /committed comparisons/);
    assert.throws(
        () => assertCheckpointAdvance(partial, { ...partial, rows: [] }),
        /committed comparisons/,
    );
    let opened, finished, acquired;
    const resume = { id: job.id, report: partial };
    const jobs = {
        async begin(operation, request) {
            opened = request;
            assert.equal(operation, 'images');
            return {
                id: job.id,
                async progress() {},
                async checkpoint(report) {
                    assertCheckpointAdvance(partial, parseEvaluationRun(JSON.stringify(report)));
                },
                async finish(status, report) {
                    finished = status;
                    assertCheckpointAdvance(partial, parseEvaluationRun(JSON.stringify(report)));
                },
            };
        },
    };
    const operation = {
        id: 'images',
        execute: (_, context) =>
            evaluateImages(
                manifest,
                read,
                models,
                context.signal,
                context.progress,
                partial,
                context.checkpoint,
            ),
        report: (r) => r,
    };
    const complete = await executeEvaluation(operation, null, {
        signal: signal(),
        jobs,
        resume,
        onJob: (id) => {
            acquired = id;
        },
    });
    assert.equal(opened, resume);
    assert.equal(acquired, job.id);
    assert.equal(finished, 'complete');
    assert.equal(complete.rows.length, 2);
    assert.deepEqual(complete.rows[0], partial.rows[0]);
});
