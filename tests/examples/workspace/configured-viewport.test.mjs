// tests/examples/workspace/configured-viewport.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { decodeAnnotationOutput } from '../../../app/src/annotations/model-output.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { parseRecipe } from '../../../app/src/recipes/catalogue.js';
import {
    configuredViewportOutputs,
    configuredViewportState,
    selectConfiguredViewport,
} from '../../../app/src/streaming/configured-viewport.js';
import { workflowProcessor } from '../../../app/src/streaming/workflow.js';

const registry = createNodeRegistry();
const processor = 'workflow:face-body';
const sources = [
    { id: 'head', name: 'head.gnm.json', format: 'binary' },
    { id: 'body', name: 'body.mhr.json', format: 'binary' },
    { id: 'camera', name: 'Camera', format: 'image' },
];
async function starter() {
    const files = await readArchive(
        new Blob([await readFile('examples/projects/face-body-starter/face-body-starter.zip')]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const lab = await readLaboratoryArchive(files, project.id);
    return lab.workflow;
}

test('saved starter graph exposes the edited head and body configurations on their actual routes', async () => {
    const collection = await starter();
    const flow = collection.flows[0];
    const head = flow.nodes.find((node) => node.id === 'head-state');
    const body = flow.nodes.find((node) => node.id === 'body-state');
    head.settings['parameter-defaults'] = '{"ethnicity.1":1,"material.skin":123456}';
    body.settings['parameter-defaults'] = '{"pose.136":0.5}';
    const saved = parseRecipe(JSON.stringify(collection), registry).flows[0];
    const outputs = configuredViewportOutputs(saved, processor, registry, sources);
    const headView = selectConfiguredViewport(outputs, 'head', 'gnm.parameters@1');
    const bodyView = selectConfiguredViewport(outputs, 'body', 'mhr.parameters@1');
    assert.deepEqual({ ...headView.values }, { 'ethnicity.1': 1, 'material.skin': 123456 });
    assert.deepEqual({ ...bodyView.values }, { 'pose.136': 0.5 });
    assert.equal(selectConfiguredViewport(outputs, 'head', 'mhr.parameters@1'), undefined);
    assert.equal(
        selectConfiguredViewport(outputs, 'head', 'gnm.parameters@1', bodyView.outputId),
        undefined,
    );
    assert.equal(
        selectConfiguredViewport(outputs, undefined, 'gnm.parameters@1', headView.outputId),
        headView,
    );
    assert.equal(
        selectConfiguredViewport(
            [...outputs, { ...headView, outputId: 'other' }],
            'head',
            'gnm.parameters@1',
        ),
        undefined,
    );
    const duplicate = [...sources, { ...sources[0], id: 'other-head' }];
    assert.equal(
        selectConfiguredViewport(
            configuredViewportOutputs(saved, processor, registry, duplicate),
            'head',
            'gnm.parameters@1',
        ),
        undefined,
    );
    const explicit = configuredViewportOutputs(saved, processor, registry, duplicate, {
        head: 'other-head',
    });
    assert.equal(selectConfiguredViewport(explicit, 'head', 'gnm.parameters@1'), undefined);
    assert(selectConfiguredViewport(explicit, 'other-head', 'gnm.parameters@1'));
    assert.equal(
        selectConfiguredViewport(
            configuredViewportOutputs(saved, processor, registry, sources, { head: 'missing' }),
            'head',
            'gnm.parameters@1',
        ),
        undefined,
    );
});

test('newly saved parameters replace a stale displayed result, never a current or recorded result', () => {
    const configured = { values: { 'ethnicity.1': 1 } };
    const row = { annotations: [] };
    assert.equal(
        configuredViewportState(undefined, configured, false, false).previewParameters,
        configured.values,
    );
    assert.equal(
        configuredViewportState(row, configured, false, false).previewParameters,
        configured.values,
    );
    assert.equal(configuredViewportState(row, configured, false, false).row, undefined);
    assert.equal(configuredViewportState(row, configured, true, false).row, row);
    assert.equal(
        configuredViewportState(row, configured, true, false).previewParameters,
        undefined,
    );
    assert.equal(configuredViewportState(row, configured, false, true).row, row);
    assert.equal(
        configuredViewportState(undefined, configured, false, true).previewParameters,
        undefined,
    );
    assert.equal(
        configuredViewportState(undefined, configured, true, true).previewParameters,
        configured.values,
    );
    assert.equal(configuredViewportState(row, { values: {} }, false, false).row, undefined);
});

test('saved configuration travels through a live workflow and decodes to the same source-bound state', async () => {
    const collection = await starter();
    const original = collection.flows[0];
    const flow = {
        ...original,
        nodes: original.nodes.filter((node) => ['head-state', 'head-asset'].includes(node.id)),
        edges: original.edges.filter((edge) => edge.from === 'head-asset'),
        outputRoutes: original.outputRoutes.filter((route) => route.node === 'head-state'),
    };
    flow.nodes.find((node) => node.id === 'head-state').settings['parameter-defaults'] =
        '{"ethnicity.1":1}';
    const saved = parseRecipe(JSON.stringify({ ...collection, flows: [flow] }), registry).flows[0];
    const configured = configuredViewportOutputs(saved, processor, registry, sources)[0];
    const signal = new AbortController().signal;
    const runner = await workflowProcessor(saved, registry, ['binary'], { id: processor }).open(
        signal,
    );
    try {
        const packet = {
            sourceId: 'head',
            sequence: 0,
            timeMs: 0,
            asset: {
                name: 'head.gnm.json',
                mime: 'application/vnd.lyrelabs.gnm+json',
                blob: new Blob(['{}']),
            },
        };
        const result = await runner.processSet(new Map([['head', packet]]), signal);
        const artifact = result.outputs['head-state.state'];
        assert.equal(result.targets['head-state.state'], packet);
        const annotations = decodeAnnotationOutput(artifact, artifact.value.sourceHash, 'test');
        assert.deepEqual({ ...annotations[0].geometry.values }, { ...configured.values });
    } finally {
        await runner.dispose();
    }
});

test('configuration preview works for any registered state schema and rejects mismatched asset ownership', async () => {
    const collection = await starter();
    const original = collection.flows[0];
    const bound = original.nodes.find((node) => node.id === 'head-asset');
    const target = original.nodes.find((node) => node.id === 'head-state');
    bound.settings['asset-name'] = 'robot.urdf';
    target.type = 'robot.urdf-kinematics';
    target.settings = {
        ...registry.get(target.type, 1).defaults,
        'parameter-defaults': '{"joint:turn":0.5}',
    };
    const flow = {
        ...original,
        nodes: [bound, target],
        edges: original.edges.filter((edge) => edge.from === bound.id),
        outputRoutes: [{ node: target.id, port: 'pose', slot: 'head' }],
    };
    const robot = { id: 'robot', name: 'robot.urdf', format: 'binary' };
    const outputs = configuredViewportOutputs(flow, processor, registry, [...sources, robot]);
    assert.deepEqual(
        { ...selectConfiguredViewport(outputs, 'robot', 'robot.urdf.pose@1').values },
        { 'joint:turn': 0.5 },
    );
    assert.deepEqual(
        configuredViewportOutputs(
            { ...flow, outputRoutes: [{ node: target.id, port: 'transforms', slot: 'head' }] },
            processor,
            registry,
            [robot],
        ),
        [],
    );
    assert.deepEqual(
        configuredViewportOutputs(
            { ...flow, outputRoutes: [{ node: target.id, port: 'pose', slot: 'camera' }] },
            processor,
            registry,
            [...sources, robot],
        ),
        [],
    );
});
