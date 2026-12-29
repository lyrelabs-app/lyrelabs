// tests/examples/workspace/connected-protocol-examples.test.mjs

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import {
    connectedTemporalPrograms,
    isConnectedTemporalNode,
} from '../../../app/src/flows/temporal-graph.js';
import { workspaceControlsFor } from '../../../app/src/flows/workspace-controls.js';
import {
    importEnvironmentBundle,
    prepareEnvironmentPublication,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/bundle.js';
import { designAsset } from '../../../app/src/recipes/packages/lyrelabs.environment-composition/definition.js';
import { temporalPreviewAsset } from '../../../app/src/recipes/packages/lyrelabs.simulation/temporal-preview-contract.js';

const registry = createNodeRegistry();
test('every shipped standalone experiment has connected ordinary blocks, scene reference and explicit transport', async () => {
    const dir = new URL('../../../examples/imports/environments/', import.meta.url);
    const names = (await readdir(dir)).filter((n) => n.endsWith('.lenv'));
    assert.equal(names.length, 11);
    for (const name of names) {
        const bundle = await importEnvironmentBundle(
            new Blob([await readFile(new URL(name, dir))]),
        );
        const published = await prepareEnvironmentPublication(bundle);
        for (const { draft, source } of bundle.designs) {
            assert(draft.flow.nodes.every(isConnectedTemporalNode), name);
            assert(
                draft.flow.nodes.every((n) => !Object.hasOwn(n.settings, 'program')),
                name,
            );
            const programs = connectedTemporalPrograms(draft.flow);
            assert(programs.length > 0, name);
            const report = validateGraph(draft.flow, registry);
            assert.deepEqual(report.errors, [], name);
            assert.deepEqual(report.missingInputs, [], name);
            const id = `environment-${source.id}`;
            const scene = published.flows.find(
                (f) =>
                    f.id !== id &&
                    f.nodes.some(
                        (n) =>
                            n.type === 'environment.load-scene' &&
                            JSON.parse(n.settings.reference).id === source.id &&
                            JSON.parse(n.settings.reference).revision === source.revision,
                    ),
            );
            assert(scene, name);
            const controls = workspaceControlsFor(draft.flow.id, bundle.flows);
            assert.equal(controls.length, 6, name);
            await temporalPreviewAsset(
                designAsset(draft.design, draft.seed, draft.maxSteps),
                draft.flow,
                registry,
                async (ref) => bundle.media.find((m) => m.reference.revision === ref.revision).blob,
                controls,
            );
        }
    }
});

test('connected scene target identity separates 2D and 3D, including mixed and form backgrounds', async () => {
    const { connectedTemporalFlow, connectedSceneTargetMap } = await import(
        '../../../app/src/flows/temporal-graph.js'
    );
    const { formRoutine } = await import('../../../app/src/flows/protocol-form.js');
    const background = {
        name: 'scene.presentMixed',
        args: { entities: '["entity-cube"]', nativeEntities: '["cube"]' },
    };
    const root = {
        id: 'root',
        kind: 'sequence',
        children: [
            {
                id: 'native',
                kind: 'action',
                action: { name: 'scene.present3d', args: { entities: '["cube"]' } },
            },
            { id: 'mixed', kind: 'action', action: background },
            formRoutine({
                id: 'question',
                title: 'Question',
                fields: [{ id: 'answer', label: 'Answer', type: 'text', required: true }],
                submitLabel: 'Next',
                background,
            }),
            {
                id: 'wildcard',
                kind: 'action',
                action: { name: 'scene.present3d', args: { entities: '*' } },
            },
        ],
    };
    const flow = connectedTemporalFlow(
        { schemaVersion: 1, id: 'targets', name: 'Targets', nodes: [], edges: [] },
        { version: 1, root },
    );
    const map = connectedSceneTargetMap(flow);
    assert.deepEqual([...map.get('native')], ['object-cube']);
    assert.deepEqual([...map.get('mixed')], ['entity-cube', 'object-cube']);
    assert.deepEqual([...map.get('form-present')], ['entity-cube', 'object-cube']);
    assert.equal(map.has('wildcard'), false);
});
