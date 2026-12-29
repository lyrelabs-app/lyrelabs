// tests/integration/workspace/explorer-layers.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
    readWorkspaceRecipe,
    saveWorkspaceRecipe,
    withWorkspaceCapabilities,
    workspaceRecipe,
} from '../../../app/src/recipes/workspace.js';
import { LayerRegistry } from '../../../app/src/viewers/layers.js';
import { predictionLayers } from '../../../app/src/viewers/predictions.js';
import { validateViewerProfile } from '../../../app/src/viewers/tools.js';

const gazeWorkspaceRecipe = workspaceRecipe('gaze');

import {
    parseLaboratoryDefinition,
    projectWorkspace,
    saveLaboratoryDefinition,
    withWorkflow,
} from '../../../app/src/projects/laboratory.js';

test('independent layer producers share visibility without changing source data or each other', () => {
    const registry = new LayerRegistry();
    const a = [{ id: 'output', name: 'Signal', group: 'Channels' }];
    const b = [{ id: 'output', name: 'Box', group: 'Annotations' }];
    let changes = 0;
    const unsubscribe = registry.subscribe(() => changes++);
    const cleanup = registry.register('a', a);
    registry.register('b', b);
    registry.setVisible(LayerRegistry.key('a', 'output'), false);
    assert.equal(registry.visible('a', a[0]), false);
    assert.equal(registry.visible('b', b[0]), true);
    assert.equal(a[0].visible, undefined);
    const before = registry.snapshot;
    registry.register(
        'a',
        a.map((layer) => ({ ...layer })),
    );
    assert.equal(registry.snapshot, before);
    cleanup();
    assert.equal(registry.snapshot.length, 2);
    registry.unregister('a');
    assert.equal(registry.snapshot.length, 1);
    registry.register('a', a);
    assert.equal(registry.visible('a', a[0]), true);
    assert.ok(changes >= 4);
    unsubscribe();
});

test('existing renderer visibility can be bridged and invalid or duplicate layers are rejected', () => {
    const registry = new LayerRegistry();
    let visible = true;
    const onVisibilityChange = (next) => {
        visible = next;
        registry.register('renderer', [
            { id: 'overlay', name: 'Overlay', group: 'Display', visible, onVisibilityChange },
        ]);
    };
    onVisibilityChange(true);
    registry.setVisible(LayerRegistry.key('renderer', 'overlay'), false);
    assert.equal(visible, false);
    assert.equal(registry.snapshot[0].visible, false);
    assert.throws(
        () => registry.register('a', [{ id: 'x', name: 'X', group: 'Outputs', visible: true }]),
        /Controlled/,
    );
    const layer = { id: 'x', name: 'X', group: 'Outputs' };
    assert.throws(() => registry.register('a', [layer, layer]), /duplicate/);
});

test('predictions are independent display layers bound to the actual source sample', () => {
    const hash = 'a'.repeat(64);
    const sample = { name: 'test.png', mime: 'image/png', blob: new Blob(['original']) };
    const document = {
        nodes: [
            { id: 'source', type: 'input.sample' },
            { id: 'model', type: 'vision.decode-boxes' },
            { id: 'other', type: 'unrelated' },
        ],
        edges: [{ from: 'source', out: 'asset', to: 'model', in: 'image' }],
    };
    const output = {
        type: 'vision.detections',
        value: {
            sourceHash: hash,
            detections: [{ box: [0.1, 0.2, 0.3, 0.4], classId: 1, score: 0.9 }],
        },
    };
    const outputs = new Map([
        ['source', { asset: { type: 'asset', value: sample } }],
        ['model', { detections: output }],
        ['other', { detections: output }],
    ]);
    const run = { id: 'run-a', document, outputs };
    const first = predictionLayers(run, 'First model', sample, hash);
    const second = predictionLayers({ ...run, id: 'run-b' }, 'Second model', sample, hash);
    assert.equal(first.length, 1);
    assert.equal(first[0].annotations.length, 1);
    assert.notEqual(first[0].id, second[0].id);
    assert.throws(() => predictionLayers(run, 'First', { ...sample }, hash), /not bound/);
});

test('viewer defaults and optional runtime extensions round-trip without changing navigation', () => {
    const profile = validateViewerProfile({
        version: 1,
        tools: ['span', 'note'],
        preferredViewer: 'signals',
    });
    assert.equal(profile.preferredViewer, 'signals');
    assert.throws(
        () => validateViewerProfile({ ...profile, preferredViewer: 'unknown' }),
        /Unknown/,
    );
    const scope = { userId: 'u', projectId: 'p' };
    const map = new Map();
    const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
    const recipe = withWorkspaceCapabilities(gazeWorkspaceRecipe, []);
    assert.deepEqual(recipe.pages, gazeWorkspaceRecipe.pages);
    assert.throws(
        () => withWorkspaceCapabilities(recipe, [{ id: 'uninstalled', version: 1 }]),
        /Unknown/,
    );
    saveWorkspaceRecipe(storage, scope, recipe);
    assert.deepEqual(readWorkspaceRecipe(storage, scope).capabilities, []);
    const definition = parseLaboratoryDefinition({
        schemaVersion: 1,
        workspace: { id: 'gaze', version: 1 },
        capabilities: [],
        workflow: null,
        viewerProfile: profile,
    });
    saveLaboratoryDefinition(storage, scope, definition);
    assert.deepEqual(projectWorkspace(storage, scope).capabilities, []);
    assert.deepEqual(withWorkflow(definition, recipe, null).viewerProfile, profile);
});

test('shared Explorer shell delegates domain implementation to installed contributions', () => {
    for (const path of [
        'src/components/workspace/ExplorePage.tsx',
        'src/components/workspace/Viewer.tsx',
        'src/components/workspace/Inspector.tsx',
        'src/components/review/Timeline.tsx',
    ]) {
        const text = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
        assert.doesNotMatch(text, /attentionEnabled|attentionActive|attentionSource|domains\/gaze/);
    }
});

test('shared terminal projection does not duplicate decoded annotation outputs', async () => {
    const { terminalOutputs } = await import('../../../app/src/flows/execution.js');
    const run = {
        document: {
            nodes: [
                { id: 'provider', type: 'model.chelys-media' },
                { id: 'decode', type: 'viewer.decode-annotations' },
                { id: 'refine', type: 'other' },
            ],
            edges: [
                { from: 'provider', out: 'metadata', to: 'decode' },
                { from: 'decode', out: 'annotations', to: 'refine' },
            ],
        },
        outputs: new Map([
            [
                'provider',
                {
                    result: { type: 'media.result', value: {} },
                    metadata: { type: 'json.object', value: {} },
                },
            ],
            ['decode', { annotations: { type: 'viewer.annotations', value: {} } }],
            ['refine', { annotations: { type: 'viewer.annotations', value: {} } }],
        ]),
    };
    assert.deepEqual(
        [...terminalOutputs(run)].map(({ node, port }) => [node, port]),
        [['refine', 'annotations']],
    );
});
