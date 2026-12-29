// tests/examples/platform/project-tools.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { builtinCatalogue } from '../../../app/src/catalogue/builtins.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import {
    parseLaboratoryDefinition,
    projectWorkspace,
    readLaboratoryDefinition,
    saveLaboratoryDefinition,
    withWorkflow,
} from '../../../app/src/projects/laboratory.js';
import { instantiateTemplate, projectTemplates } from '../../../app/src/projects/templates.js';
import {
    defaultToolGroups,
    includeToolGroups,
    isRecommendedTool,
    preferredSampleViewer,
    validateToolGroups,
} from '../../../app/src/projects/tools.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';
import {
    saveWorkspaceRecipe,
    standaloneWorkspace,
    workspaceRecipe,
} from '../../../app/src/recipes/workspace.js';

const gazeWorkspaceRecipe = workspaceRecipe('gaze');

import { executeFlow } from '../../../app/src/flows/execution.js';
import { packFiles, readArchive } from '../../../app/src/projects/archive.js';
import {
    laboratoryArchiveEntry,
    readLaboratoryArchive,
} from '../../../app/src/projects/laboratory-archive.js';

const registry = createNodeRegistry();
const scope = { userId: 'user', projectId: 'project' };
const memory = () => {
    const entries = new Map();
    return {
        getItem: (key) => entries.get(key) ?? null,
        setItem: (key, value) => entries.set(key, value),
    };
};

test('each scientific template has all of its own tools and no default gaze runtime', () => {
    for (const template of projectTemplates()) {
        const definition = instantiateTemplate(template.id);
        assert.deepEqual(definition.toolGroups, defaultToolGroups(template.id));
        for (const flow of definition.workflow?.flows ?? []) {
            for (const node of flow.nodes)
                assert.ok(
                    isRecommendedTool(node.type, definition.toolGroups),
                    `${template.id}: ${node.type}`,
                );
        }
        if (!['gaze', 'general'].includes(template.id))
            assert.equal(definition.workspace.id, 'standalone');
    }
    const groups = defaultToolGroups('signals');
    assert.deepEqual(groups, ['common', 'tabular', 'signals']);
    const visible = registry
        .list()
        .filter((node) => isRecommendedTool(node.id, groups))
        .map((node) => node.id);
    assert.ok(visible.includes('signals.summary'));
    assert.ok(
        !visible.some((id) => /^(genomics|astronomy|vision|robotics|model|tensor)\./.test(id)),
    );
    const examples = builtinCatalogue.resources
        .filter((r) => r.kind === 'workflow')
        .map((r) => builtinWorkflow(r.id))
        .filter((item) =>
            item.flows.every((flow) =>
                flow.nodes.every((node) => isRecommendedTool(node.type, groups)),
            ),
        );
    assert.deepEqual(examples.map((x) => x.id).sort(), [
        'environmental-monitoring-method',
        'signal-inspection',
        'table-inspection',
    ]);
});

test('enabling tools persists across local save and archive round-trip without altering the workflow', async () => {
    const definition = instantiateTemplate('signals');
    const groups = includeToolGroups(definition.toolGroups, [
        'model.onnx',
        'tensor.image',
        'evaluation.numeric',
    ]);
    assert.ok(
        groups.includes('numeric') && groups.includes('vision') && groups.includes('evaluation'),
    );
    assert.deepEqual(definition.toolGroups, ['common', 'tabular', 'signals']);
    const updated = { ...definition, toolGroups: groups };
    const store = memory();
    saveLaboratoryDefinition(store, scope, updated);
    assert.deepEqual(readLaboratoryDefinition(store, scope), updated);
    const archiveId = '0f4c7ab0-1234-4234-8abc-123456789012';
    const files = await readArchive(await packFiles([laboratoryArchiveEntry(archiveId, updated)]));
    assert.deepEqual(await readLaboratoryArchive(files, archiveId), updated);
    assert.deepEqual(withWorkflow(updated, standaloneWorkspace, updated.workflow), updated);
    assert.deepEqual(updated.workflow, definition.workflow);
    for (const value of [['signals', 'signals'], ['unknown'], 'signals'])
        assert.throws(() => validateToolGroups(value), /Invalid/);
    const { toolGroups: _oldGroups, ...old } = updated;
    assert.deepEqual(parseLaboratoryDefinition(old), old);
});

test('explicit task configuration is authoritative over an older local layout preference', () => {
    const store = memory();
    const { toolGroups: _groups, ...definition } = instantiateTemplate('signals');
    assert.throws(
        () =>
            saveLaboratoryDefinition(store, scope, {
                ...definition,
                workspace: { id: 'general', version: 1 },
            }),
        /unsupported laboratory definition/,
    );
    saveLaboratoryDefinition(store, scope, {
        ...definition,
        workspace: { id: 'standalone', version: 1 },
    });
    assert.equal(projectWorkspace(store, scope), standaloneWorkspace);
    assert.ok(!projectWorkspace(store, scope).capabilities.some((c) => c.id === 'gaze.workspace'));
    saveWorkspaceRecipe(store, scope, gazeWorkspaceRecipe);
    assert.equal(projectWorkspace(store, scope), standaloneWorkspace);
    assert.equal(projectWorkspace(store, { ...scope, projectId: 'other' }), standaloneWorkspace);
});

test('tool visibility never prevents existing imports or execution; sample viewer defaults are template-specific', async () => {
    const signal = instantiateTemplate('signals');
    const disabled = parseLaboratoryDefinition({ ...signal, toolGroups: [] });
    const run = await executeFlow(disabled.workflow.flows[0], registry, undefined, {
        inputs: {
            sample: {
                type: 'asset',
                value: {
                    name: 'series.csv',
                    mime: 'text/csv',
                    blob: new Blob(['time,x\n0,2\n1,4']),
                },
            },
        },
    });
    assert.equal(run.outputs.size, 4);
    const viewers = ['tabular', 'signals', 'trajectory'];
    assert.equal(preferredSampleViewer('signals', viewers), 'signals');
    assert.equal(preferredSampleViewer('robotics', viewers), 'trajectory');
    assert.equal(preferredSampleViewer('tabular', viewers), 'tabular');
    assert.equal(preferredSampleViewer('signals', ['fits']), 'fits');
});
