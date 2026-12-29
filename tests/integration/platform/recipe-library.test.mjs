// tests/integration/platform/recipe-library.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ResourceHandlers } from '../../../app/src/catalogue/handlers.js';
import {
    installLibraryRecipes,
    libraryRecipeClosure,
    readRecipeLibrary,
    recipeLibraryKey,
    removeLibraryRecipe,
} from '../../../app/src/catalogue/library.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { modelKey } from '../../../app/src/models/definition.js';
import { projectModels } from '../../../app/src/models/project-library.js';
import { runSavedModel } from '../../../app/src/models/run.js';
import { modelStarter } from '../../../app/src/models/starters.js';
import { parseLaboratoryDefinition } from '../../../app/src/projects/laboratory.js';
import {
    adoptScopeRecipes,
    detachScopeRecipe,
    projectCatalogue,
    resourceEnabled,
} from '../../../app/src/projects/tasks.js';
import { sequenceRecipe } from '../../../app/src/recipes/catalogue.js';

const storage = () => {
    const data = new Map();
    return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
};
const baseScope = () => ({ enabled: ['objects'], custom: [], additions: {} });
const pkg = (id, contributes, requires = [], version = '1.0.0') => ({
    schemaVersion: 1,
    id,
    version,
    name: id,
    requires,
    contributes,
});
const field = pkg('test.field', [
    { kind: 'field', id: 'test-field', name: 'A field', parents: [] },
]);
const dependent = pkg(
    'test.task',
    [{ kind: 'task', id: 'test-task', name: 'A task', parents: ['test-field'] }],
    [{ id: field.id, version: field.version }],
);
const workflow = { ...structuredClone(sequenceRecipe), id: 'test-workflow', name: 'A workflow' };
const model = { ...modelStarter('chelys'), id: 'test-model', name: 'A Chelys model' };
model.flow.nodes.find((n) => n.type === 'model.chelys-media').settings.provider = 'test.inference';
const executable = pkg('test.resources', [
    {
        kind: 'workflow',
        id: workflow.id,
        name: workflow.name,
        classifications: ['objects'],
        definition: workflow,
    },
    {
        kind: 'model',
        id: modelKey(model),
        name: model.name,
        classifications: ['objects'],
        definition: model,
    },
]);
test('account libraries are isolated, persisted, dependency checked and versioned atomically', () => {
    const store = storage();
    assert.throws(() => installLibraryRecipes(store, 'a', [dependent]), /Missing/);
    assert.equal(store.getItem(recipeLibraryKey('a')), null);
    installLibraryRecipes(store, 'a', [dependent, field]);
    assert.deepEqual(readRecipeLibrary(store, 'b'), []);
    assert.equal(readRecipeLibrary(store, 'a').length, 2);
    assert.throws(() => removeLibraryRecipe(store, 'a', field.id), /Missing/);
    assert.throws(
        () => installLibraryRecipes(store, 'a', [{ ...field, version: '2.0.0' }], true),
        /Missing/,
    );
    assert.equal(readRecipeLibrary(store, 'a').find((r) => r.id === field.id).version, '1.0.0');
    installLibraryRecipes(
        store,
        'a',
        [
            { ...field, version: '2.0.0' },
            { ...dependent, version: '2.0.0', requires: [{ id: field.id, version: '2.0.0' }] },
        ],
        true,
    );
    assert.equal(readRecipeLibrary(store, 'a').find((r) => r.id === field.id).version, '2.0.0');
});
test('project pins include dependencies and survive library removal; detach rejects dangling scope', () => {
    const store = storage();
    const installed = installLibraryRecipes(store, 'a', [dependent, field]);
    let project = adoptScopeRecipes(baseScope(), libraryRecipeClosure(installed, dependent.id));
    project = { ...project, enabled: ['test-task'] };
    assert.equal(project.recipes.length, 2);
    assert.throws(() => detachScopeRecipe(project, field.id), /Missing/);
    assert.throws(() => detachScopeRecipe(project, dependent.id), /enabled/);
    removeLibraryRecipe(store, 'a', dependent.id);
    removeLibraryRecipe(store, 'a', field.id);
    assert.equal(readRecipeLibrary(store, 'a').length, 0);
    assert.equal(
        projectCatalogue(project).classifications.find((r) => r.id === 'test-task').name,
        'A task',
    );
    const roundTrip = parseLaboratoryDefinition({
        schemaVersion: 1,
        workspace: { id: 'standalone', version: 1 },
        workflow: null,
        tasks: project,
    });
    assert.deepEqual(roundTrip.tasks, project);
});
test('definition handlers reject unregistered kinds, malformed graphs and mismatched identities', () => {
    const store = storage();
    const handlers = new ResourceHandlers();
    handlers.register('x', (r) => r.definition);
    assert.throws(() => handlers.register('x', () => null), /Duplicate/);
    assert.throws(
        () =>
            installLibraryRecipes(store, 'a', [
                pkg('bad', [
                    {
                        kind: 'viewer',
                        id: 'x',
                        name: 'x',
                        classifications: [],
                        definition: { entrypoint: 'https://example.com/code.js' },
                    },
                ]),
            ]),
        /Unsupported definition kind/,
    );
    assert.throws(
        () =>
            installLibraryRecipes(store, 'a', [
                pkg('bad', [{ ...executable.contributes[0], id: 'wrong' }]),
            ]),
        /identity/,
    );
    const damaged = structuredClone(executable);
    damaged.contributes[0].definition.flows[0].nodes[0].type = 'unknown.node';
    assert.throws(() => installLibraryRecipes(store, 'a', [damaged]), /Unknown node/);
    assert.equal(store.getItem(recipeLibraryKey('a')), null);
});
test('installed workflow and Chelys model execute through existing validated engines', async () => {
    const store = storage(),
        recipes = installLibraryRecipes(store, 'a', [executable]);
    const tasks = adoptScopeRecipes(baseScope(), recipes);
    const registry = createNodeRegistry();
    const catalogue = projectCatalogue(tasks);
    const resource = catalogue.resource('workflow', workflow.id);
    const output = await executeFlow(resource.definition.flows[0], registry);
    assert.equal(output.outputs.get('length').length.value, 8);
    assert.ok(resourceEnabled(tasks, 'model', modelKey(model), false));
    assert.equal(
        resourceEnabled({ ...tasks, enabled: ['speech'] }, 'model', modelKey(model), true),
        false,
    );
    const [saved] = projectModels([], tasks);
    assert.equal(saved.recipeOwned, true);
    const sample = {
        name: 'image.png',
        mime: 'image/png',
        blob: new Blob(['input'], { type: 'image/png' }),
    };
    let called = 0;
    const result = await runSavedModel(
        saved,
        sample,
        registry,
        {
            browser: () => {
                throw Error('unexpected browser');
            },
            chelys: async (slot, request) => {
                called++;
                assert.equal(slot, 'service');
                assert.equal(request.provider, 'test.inference');
                assert.equal(request.inputs[0].blob, sample.blob);
                return {
                    fields: {},
                    recipeHash: 'a'.repeat(64),
                    assets: [sample],
                    descriptors: [
                        {
                            name: sample.name,
                            mime: sample.mime,
                            size: sample.blob.size,
                            hash: 'b'.repeat(64),
                        },
                    ],
                };
            },
        },
        new AbortController().signal,
    );
    assert.equal(called, 1);
    assert.equal(result.outputs.get('transform').metadata.value.recipeHash, 'a'.repeat(64));
    assert.equal(projectModels([{ definition: saved.definition }], tasks).length, 1);
    assert.throws(
        () => projectModels([{ definition: { ...saved.definition, name: 'Conflict' } }], tasks),
        /Conflicting/,
    );
});

test('annotation recommendations follow the classification graph rather than a task ID list', () => {
    const scope = { ...baseScope(), enabled: ['computer-vision'] };
    for (const id of ['box', 'polygon', 'mask', 'fixation', 'scanpath'])
        assert.equal(resourceEnabled(scope, 'annotator', id, false), true);
    assert.equal(
        resourceEnabled({ ...scope, enabled: ['objects'] }, 'annotator', 'scanpath', false),
        false,
    );
    assert.equal(
        resourceEnabled({ ...scope, enabled: ['attention'] }, 'annotator', 'box', false),
        false,
    );
});

test('external manifests cannot advertise unregistered runtime implementations', () => {
    const store = storage();
    installLibraryRecipes(store, 'a', [field]);
    for (const kind of [
        'node',
        'artifact-type',
        'artifact-presentation',
        'viewer',
        'viewer-inspector',
        'explorer',
        'model-provider',
    ]) {
        const fake = pkg('test.fake', [
            { kind, id: 'fake.runtime', name: 'Fake', classifications: [] },
        ]);
        assert.throws(() => installLibraryRecipes(store, 'a', [fake]), /Bundled runtime required/);
        assert.throws(() => adoptScopeRecipes(baseScope(), [fake]), /Bundled runtime required/);
    }
    assert.deepEqual(readRecipeLibrary(store, 'a'), [field]);
});

test('imported catalogue contributions must resolve to validated definitions or classifications', () => {
    const store = storage();
    for (const kind of [
        'model',
        'workflow',
        'evaluation',
        'viewer-profile',
        'annotator',
        'tool',
        'dataset-setup',
        'starter',
        'typo.resource',
        'example',
        'published-model',
    ]) {
        const fake = pkg('test.fake', [
            { kind, id: 'fake.resource', name: 'Fake', classifications: [] },
        ]);
        assert.throws(
            () => installLibraryRecipes(store, 'a', [fake]),
            /requires a definition|Bundled runtime required/,
        );
        assert.throws(
            () => adoptScopeRecipes(baseScope(), [fake]),
            /requires a definition|Bundled runtime required/,
        );
    }
    assert.equal(store.getItem(recipeLibraryKey('a')), null);
});
