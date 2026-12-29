// tests/examples/workspace/redesign-consolidation.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
    applyConfiguration,
    configurationRecipe,
    datasetFromSetup,
    decodeDatasetSetup,
    portableViewerProfile,
} from '../../../app/src/catalogue/configurations.js';
import { installLibraryRecipes, libraryRecipeClosure } from '../../../app/src/catalogue/library.js';
import { executeEvaluation } from '../../../app/src/evaluation/operation.js';
import {
    availableEvaluationProtocols,
    evaluationProtocol,
} from '../../../app/src/evaluation/protocols.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { clearFlowSample, selectedFlowSample } from '../../../app/src/flows/sample.js';
import {
    laboratoryKey,
    parseLaboratoryDefinition,
    projectWorkspace,
    withProjectScope,
} from '../../../app/src/projects/laboratory.js';
import {
    installScopeRecipe,
    projectCatalogue,
    resourceEnabled,
    setResourceOverride,
} from '../../../app/src/projects/tasks.js';
import { attentionEvaluation } from '../../../app/src/recipes/packages/lyrelabs.attention-models/evaluators.js';
import { compareEvaluation } from '../../../app/src/recipes/packages/lyrelabs.evaluations/evaluators.js';
import {
    initializeWorkspaceRecipe,
    standaloneWorkspace,
} from '../../../app/src/recipes/workspace.js';
import { unpackSession } from '../../../app/src/session/archive.js';
import { presentSession } from '../../../app/src/session/library-operations.js';
import { createViewerRegistry } from '../../../app/src/viewers/catalogue.js';
import { WorkspaceRuntimes, workspaceRuntimes } from '../../../app/src/workspace/runtime.js';

const store = () => {
    const m = new Map();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
};
const tasks = { enabled: ['objects'], custom: [], additions: {} };

test('scope controls discovery without activating runtime or changing explicit project configuration', async () => {
    const account = { userId: 'user', projectId: 'project' },
        storage = store();
    const base = {
        schemaVersion: 1,
        workspace: { id: 'standalone', version: 1 },
        capabilities: [],
        workflow: null,
        viewerProfile: { version: 1, tools: ['note'], staticTimelineSeconds: 30 },
    };
    const next = withProjectScope(base, standaloneWorkspace, {
        ...tasks,
        enabled: ['attention', 'objects'],
    });
    assert.deepEqual(next.viewerProfile, base.viewerProfile);
    assert.deepEqual(next.workspace, base.workspace);
    assert.deepEqual(next.capabilities, []);
    storage.setItem(laboratoryKey(account), JSON.stringify(parseLaboratoryDefinition(next)));
    const layout = projectWorkspace(storage, account);
    assert.deepEqual(layout.capabilities, []);
    await initializeWorkspaceRecipe(layout);
    assert.equal(workspaceRuntimes.state('gaze.workspace', 1), 'idle');
    assert.equal(resourceEnabled(next.tasks, 'explorer', 'gaze.workspace', false), false);
    assert.ok(!resourceEnabled(tasks, 'explorer', 'gaze.workspace', false));
    assert.equal(evaluationProtocol({ ...tasks, enabled: [] }, 'detection').id, 'detection');
    assert.ok(
        !availableEvaluationProtocols({ ...tasks, enabled: [] }).some((p) => p.id === 'detection'),
    );
});
test('runtime activation coalesces explicit requests and isolates failed roles', async () => {
    let calls = 0,
        release;
    const registry = new WorkspaceRuntimes([
        {
            id: 'test',
            version: 1,
            name: 'Test',
            roles: ['reader'],
            initialize: () => {
                calls++;
                return new Promise((r) => {
                    release = r;
                });
            },
        },
        {
            id: 'other',
            version: 1,
            name: 'Other',
            roles: ['bad'],
            initialize: async () => {
                throw Error('bad');
            },
        },
    ]);
    assert.equal(registry.state('test', 1), 'idle');
    const a = registry.activateRole('reader'),
        b = registry.activate('test', 1);
    await Promise.resolve();
    assert.equal(calls, 1);
    assert.equal(registry.state('test', 1), 'loading');
    release();
    await Promise.all([a, b]);
    assert.equal(registry.state('test', 1), 'ready');
    await assert.rejects(registry.activateRole('bad'), /bad/);
    assert.equal(registry.state('other', 1), 'failed');
    assert.equal(registry.state('test', 1), 'ready');
    await assert.rejects(registry.activateRole('missing'), /installed runtime/);
});
test('bundled nodes, readers and dataset examples have explicit catalogue metadata; overrides are independent', async () => {
    const catalogue = projectCatalogue(tasks);
    for (const node of createNodeRegistry().list())
        assert.ok(catalogue.resource('node', node.id), node.id);
    for (const reader of createViewerRegistry().list())
        assert.ok(catalogue.resource('viewer', reader.id), reader.id);
    const index = JSON.parse(
        await readFile(new URL('../../../examples/datasets/index.json', import.meta.url), 'utf8'),
    );
    for (const example of index)
        assert.ok(catalogue.resource('example', example.path), example.path);
    const ref = { kind: 'viewer', id: 'fits' };
    assert.ok(!resourceEnabled(tasks, ref.kind, ref.id));
    const included = setResourceOverride(tasks, ref, 'include');
    assert.ok(resourceEnabled(included, ref.kind, ref.id));
    const excluded = setResourceOverride(included, ref, 'exclude');
    assert.equal(excluded.include.length, 0);
    assert.ok(!resourceEnabled(excluded, ref.kind, ref.id));
    assert.deepEqual(setResourceOverride(excluded, ref, 'default').exclude, []);
});
test('portable viewer, annotator, tool and dataset schema recipes install through the same library and explicitly apply', () => {
    const packages = projectCatalogue(tasks).recipes,
        storage = store(),
        rule = {
            geometry: 'fixation',
            multiple: false,
            extensible: false,
            categories: [{ id: 'target', name: 'Target', color: '#ff0000' }],
        };
    const definitions = [
        ['viewer-profile', { version: 1, tools: ['box'], staticTimelineSeconds: 12 }],
        ['annotator', { geometry: 'fixation', rule }],
        ['tool', { id: 'source.properties', enabled: false }],
        [
            'dataset-setup',
            {
                targetCount: 2,
                quotas: [{ modality: 'image', source: 'local', count: 2 }],
                settings: {
                    fields: [{ key: 'class', type: 'choice', label: 'Class', choices: ['A', 'B'] }],
                },
            },
        ],
    ];
    const recipes = definitions.map(([kind, def], i) =>
        configurationRecipe(`test.config.${i}`, `Preset ${i}`, kind, def, ['objects'], packages),
    );
    const installed = installLibraryRecipes(storage, 'A', recipes);
    assert.equal(installed.length, 4);
    const next = installed.reduce(
        (state, p) => installScopeRecipe(state, libraryRecipeClosure(installed, p.id)[0]),
        tasks,
    );
    let profile = { version: 1, tools: ['note'] };
    const catalogue = projectCatalogue(next);
    for (const resource of recipes
        .slice(0, 3)
        .map((p) => catalogue.resource(p.contributes[0].kind, p.id)))
        profile = applyConfiguration(profile, resource);
    assert.deepEqual(profile.tools, ['box', 'fixation']);
    assert.deepEqual(profile.categoryRules, [rule]);
    assert.equal(profile.sourceTools[0].enabled, false);
    const setup = catalogue.resource('dataset-setup', recipes[3].id).definition;
    const a = datasetFromSetup(setup, 'dataset-one', 'First'),
        b = datasetFromSetup(setup, 'dataset-two', 'Second');
    assert.notEqual(a.id, b.id);
    assert.deepEqual(a.settings, b.settings);
    assert.equal(a.targetCount, 2);
    assert.throws(
        () =>
            portableViewerProfile({
                version: 1,
                tools: ['box'],
                sourceTools: [
                    {
                        id: 'model.shortcut',
                        enabled: true,
                        modelKey: 'model@1',
                        serviceId: 'secret',
                    },
                ],
            }),
        /locally/,
    );
    assert.throws(() => decodeDatasetSetup({ ...setup, settings: { recipes: [] } }), /Unsupported/);
    assert.throws(
        () =>
            configurationRecipe('bad', 'Bad', 'annotator', { geometry: 'box', rule }, [], packages),
        /match/,
    );
});
test('common evaluation operation executes the real comparison recipe and rejects stale or cancelled results', async () => {
    const input = {
        protocol: { id: 'n', name: 'Numeric', metric: 'numeric' },
        reference: '[1,2]',
        predictions: [{ name: 'P', values: '[1,4]' }],
        provenance: [],
    };
    const report = await executeEvaluation(compareEvaluation, input, {
        signal: new AbortController().signal,
    });
    assert.equal(report.rows[0].metrics.mae, 1);
    const native = await executeEvaluation(
        attentionEvaluation,
        { mode: 'sessions', ids: [], tolerance: 100 },
        { signal: new AbortController().signal },
    );
    assert.equal(native.status, 'failed');
    assert.equal(native.rows.length, 0);
    await assert.rejects(
        executeEvaluation(compareEvaluation, input, {
            signal: new AbortController().signal,
            isCurrent: () => false,
        }),
        /scope changed/,
    );
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
        executeEvaluation(compareEvaluation, input, { signal: aborted.signal }),
        /abort/i,
    );
    let current = true,
        finish;
    const delayed = {
        id: 'delayed',
        execute: () =>
            new Promise((resolve) => {
                finish = resolve;
            }),
        report: (r) => r,
    };
    const pending = executeEvaluation(delayed, null, {
        signal: new AbortController().signal,
        isCurrent: () => current,
    });
    current = false;
    finish(report);
    await assert.rejects(pending, /scope changed/);
});
test('ordinary saved image analysis opens the common editable document without initializing native runtime', async () => {
    const row = await unpackSession(
        new Blob([
            await readFile(
                new URL('../../../examples/sessions/dashboard/dashboard.lyrelabs', import.meta.url),
            ),
        ]),
    );
    try {
        assert.equal(await presentSession(row), true);
        assert.ok(
            selectedFlowSample().viewerDraft.items.some(
                (item) => item.geometry.type === 'fixation',
            ),
        );
        assert.equal(workspaceRuntimes.state('gaze.workspace', 1), 'idle');
    } finally {
        clearFlowSample();
    }
});

test('projected scientific session opening rejects a replaced selection', async () => {
    const { openEditable } = await import('../../../app/src/session/library-operations.js');
    const row = await unpackSession(
        new Blob([
            await readFile(
                new URL('../../../examples/sessions/dashboard/dashboard.lyrelabs', import.meta.url),
            ),
        ]),
    );
    let current = false;
    await assert.rejects(
        openEditable(row, () => current),
        /Viewer workspace changed/,
    );
    current = true;
    try {
        assert.equal(await openEditable(row, () => current), true);
        assert.ok(selectedFlowSample().viewerDraft.items.length);
    } finally {
        clearFlowSample();
    }
});
