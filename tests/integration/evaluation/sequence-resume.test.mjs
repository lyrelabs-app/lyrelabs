// tests/integration/evaluation/sequence-resume.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    assertCheckpointAdvance,
    validateJobResume,
} from '../../../app/src/evaluation/job-store.js';
import { executeEvaluation } from '../../../app/src/evaluation/operation.js';
import { parseEvaluationRun } from '../../../app/src/evaluation/results.js';
import { evaluateReading } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/reading-benchmark.js';
import { evaluateScanpaths } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/scanpath-benchmark.js';

const signal = () => new AbortController().signal;
const file = (value) => new Blob([JSON.stringify(value)]);
const noop = () => {};
const points = [
    { x: 0.2, y: 0.3, duration: 100 },
    { x: 0.6, y: 0.4, duration: 120 },
];
const words = [
    { wordIndex: 0, duration: 100 },
    { wordIndex: 1, duration: 120 },
];
const references = ['one', 'two'];
const scan = {
    name: 'Scanpath',
    version: '1',
    split: 'test',
    models: [],
    samples: references.map((reference) => ({
        id: 'scene',
        reference,
        image: 'image.jpg',
        predictions: {},
    })),
};
const reading = {
    name: 'Reading',
    version: '1',
    split: 'test',
    models: [],
    samples: references.map((reference) => ({
        id: 'passage',
        reference,
        words: ['one', 'two'],
        predictions: {},
    })),
};
const roundtrip = (report) => parseEvaluationRun(JSON.stringify(report));

test('scanpath retry keeps one exact generated path for all observers, and never rereads completed references', async () => {
    let predictions = 0,
        disposed = 0;
    const reads = [];
    const model = {
        name: 'Installed',
        key: 'installed-key',
        async open() {
            return {
                async predict() {
                    predictions++;
                    return { path: points, backend: 'wasm' };
                },
                dispose() {
                    disposed++;
                },
            };
        },
    };
    const read = async (name) => {
        reads.push(name);
        return file(points);
    };
    const abort = new AbortController();
    const partial = roundtrip(
        await evaluateScanpaths(scan, read, abort.signal, () => abort.abort(), [model]),
    );
    assert.equal(partial.rows.length, 1);
    assert.equal(partial.status, 'cancelled');
    assert.equal(partial.sequenceTotal, 2);
    assert.equal(predictions, 1);
    reads.length = 0;
    const resumed = await evaluateScanpaths(scan, read, signal(), noop, [model], partial);
    assert.equal(resumed.rows.length, 2);
    assert.equal(resumed.startedAt, partial.startedAt);
    assert.deepEqual(resumed.rows[0], partial.rows[0]);
    assert.deepEqual(reads, ['two']);
    assert.equal(predictions, 1);
    assert.equal(disposed, 2);
    assert.deepEqual(resumed.rows[0].metrics, resumed.rows[1].metrics);
    assertCheckpointAdvance(partial, roundtrip(resumed));
    await assert.rejects(
        evaluateScanpaths({ ...scan, version: '2' }, read, signal(), noop, [model], partial),
        /original sequence/,
    );
    await assert.rejects(
        evaluateScanpaths(scan, read, signal(), noop, [model], {
            ...partial,
            rows: [{ ...partial.rows[0], modelKey: '["wrong","wasm"]' }],
        }),
        /model configuration/,
    );
    await assert.rejects(
        evaluateScanpaths(scan, read, signal(), noop, [model], {
            ...partial,
            rows: [{ ...partial.rows[0], details: undefined }],
        }),
        /retained scanpath/,
    );
});

test('reading retry retains generated sequence and uses existing durable evaluation job identity', async () => {
    let predicts = 0;
    const reads = [];
    const model = {
        name: 'Reader',
        key: 'reader',
        async predict() {
            predicts++;
            return words;
        },
    };
    const read = async (name) => {
        reads.push(name);
        return file(words);
    };
    const abort = new AbortController();
    const partial = roundtrip(
        await evaluateReading(reading, read, abort.signal, () => abort.abort(), model),
    );
    const saved = {
        id: 'reading-job',
        operation: 'sequence',
        status: 'interrupted',
        hasReport: true,
    };
    assert.deepEqual(validateJobResume(saved, 'sequence', partial, structuredClone(partial)), {
        done: 1,
        total: 2,
    });
    const checkpoints = [];
    let finalized;
    const jobs = {
        async begin(operation, resume) {
            assert.equal(operation, 'sequence');
            assert.equal(resume.id, saved.id);
            return {
                id: saved.id,
                async progress() {},
                async checkpoint(report) {
                    const snapshot = roundtrip({ ...report, status: 'cancelled' });
                    assertCheckpointAdvance(partial, snapshot);
                    checkpoints.push(snapshot);
                },
                async finish(status, report) {
                    finalized = roundtrip(report);
                    assert.equal(status, 'complete');
                },
            };
        },
    };
    reads.length = 0;
    const result = await executeEvaluation(
        {
            id: 'sequence',
            execute: (_input, context) =>
                evaluateReading(
                    reading,
                    read,
                    context.signal,
                    context.progress,
                    model,
                    partial,
                    context.checkpoint,
                ),
            report: (report) => report,
        },
        null,
        { signal: signal(), jobs, resume: { id: saved.id, report: partial } },
    );
    assert.equal(predicts, 1);
    assert.deepEqual(reads, ['two']);
    assert.equal(result.rows.length, 2);
    assert.deepEqual(result.rows[0], partial.rows[0]);
    assert.deepEqual(finalized, result);
    assert.ok(checkpoints.length);
    assert.throws(
        () => roundtrip({ ...result, rows: [result.rows[0], result.rows[0]] }),
        /duplicate sequence/,
    );
    assert.throws(
        () =>
            assertCheckpointAdvance(partial, {
                ...result,
                rows: [{ ...partial.rows[0], reference: 'changed' }],
            }),
        /committed comparisons/,
    );
    await assert.rejects(
        evaluateReading(reading, read, signal(), noop, { ...model, key: 'changed' }, partial),
        /original sequence/,
    );
});

test('external sequence failures retry only missing comparisons and retain previous results', async () => {
    const dataset = {
        ...reading,
        models: [{ id: 'external', name: 'External', version: '1' }],
        samples: reading.samples.map((s) => ({
            ...s,
            predictions: { external: `${s.reference}-prediction` },
        })),
    };
    let failed = true;
    const reads = [];
    const read = async (name) => {
        reads.push(name);
        if (failed && name === 'two-prediction') throw Error('missing');
        return file(words);
    };
    const partial = roundtrip(await evaluateReading(dataset, read, signal(), noop));
    assert.equal(partial.rows.length, 1);
    assert.equal(partial.errors.length, 1);
    failed = false;
    reads.length = 0;
    const resumed = await evaluateReading(dataset, read, signal(), noop, undefined, partial);
    assert.equal(resumed.errors.length, 0);
    assert.deepEqual(reads, ['two', 'two-prediction']);
    assert.equal(resumed.rows.length, 2);
    assertCheckpointAdvance(partial, roundtrip(resumed));
});
