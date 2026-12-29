// tests/integration/evaluation/training-reports.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseEvaluationRun } from '../../../app/src/evaluation/results.js';
import { trainingDashboard } from '../../../app/src/evaluation/run-reports.js';
import { trainingReport } from '../../../app/src/recipes/packages/lyrelabs.simulation/training-panels.js';
import {
    disposeRunScope,
    runSessions,
    startRunSession,
    updateRunView,
} from '../../../app/src/workspace/state/run-sessions.js';

test('training report preserves all raw episodes and independently labelled evaluation observations', async () => {
    const metrics = Array.from({ length: 10001 }, (_, i) => ({
        episode: i + 1,
        return: -i,
        steps: i + 2,
        meanSquaredTD: 0.1,
        transitions: i * 2,
        epsilon: 0.2,
        success: 0,
    }));
    const evaluations = [{ episode: 100, return: 3, success: 1, steps: 4 }];
    const asset = trainingReport(
        metrics,
        evaluations,
        'grid-world',
        'scenario',
        '2026-01-01T00:00:00.000Z',
    );
    const report = parseEvaluationRun(await asset.value.blob.text());
    assert.equal(report.rows.length, 10002);
    assert.equal(report.rows[10000].metrics.trainingReturn, -10000);
    assert.equal(report.rows[10001].metrics.greedySuccess, 1);
    const combined = trainingDashboard([
        { id: 'first', title: 'First', report },
        { id: 'second', title: 'Second', report },
    ]);
    const parsed = parseEvaluationRun(JSON.stringify(combined));
    assert.equal(parsed.rows.length, 20004);
    assert.equal(new Set(parsed.rows.map((row) => row.modelKey)).size, 4);
    assert.equal(parsed.dashboard.charts[0].type, 'sequence');
    assert.equal(parsed.dashboard.workspace.showPaired, false);
    assert.throws(
        () =>
            trainingDashboard([
                { id: 'first', title: 'First', report },
                {
                    id: 'second',
                    title: 'Second',
                    report: { ...report, dataset: 'another-environment' },
                },
            ]),
        /same telemetry protocol and environment/,
    );
});

test('run and node views retain independent pane composition', () => {
    const scope = { userId: null, projectId: null };
    const id = startRunSession({ scope, title: 'Test', controller: new AbortController() });
    try {
        const custom = { id: 'plot', source: 'train:learning', trace: 0, kind: 'line', window: 10 };
        updateRunView(id, '', { hidden: [], added: [], plots: [custom] });
        updateRunView(id, 'train', {
            hidden: ['train:loss'],
            added: [],
            plots: [],
            grid: { order: [], heights: [], rows: [240] },
        });
        updateRunView(id, '', (previous) => ({
            ...previous,
            grid: { order: [], heights: [], rows: [360] },
        }));
        const run = runSessions.snapshot.sessions.find((value) => value.id === id);
        assert.deepEqual(run.views[''].plots, [custom]);
        assert.equal(run.views[''].grid.rows[0], 360);
        assert.equal(run.views.train.grid.rows[0], 240);
    } finally {
        disposeRunScope(scope);
    }
});
