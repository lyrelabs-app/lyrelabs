// tests/unit/evaluation/metric-reference.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    GRID_SIZE,
    saliencyMetrics,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/saliency.js';
import { scanpathMetrics } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/scanpath.js';

function align(a, b, substitution, gap, maximize) {
    if (!a.length || !b.length) return (a.length + b.length) * gap;
    const candidates = [
        gap + align(a.slice(1), b, substitution, gap, maximize),
        gap + align(a, b.slice(1), substitution, gap, maximize),
        substitution(a[0], b[0]) + align(a.slice(1), b.slice(1), substitution, gap, maximize),
    ];
    return maximize ? Math.max(...candidates) : Math.min(...candidates);
}

const close = (actual, expected) =>
    assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
const point = (cell, duration = 50) => ({
    x: ((cell % 12) + 0.5) / 12,
    y: (Math.floor(cell / 12) + 0.5) / 8,
    duration,
});

test('local grid and timed alignment agree with exhaustive small-sequence oracle', () => {
    const paths = [[0], [1], [95], [0, 1], [1, 0], [0, 95], [0, 1, 13], [13, 1, 0]];
    const similarity = (a, b) =>
        1 -
        Math.hypot(((a % 12) - (b % 12)) / 11, (Math.floor(a / 12) - Math.floor(b / 12)) / 7) /
            Math.SQRT2;
    for (const a of paths) {
        for (const b of paths) {
            const scores = scanpathMetrics(
                a.map((cell) => point(cell)),
                b.map((cell) => point(cell)),
            );
            close(
                scores.gridEdit,
                1 - align(a, b, (x, y) => Number(x !== y), 1, false) / Math.max(a.length, b.length),
            );
            close(
                scores.timedGrid,
                align(a, b, similarity, 0, true) / Math.max(a.length, b.length),
            );
        }
    }
    close(
        scanpathMetrics([point(0, 100), point(1)], [point(0), point(1, 100)]).timedGrid,
        align([0, 0, 1], [0, 1, 1], similarity, 0, true) / 3,
    );
});

test('single-saccade multidimensional scores match analytical geometry', () => {
    const a = [
        { x: 0, y: 0, duration: 100 },
        { x: 1, y: 0, duration: 200 },
    ];
    const b = [
        { x: 0, y: 0.5, duration: 200 },
        { x: 0, y: 1, duration: 200 },
    ];
    const scores = scanpathMetrics(a, b);
    close(scores.vectorShape, 1 - Math.sqrt(1.25) / (2 * Math.SQRT2));
    close(scores.vectorDirection, 0.5);
    close(scores.vectorLength, 1 - 0.5 / Math.SQRT2);
    close(scores.vectorPosition, 1 - 0.5 / Math.SQRT2);
    close(scores.vectorDuration, 0.5);
});

test('local pixel AUC and NSS match direct pairwise scoring with tied ranks', () => {
    const size = GRID_SIZE;
    const map = Float64Array.from({ length: size ** 2 }, (_, i) => i % 4);
    const positives = [0, 1, 3];
    const fixations = [...positives, 3].map((i) => ({ x: (i + 0.5) / size, y: 0.5 / size }));
    const negatives = [...map].filter((_, i) => !positives.includes(i));
    const wins = positives.reduce(
        (sum, i) =>
            sum +
            negatives.reduce(
                (count, value) => count + (map[i] > value ? 1 : map[i] === value ? 0.5 : 0),
                0,
            ),
        0,
    );
    const scores = saliencyMetrics(map, size, size, { fixations });
    close(scores.auc, wins / (positives.length * negatives.length));
    close(scores.nss, (7 / 4 - 1.5) / Math.sqrt(1.25));
    const identity = saliencyMetrics(map, size, size, {
        fixations,
        density: { width: size, height: size, values: map },
    });
    close(identity.cc, 1);
    close(identity.sim, 1);
    close(identity.kl, 0);
});
