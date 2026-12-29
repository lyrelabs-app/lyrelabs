// tests/integration/authoring/web-flow-bindings.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkedWebState } from '../../../app/src/domains/simulation/web-state.js';
import { bundledAuthoredStudios } from '../../../app/src/flows/bundled-authored-studios.js';
import { resolvePinnedCall } from '../../../app/src/flows/callables.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import {
    initialWebInputs,
    parseWebInterface,
    routeWebAction,
    webInputsState,
    webOutputsState,
} from '../../../app/src/flows/web-interface.js';
import { resolveWebInterface } from '../../../app/src/flows/web-interface-source.js';
import { snapshotProjectFiles } from '../../../app/src/projects/project-files.js';
import {
    linkWebSourceHistory,
    openWebSourceHistory,
    webSourceHistoryKey,
} from '../../../app/src/projects/web-source-history.js';

async function fixture() {
    const registry = createNodeRegistry(),
        definition = bundledAuthoredStudios.find((s) => s.name === 'AI studio'),
        snapshots = new Map();
    for (const source of definition.projects)
        snapshots.set(
            source.id,
            await snapshotProjectFiles({
                directories: [],
                files: new Map(
                    source.files.map((f) => [f.path, new Blob([f.text], { type: f.mime })]),
                ),
            }),
        );
    const read = async (id, rev) =>
        snapshots.get(id)?.revision === rev ? snapshots.get(id) : undefined;
    const block = await resolvePinnedCall(
        definition.call,
        await read(definition.call.project, definition.call.revision),
        registry,
    );
    const source = block.flow;
    const reference = JSON.parse(source.nodes[0].settings.reference);
    const scene = await (
        await import(
            '../../../app/src/recipes/packages/lyrelabs.environment-composition/authoring.js'
        )
    ).readEnvironmentProject(await read(reference.id, reference.revision));
    const id = `entity-${scene.design.entities.find((e) => e.components.media?.kind === 'web').id}`;
    const mappings = {
        initial: { 'source.text': '[" INITIAL "]' },
        actions: {
            edit: { port: 'source.text' },
            run: { run: true },
            submit: { port: 'source.text', run: true },
        },
    };
    const n = (id, type, settings) => ({ id, type, version: 1, x: 0, y: 0, settings });
    const edge = (from, out, to, port) => ({
        id: `${from}-${out}-${to}-${port}`,
        from,
        out,
        to,
        in: port,
    });
    const flow = {
        schemaVersion: 1,
        id: 'html-generic',
        name: 'Generic text normalizer',
        group: 'explore',
        nodes: [
            ...source.nodes.slice(0, 2),
            n('normalize', 'evaluation.text-normalize', { lowercase: true }),
            n('bind', 'environment.bind-web', {
                entity: id,
                field: 'result',
                'value-type': 'text',
            }),
            n('interface', 'environment.web-interface', {
                entity: id,
                bindings: JSON.stringify(mappings),
            }),
        ],
        edges: [
            source.edges[0],
            edge('reset', 'snapshot', 'bind', 'snapshot'),
            edge('normalize', 'text', 'bind', 'value'),
            edge('bind', 'snapshot', 'interface', 'snapshot'),
        ],
        callable: {
            schemaVersion: 1,
            contract: {
                inputs: [{ id: 'source.text', type: 'text' }],
                outputs: [
                    { id: 'result', type: 'text' },
                    { id: 'scene', type: 'simulation.snapshot' },
                ],
                settings: [],
            },
            inputs: { 'source.text': { node: 'normalize', port: 'text' } },
            outputs: {
                result: { node: 'normalize', port: 'text' },
                scene: { node: 'interface', port: 'snapshot' },
            },
            settings: {},
        },
    };
    return { registry, flow, read, mappings, id, snapshots };
}
test('generic callable discovers a pinned web scene, stages arbitrary input IDs and runs a non-chat Flow', async () => {
    const { registry, flow, read, mappings, id } = await fixture();
    assert.deepEqual(validateGraph(flow, registry).errors, []);
    const source = await resolveWebInterface(flow, registry, read);
    assert.equal(source.snapshotPort, 'scene');
    assert.equal(source.entity.id, id.slice(7));
    assert(source.sources.html.length > 0);
    const bindings = parseWebInterface(JSON.stringify(mappings));
    const initial = initialWebInputs(flow, bindings, registry.data);
    assert.equal(webInputsState(initial, registry.data)['source.text'], '[" INITIAL "]');
    const edited = routeWebAction(
        flow,
        bindings,
        initial,
        { name: 'edit', value: '["  HELLO  "]', key: '' },
        registry.data,
    );
    assert.equal(edited.run, false);
    const next = routeWebAction(
        flow,
        bindings,
        edited.inputs,
        { name: 'run', value: '', key: '' },
        registry.data,
    );
    assert.equal(next.run, true);
    const run = await executeFlow(flow, registry, new AbortController().signal, {
        inputs: {},
        callArguments: { inputs: next.inputs, settings: {} },
        models: { readFileProject: read },
    });
    assert.deepEqual(webOutputsState(flow, run, registry.data), { result: '["hello"]' });
    assert.equal(
        run.outputs.get('interface').snapshot.value.scene.find((p) => p.id === id).webState.result,
        '["hello"]',
    );
    assert.equal(
        routeWebAction(
            flow,
            bindings,
            initial,
            { name: 'unknown', value: 'x', key: '' },
            registry.data,
        ),
        undefined,
    );
});
test('binding validation rejects unsafe state, invalid typed values, and unknown ports', async () => {
    const { registry, flow, mappings } = await fixture();
    assert.throws(() => checkedWebState(JSON.parse('{"__proto__":{}}')), /key/);
    assert.throws(() => checkedWebState({ bad: NaN }), /JSON/);
    assert.throws(
        () => initialWebInputs(flow, { ...mappings, initial: { unknown: 1 } }, registry.data),
        /Unknown/,
    );
    assert.throws(() =>
        initialWebInputs(flow, { ...mappings, initial: { 'source.text': 3 } }, registry.data),
    );
    assert.throws(
        () => parseWebInterface('{"initial":{},"actions":{"bad":{"run":true,"exec":"anything"}}}'),
        /route/,
    );
});
test('IDE and environment share one draft history through apply, undo, redo and revision pinning', () => {
    const scope = { userId: 'test', projectId: 'lab' },
        key = webSourceHistoryKey(scope, `stimulus-${'a'.repeat(64)}`, 'index.html'),
        next = webSourceHistoryKey(scope, `stimulus-${'b'.repeat(64)}`, 'index.html');
    const visual = openWebSourceHistory(key, '<button>Start</button>'),
        ide = openWebSourceHistory(key, 'old pin');
    assert.equal(visual, ide);
    let updates = 0;
    const dispose = ide.subscribe(() => updates++);
    visual.edit('<button>Go</button>');
    ide.edit('<button class="primary">Go</button>');
    assert.equal(visual.step('undo'), '<button>Go</button>');
    assert.equal(ide.step('redo'), '<button class="primary">Go</button>');
    linkWebSourceHistory(key, next);
    visual.markSaved(visual.snapshot().present);
    assert.equal(openWebSourceHistory(next, 'new pin'), ide);
    assert.equal(ide.isDirty(), false);
    assert.equal(ide.step('undo'), '<button>Go</button>');
    assert.equal(visual.isDirty(), true);
    assert.throws(() => ide.edit('stale', 'wrong'), /another editor/);
    visual.edit('<button>Next</button>');
    assert.equal(ide.snapshot().future.length, 0);
    visual.discard('');
    assert.equal(ide.isDirty(), false);
    assert.ok(updates >= 7);
    dispose();
    const isolated = webSourceHistoryKey(
        { ...scope, projectId: 'other' },
        `stimulus-${'a'.repeat(64)}`,
        'index.html',
    );
    assert.notEqual(openWebSourceHistory(isolated, 'same asset'), ide);
});
