// tests/unit/evaluation/dashboard-grid.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultChart, parseDashboard } from '../../../app/src/evaluation/dashboard.js';
import { cardRows, placeCharts } from '../../../app/src/evaluation/dashboard-grid.js';
import { pairedPlotPoints } from '../../../app/src/evaluation/paired-plot.js';
import {
    bestScores,
    scoreDirection,
    valueMatcher,
} from '../../../app/src/evaluation/table-view.js';

test('grid fills holes below shorter charts and respects explicit drops', () => {
    const charts = [900, 280, 280, 280].map((height, id) => ({
        id,
        settings: { ...defaultChart('nss'), height },
    }));
    const grid = placeCharts(charts);
    assert.equal(grid[2].column, 1);
    assert.equal(grid[2].row, cardRows(280));
    charts[3].settings.position = { column: 1, row: cardRows(280) };
    const moved = placeCharts(charts, 3);
    assert.deepEqual([moved[3].column, moved[3].row], [1, cardRows(280)]);
    for (const a of moved)
        for (const b of moved)
            if (a.id !== b.id)
                assert.ok(
                    a.column + a.columns <= b.column ||
                        b.column + b.columns <= a.column ||
                        a.row + a.rows <= b.row ||
                        b.row + b.rows <= a.row,
                );
});
test('position and extended chart settings survive round trip', () => {
    const chart = {
        ...defaultChart('nss'),
        type: 'violin',
        position: { column: 1, row: 32 },
        models: ['m1'],
        orientation: 'vertical',
        bins: 30,
        legend: true,
        errorBars: true,
        opacity: 0.5,
        markerSize: 9,
        order: 'ascending',
        axisTitle: 'Score',
    };
    const settings = { schema: 1, aggregation: 'sample', summaryLayout: 'matrix', charts: [chart] };
    assert.deepEqual(parseDashboard(settings, ['nss']), settings);
    assert.throws(
        () =>
            parseDashboard(
                { ...settings, charts: [{ ...chart, position: { column: 0, row: -1 } }] },
                ['nss'],
            ),
        /position/,
    );
});
test('best scores use all rows and rank errors in the correct direction', () => {
    const all = Array.from({ length: 40 }, (_, i) => ({ nss: i, kl: 40 - i, readingSkip: 0.5 }));
    const best = bestScores(
        all,
        ['nss', 'kl', 'readingSkip'].map((id) => ({ id, direction: scoreDirection(id) })),
        (row, id) => row[id],
    );
    assert.equal(best.get('nss'), 39);
    assert.equal(best.get('kl'), 1);
    assert.equal(best.has('readingSkip'), false);
});
test('search handles regular expressions, numeric and missing-value constraints', () => {
    assert.equal(valueMatcher('regex', '^model [a-z]$', false)('MODEL A'), true);
    assert.equal(valueMatcher('exact', 'a', true)('A'), false);
    assert.equal(valueMatcher('gte', '2', false)(2), true);
    assert.equal(valueMatcher('gte', '2', false)('3'), false);
    assert.equal(valueMatcher('missing', '', false)(null), true);
    assert.throws(() => valueMatcher('regex', '[', false));
});

test('two-metric scatter requires a distinct valid Y metric', () => {
    const dashboard = {
        schema: 1,
        aggregation: 'sample',
        summaryLayout: 'matrix',
        charts: [{ ...defaultChart('nss'), type: 'scatter', secondaryMetric: 'cc' }],
    };
    assert.deepEqual(parseDashboard(dashboard, ['nss', 'cc']), dashboard);
    assert.throws(() => parseDashboard(dashboard, ['nss']), /secondary metric/);
});

test('scatter pairs identical source rows before stimulus aggregation', () => {
    const row = {
        sample: 'frame',
        group: 'video',
        reference: 'human',
        model: 'Model',
        modelKey: 'm',
    };
    const rows = [
        { ...row, metrics: { nss: 2, cc: 0.5 } },
        { ...row, metrics: { nss: 4, cc: 0.7 } },
        { ...row, metrics: { nss: 100, cc: null } },
        { ...row, metrics: { nss: null, cc: 0.9 } },
    ];
    const points = pairedPlotPoints(rows, 'nss', 'cc', 'sample');
    assert.equal(points.length, 1);
    assert.equal(points[0].x, 3);
    assert.equal(points[0].y, 0.6);
    assert.equal(pairedPlotPoints(rows, 'nss', 'cc', 'comparison').length, 2);
});

test('fractional panel widths preserve non-overlapping placement and round trip', () => {
    const charts = [
        { id: 1, settings: { ...defaultChart('nss'), span: 0.75, fitContent: false } },
        { id: 2, settings: { ...defaultChart('nss'), span: 1.25 } },
    ];
    const grid = placeCharts(charts);
    assert.equal(grid[1].column, 0.75);
    assert.equal(grid[1].row, 0);
    const dashboard = {
        schema: 1,
        aggregation: 'sample',
        summaryLayout: 'matrix',
        charts: charts.map((c) => c.settings),
    };
    assert.deepEqual(parseDashboard(dashboard, ['nss']), dashboard);
});

test('three equal-width charts fit on one row and preserve legacy quarter widths', () => {
    const charts = [1, 2, 3].map((id) => ({
        id,
        settings: { ...defaultChart('nss'), span: 2 / 3 },
    }));
    const grid = placeCharts(charts);
    assert.deepEqual(
        grid.map(({ column, row }) => [column, row]),
        [
            [0, 0],
            [2 / 3, 0],
            [4 / 3, 0],
        ],
    );
    const dashboard = {
        schema: 1,
        aggregation: 'sample',
        summaryLayout: 'matrix',
        charts: charts.map(({ settings }, index) => ({
            ...settings,
            position: { column: grid[index].column, row: grid[index].row },
        })),
    };
    assert.deepEqual(parseDashboard(dashboard, ['nss']), dashboard);
    assert.throws(
        () =>
            parseDashboard({ ...dashboard, charts: [{ ...charts[0].settings, span: 0.6 }] }, [
                'nss',
            ]),
        /dimensions/,
    );
});
