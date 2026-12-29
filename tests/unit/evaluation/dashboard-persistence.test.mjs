// tests/unit/evaluation/dashboard-persistence.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultChart, MAX_DASHBOARD_CHARTS } from '../../../app/src/evaluation/dashboard.js';
import { metricIds, parseEvaluationRun, resultCSV } from '../../../app/src/evaluation/results.js';

const report = {
    schema: 1,
    protocol: 'fixture',
    dataset: 'Fixture',
    startedAt: '2026-01-01T00:00:00Z',
    status: 'complete',
    rows: [
        {
            sample: 'a',
            reference: 'human',
            model: 'A',
            modelKey: 'a',
            metrics: { nss: 1, cc: 0.5 },
        },
    ],
    errors: [],
};
const layout = {
    schema: 1,
    aggregation: 'comparison',
    summaryLayout: 'list',
    charts: [
        {
            ...defaultChart('cc'),
            type: 'box',
            title: 'CC comparison',
            width: 1080,
            color: '#abcdef',
            fontSize: 14,
            transparent: true,
            labels: false,
        },
        defaultChart('nss'),
    ],
};

test('report dashboard round trips without affecting scientific data or chart order', () => {
    assert.deepEqual(parseEvaluationRun(JSON.stringify(report)), report);
    const restored = parseEvaluationRun(JSON.stringify({ ...report, dashboard: layout }));
    assert.deepEqual(restored.dashboard, layout);
    assert.deepEqual(restored.rows, report.rows);
    assert.deepEqual(
        parseEvaluationRun(JSON.stringify({ ...report, dashboard: { ...layout, charts: [] } }))
            .dashboard.charts,
        [],
    );
});

test('invalid chart settings and oversized layouts are rejected on report import', () => {
    const parse = (dashboard) => parseEvaluationRun(JSON.stringify({ ...report, dashboard }));
    for (const patch of [
        { metric: 'sim' },
        { color: 'url(https://example.invalid)' },
        { width: 100000 },
        { fontSize: 100 },
        { type: 'other' },
        { title: 'x'.repeat(161) },
        { grid: 1 },
    ]) {
        assert.throws(
            () => parse({ ...layout, charts: [{ ...layout.charts[0], ...patch }] }),
            /Invalid chart settings/,
        );
    }
    assert.throws(
        () =>
            parse({ ...layout, charts: Array(MAX_DASHBOARD_CHARTS + 1).fill(defaultChart('cc')) }),
        /Invalid dashboard settings/,
    );
    assert.throws(() => parse({ ...layout, aggregation: 'invalid' }), /Invalid dashboard settings/);
});

test('reference MultiMatch metrics are distinct and exportable', () => {
    const metrics = {
        multimatchShape: 0.9,
        multimatchDirection: 0.8,
        multimatchLength: 0.7,
        multimatchPosition: 0.6,
        multimatchDuration: null,
    };
    const restored = parseEvaluationRun(
        JSON.stringify({
            ...report,
            protocol: 'multimatch-gaze-0.1.3-ungrouped-1600x900',
            rows: [{ ...report.rows[0], metrics }],
        }),
    );
    assert.deepEqual(metricIds(restored.rows), Object.keys(metrics));
    assert.match(resultCSV(restored.rows), /MultiMatch direction \(reference\)/);
    assert.ok(!metricIds(restored.rows).includes('vectorShape'));
});

test('interactive chart dimensions round trip and reject invalid values', () => {
    const dashboard = {
        ...layout,
        charts: [
            { ...defaultChart('cc'), span: 2, height: 520, themeColor: false },
            { ...defaultChart('nss'), span: 1, height: 280 },
        ],
    };
    const restored = parseEvaluationRun(JSON.stringify({ ...report, dashboard }));
    assert.deepEqual(restored.dashboard, dashboard);
    for (const patch of [
        { span: 0 },
        { span: 3 },
        { height: 279 },
        { height: 901 },
        { height: 350.5 },
        { height: '360' },
    ]) {
        assert.throws(
            () =>
                parseEvaluationRun(
                    JSON.stringify({
                        ...report,
                        dashboard: { ...dashboard, charts: [{ ...dashboard.charts[0], ...patch }] },
                    }),
                ),
            /Invalid chart dimensions/,
        );
    }
});
