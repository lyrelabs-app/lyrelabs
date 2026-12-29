// tests/integration/evaluation/human-consistency.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseEvaluationRun } from '../../../app/src/evaluation/results.js';
import {
    evaluateReading,
    readReadingDataset,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/reading-benchmark.js';
import {
    evaluateScanpaths,
    readScanpathDataset,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/scanpath-benchmark.js';

const manifest = (samples) => ({
    schema: 1,
    name: 'Agreement fixture',
    version: '1',
    split: 'test',
    models: [],
    humanConsistency: true,
    samples,
});
const reader = (files) => async (path) => {
    if (!Object.hasOwn(files, path)) throw Error(`Missing ${path}`);
    return new Blob([JSON.stringify(files[path])]);
};
const signal = () => new AbortController().signal;
const fix = (x) => [{ x, y: 0.5, duration: 100 }];

function scanFixture() {
    const samples = ['a', 'b', 'c'].map((reference) => ({ id: 'one', reference }));
    return { 'scanpaths.json': manifest(samples), a: fix(0), b: fix(0.25), c: fix(1) };
}

test('leave-one-out scanpath agreement excludes self and reports one row per reference', async () => {
    const files = scanFixture(),
        read = reader(files);
    const dataset = await readScanpathDataset(read);
    assert.equal(dataset.models.length, 1);
    const progress = [];
    const run = await evaluateScanpaths(dataset, read, signal(), (done, total) =>
        progress.push([done, total]),
    );
    assert.ok(
        run.rows.every(
            (row, i) => Math.abs(row.metrics.dtw - [0.625, 0.5, 0.875][i] / Math.SQRT2) < 1e-12,
        ),
    );
    assert.ok(run.rows.every((row) => row.details.peers === 2 && row.details.peerCounts.dtw === 2));
    assert.deepEqual(progress.at(-1), [3, 3]);
    assert.deepEqual(parseEvaluationRun(JSON.stringify(run)).rows, run.rows);
});

test('reading agreement compares only readers of the same passage and preserves missing timing', async () => {
    const samples = ['a', 'b', 'c', 'd'].map((reference, i) => ({
        id: i < 2 ? 'one' : 'two',
        reference,
        words: ['a', 'b'],
    }));
    const read = reader({
        'reading.json': manifest(samples),
        a: [{ wordIndex: 0, duration: 100 }],
        b: [{ wordIndex: 0, duration: 300 }],
        c: [{ wordIndex: 1 }],
        d: [{ wordIndex: 1, duration: 100 }],
    });
    const run = await evaluateReading(await readReadingDataset(read), read, signal(), () => {});
    assert.deepEqual(
        run.rows.map((row) => row.metrics.readingTotal),
        [200, 200, null, null],
    );
    assert.deepEqual(
        run.rows.map((row) => row.details.peerCounts.readingTotal),
        [1, 1, 0, 0],
    );
    assert.ok(run.rows.every((row) => row.metrics.readingOmissionError === 0));
});

test('invalid references fail agreement for the full group, and cancellation stays cooperative', async () => {
    const files = scanFixture();
    delete files.b;
    let read = reader(files);
    let run = await evaluateScanpaths(await readScanpathDataset(read), read, signal(), () => {});
    assert.equal(run.status, 'failed');
    assert.equal(run.rows.length, 0);
    assert.match(run.errors[0], /Missing b/);
    files.b = fix(0.25);
    read = reader(files);
    const abort = new AbortController();
    run = await evaluateScanpaths(await readScanpathDataset(read), read, abort.signal, () =>
        abort.abort(),
    );
    assert.equal(run.status, 'cancelled');
    assert.equal(run.rows.length, 1);
});

test('manifest opt-in rejects singleton groups, invalid flags and teacher-forced mode', async () => {
    const files = scanFixture(),
        read = reader(files);
    files['scanpaths.json'].humanConsistency = 'yes';
    await assert.rejects(readScanpathDataset(read), /must be a boolean/);
    files['scanpaths.json'].humanConsistency = true;
    files['scanpaths.json'].samples[2].id = 'isolated';
    await assert.rejects(readScanpathDataset(read), /2–128 references/);
    files['scanpaths.json'].samples[2].id = 'one';
    files['scanpaths.json'].protocol = { mode: 'teacher-forced', horizon: 2 };
    await assert.rejects(readScanpathDataset(read), /Teacher-forced/);
});
