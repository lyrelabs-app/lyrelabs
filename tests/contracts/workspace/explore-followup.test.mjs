// tests/contracts/workspace/explore-followup.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { sequenceBins, sequenceBinWidth } from '../../../app/src/domains/genomics/coordinates.js';
import {
    beginSampleOpening,
    flowSampleView,
    sampleOpening,
    sampleOpeningView,
} from '../../../app/src/flows/sample.js';
import { controlPollInterval } from '../../../app/src/streaming/input-controls.js';
import { StreamScheduler } from '../../../app/src/streaming/scheduler.js';
import {
    bindProjectedNavigation,
    projectedCamera,
} from '../../../app/src/viewers/renderers/projected-navigation.js';

test('reference-aligned genomic bins retain identical stored values and centers when panned', () => {
    const sequence = 'AAACCGGTNNNNACGTGCGTNN'.repeat(40);
    for (const span of [15, 40, 150, 400]) {
        const width = sequenceBinWidth(span, 20);
        assert.ok(Number.isInteger(Math.log2(width)));
        const first = [...sequenceBins(sequence, 13.3, 13.3 + span, width, true)];
        const next = [...sequenceBins(sequence, 17.7, 17.7 + span, width, true)];
        const common = next.filter((bin) => first.some((old) => old.from === bin.from));
        assert.ok(common.length > 0);
        for (const bin of common)
            assert.deepEqual(
                bin,
                first.find((old) => old.from === bin.from),
            );
    }
    const bins = [...sequenceBins('ACGTNNNNGCA', 0, 11, 4)];
    assert.deepEqual(
        bins.map(({ from, to, gc }) => [from, to, gc]),
        [
            [0, 4, 0.5],
            [4, 8, null],
            [8, 11, 2 / 3],
        ],
    );
    assert.equal(
        bins.reduce(
            (n, bin) => n + Object.values(bin.counts).reduce((sum, count) => sum + count, 0),
            0,
        ),
        11,
    );
    assert.throws(() => [...sequenceBins('ACGT', 0, 4, 0)], /Invalid sequence bin/);
});

test('source opening is scoped and overlapping pending operations do not mutate the source selection', () => {
    const a = { userId: 'a', projectId: 'first' },
        b = { userId: 'a', projectId: 'second' };
    const before = flowSampleView.snapshot;
    const first = beginSampleOpening(a),
        second = beginSampleOpening(a),
        other = beginSampleOpening(b);
    try {
        assert.equal(sampleOpening(a), true);
        assert.equal(sampleOpening(b), true);
        assert.equal(sampleOpening({ ...a, userId: 'different' }), false);
        assert.equal(flowSampleView.snapshot, before);
        first();
        assert.equal(sampleOpening(a), true);
        second();
        assert.equal(sampleOpening(a), false);
        const done = sampleOpeningView.snapshot;
        second();
        assert.equal(sampleOpeningView.snapshot, done);
        assert.equal(sampleOpening(b), true);
    } finally {
        first();
        second();
        other();
    }
    assert.equal(sampleOpening(b), false);
});

test('control poll margin reduces whole-poll cadence misses without weakening the scheduler', async () => {
    assert.equal(controlPollInterval(32), 17);
    assert.equal(controlPollInterval(20), 11);
    assert.equal(controlPollInterval(16), 9);
    assert.equal(controlPollInterval(100), 51);
    assert.equal(controlPollInterval(8), 16);
    assert.equal(controlPollInterval(1000), 100);
    async function simulate(period) {
        const times = [];
        const scheduler = new StreamScheduler(
            32,
            async (_value, time) => {
                times.push(time);
            },
            assert.fail,
        );
        for (let index = 0; index < 9; index++) {
            scheduler.offer(null, index * (period - 0.1));
            await new Promise((resolve) => setImmediate(resolve));
        }
        scheduler.stop();
        return times;
    }
    const original = await simulate(16),
        improved = await simulate(controlPollInterval(32));
    assert.equal(original.length, 3);
    assert.equal(improved.length, 5);
    assert.ok(improved.slice(1).every((time, i) => time - improved[i] >= 32));
});

test('run history pager has a dedicated horizontal layout and pending source hides the empty picker', () => {
    const page = readFileSync('src/components/workspace/ExplorePage.tsx', 'utf8');
    const viewer = readFileSync('src/components/workspace/Viewer.tsx', 'utf8');
    const css = readFileSync('src/styles/components/viewer.css', 'utf8');
    assert.match(page, /className="explore-run-pagination"/);
    assert.match(css, /\.explore-run-pagination\s*\{\s*display: flex;/);
    assert.match(viewer, /!renderer && !name && !loading && empty/);
    assert.match(viewer, /<output\s+className=\{`explore-source-loading/);
});

test('horizontal wheel and shift-wheel pan without altering camera scale', () => {
    const canvas = new EventTarget();
    canvas.getBoundingClientRect = () => ({ width: 400, height: 200, left: 0, top: 0 });
    const camera = projectedCamera(0.01, 0.01, false);
    camera.set(0.2, 0, 0.4, 1);
    let changes = 0;
    const dispose = bindProjectedNavigation(canvas, camera, () => {
        changes++;
    });
    const wheel = (fields) =>
        canvas.dispatchEvent(
            Object.assign(new Event('wheel', { cancelable: true }), {
                deltaX: 0,
                deltaY: 0,
                deltaMode: 0,
                clientX: 200,
                clientY: 100,
                ...fields,
            }),
        );
    assert.equal(wheel({ deltaX: 100 }), false);
    assert.equal(camera.bounds()[2], 0.4);
    assert.ok(Math.abs(camera.bounds()[0] - 0.3) < 1e-10);
    wheel({ deltaY: -2, shiftKey: true, deltaMode: 1 });
    assert.equal(camera.bounds()[2], 0.4);
    assert.ok(Math.abs(camera.bounds()[0] - 0.268) < 1e-10);
    wheel({ deltaY: -20 });
    assert.ok(Math.abs(camera.bounds()[2] - 0.32) < 1e-10);
    assert.equal(wheel({ deltaY: 10, ctrlKey: true }), true);
    assert.equal(wheel({}), true);
    assert.equal(changes, 3);
    dispose();
    assert.equal(wheel({ deltaX: 100 }), true);
});
