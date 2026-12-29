// tests/integration/flows/flow-explore-preview.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { installedDataRegistry } from '../../../app/src/data/catalogue.js';
import {
    isGraphFigure,
    signalFigure,
    tableFigure,
    trajectoryFigure,
} from '../../../app/src/domains/graphs/figure.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { addNode, connect, newFlow } from '../../../app/src/flows/graph.js';
import { installedViewerRegistry } from '../../../app/src/viewers/catalogue.js';
import { viewportRegistry } from '../../../app/src/viewers/viewport.js';

const registry = createNodeRegistry();
function tableFlow() {
    let flow = newFlow('Inspect a graph pipeline');
    for (const [type, x] of [
        ['input.sample', 0],
        ['tabular.read', 300],
        ['tabular.plot', 600],
    ])
        flow = addNode(flow, registry, type, 1, x, 0);
    const [input, read, plot] = flow.nodes;
    flow = connect(flow, registry, { from: input.id, out: 'asset', to: read.id, in: 'asset' });
    flow = connect(flow, registry, { from: read.id, out: 'table', to: plot.id, in: 'table' });
    return flow;
}
test('every executed node publishes its validated output to the exploration observer in order', async () => {
    const sample = {
        name: 'signals.csv',
        mime: 'text/csv',
        blob: new Blob(['time,value,other\n0,2,3\n1,5,7\n2,6,11']),
    };
    const steps = [];
    const flow = tableFlow();
    const run = await executeFlow(
        flow,
        registry,
        new AbortController().signal,
        { inputs: { sample: { type: 'asset', value: sample } } },
        (node, outputs) => steps.push([node, outputs]),
    );
    assert.deepEqual(
        steps.map((step) => step[0]),
        flow.nodes.map((node) => node.id),
    );
    assert.equal(steps[0][1].asset.value, sample);
    assert.deepEqual(steps[1][1].table.value.rows, [
        ['0', '2', '3'],
        ['1', '5', '7'],
        ['2', '6', '11'],
    ]);
    assert.deepEqual(steps[2][1].figure.value.traces[0].y, [2, 5, 6]);
    assert.deepEqual(
        [...run.outputs.keys()],
        steps.map((step) => step[0]),
    );
    assert.equal(run.outputs.get(flow.nodes[2].id).figure.type, 'plotly.figure');
    assert.ok(installedDataRegistry().get('plotly.figure').preview);
});
test('presentation observer errors cannot modify completed scientific execution', async () => {
    const flow = tableFlow();
    const sample = {
        name: 'small.csv',
        mime: 'text/csv',
        blob: new Blob(['time,value\n0,2\n1,3']),
    };
    let notified = 0;
    const result = await executeFlow(
        flow,
        registry,
        new AbortController().signal,
        { inputs: { sample: { type: 'asset', value: sample } } },
        () => {
            notified++;
            throw Error('unmounted preview');
        },
    );
    assert.equal(notified, 3);
    assert.equal(result.outputs.get(flow.nodes[2].id).figure.value.traces[0].y[1], 3);
});
test('Plotly figure contract is bounded, numeric and data-only', () => {
    const data = {
        columns: ['time', 'value'],
        rows: [
            ['0', '1'],
            ['1', '2'],
        ],
    };
    assert.equal(isGraphFigure(tableFigure(data, 'auto', 'auto', 'line')), true);
    assert.equal(isGraphFigure(tableFigure(data, 'time', 'value', 'scatter')), true);
    assert.equal(
        isGraphFigure({
            ...tableFigure(data, 'time', 'value', 'line'),
            title: '<script>alert(1)</script>',
        }),
        false,
    );
    assert.equal(
        isGraphFigure({ traces: [{ kind: 'line', name: 'x', x: [0], y: [Infinity] }] }),
        false,
    );
    assert.equal(
        isGraphFigure({
            traces: [{ kind: 'line', name: 'x', x: [0], y: [1], hovertemplate: '<img src=evil>' }],
        }),
        false,
    );
    assert.throws(() => tableFigure(data, 'time', 'time', 'line'), /distinct/);
    assert.equal(
        signalFigure({ time: [0, 1], channels: [{ name: 'ch', values: [3, 4] }] }).traces[0].y[1],
        4,
    );
    assert.equal(
        trajectoryFigure(
            { time: [0, 1], x: [0, 2], y: [1, 3], z: [0, 1], frame: 'world', unit: 'm' },
            'xy',
        ).traces[0].x[1],
        2,
    );
});
test('large scientific graph previews sample rendering without truncating the underlying evidence', () => {
    const time = Array.from({ length: 25001 }, (_, i) => i);
    const channels = [{ name: 'channel', values: time.map((i) => i * i) }];
    const source = { time, channels };
    const chart = signalFigure(source);
    assert.equal(source.time.length, 25001);
    assert.equal(chart.traces[0].x.length, 10000);
    assert.equal(chart.traces[0].x[0], 0);
    assert.equal(chart.traces[0].x.at(-1), 25000);
    assert.equal(chart.traces[0].y.at(-1), 25000 * 25000);
    assert.equal(isGraphFigure(chart), true);
    const graph = tableFigure(
        { columns: ['x', 'y'], rows: time.map((i) => [String(i), String(i * 2)]) },
        'x',
        'y',
        'line',
    );
    assert.equal(graph.traces[0].x.length, 10000);
    assert.equal(graph.traces[0].y.at(-1), 50000);
});
test('source viewports and registered graph reader are shared across Viewer and Flow', async () => {
    const urdf = {
        name: 'arm.urdf',
        mime: 'application/xml',
        blob: new Blob(['<robot name="arm"/>']),
    };
    const cloud = {
        name: 'points.xyz',
        mime: 'application/octet-stream',
        blob: new Blob(['0 0 0']),
    };
    assert.ok(
        viewportRegistry
            .list()
            .some((view) => view.id === 'robot.urdf' && view.autoForSource && view.supports(urdf)),
    );
    assert.ok(
        viewportRegistry
            .list()
            .some(
                (view) =>
                    view.id === 'spatial.points' && view.autoForSource && view.supports(cloud),
            ),
    );
    const source = {
        name: 'plot.plotly.json',
        mime: 'application/json',
        blob: new Blob([
            JSON.stringify(
                tableFigure(
                    {
                        columns: ['x', 'y'],
                        rows: [
                            ['0', '4'],
                            ['2', '6'],
                        ],
                    },
                    'x',
                    'y',
                    'bar',
                ),
            ),
        ]),
    };
    const view = installedViewerRegistry()
        .forSample(source)
        .find((view) => view.id === 'plotly');
    assert.ok(view);
    const output = await view.read(source, new AbortController().signal);
    assert.equal(output.type, 'plotly.figure');
    assert.deepEqual(output.value.traces[0].y, [4, 6]);
    assert.ok(
        installedViewerRegistry()
            .forSample({ ...source, name: 'plotly.figure.json' })
            .some((candidate) => candidate.id === 'plotly'),
    );
});

test('exploration node enlargement preserves editable graph coordinates and avoids common overlap', async () => {
    const { flowCanvasScale, screenToFlowDelta } = await import(
        '../../../app/src/flows/canvas-layout.js'
    );
    const standard = flowCanvasScale(false),
        explore = flowCanvasScale(true);
    assert.equal(standard.width, 180);
    assert.ok(210 * explore.x > explore.width);
    assert.ok(180 * explore.y > 280);
    assert.equal(screenToFlowDelta(160, explore.x), 100);
    assert.equal(screenToFlowDelta(220, explore.y), 100);
    assert.equal(screenToFlowDelta(100, standard.x), 100);
});

test('incremental preview callback publishes only completed nodes before downstream execution', async () => {
    const nodes = createNodeRegistry();
    const observations = [];
    let resume;
    const waiting = new Promise((resolve) => {
        resume = resolve;
    });
    nodes.register({
        id: 'preview.first',
        version: 1,
        name: 'First',
        category: 'Test',
        inputs: [],
        outputs: [{ id: 'number', type: 'number' }],
        defaults: {},
        validateSettings: () => true,
        execute: () => ({ number: { type: 'number', value: 3 } }),
    });
    nodes.register({
        id: 'preview.second',
        version: 1,
        name: 'Second',
        category: 'Test',
        inputs: [{ id: 'number', type: 'number' }],
        outputs: [{ id: 'number', type: 'number' }],
        defaults: {},
        validateSettings: () => true,
        execute: async (inputs) => {
            await waiting;
            return { number: { type: 'number', value: inputs.number.value + 1 } };
        },
    });
    let flow = addNode(
        addNode(newFlow(), nodes, 'preview.first', 1, 0, 0),
        nodes,
        'preview.second',
        1,
        210,
        0,
    );
    flow = connect(flow, nodes, {
        from: flow.nodes[0].id,
        out: 'number',
        to: flow.nodes[1].id,
        in: 'number',
    });
    const running = executeFlow(
        flow,
        nodes,
        new AbortController().signal,
        { inputs: {} },
        (node, outputs) => observations.push([node, outputs.number.value]),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(observations, [[flow.nodes[0].id, 3]]);
    resume();
    await running;
    assert.deepEqual(observations, [
        [flow.nodes[0].id, 3],
        [flow.nodes[1].id, 4],
    ]);
});
