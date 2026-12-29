// tests/unit/platform/recipe-catalogue.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { builtinCatalogue } from '../../../app/src/catalogue/builtins.js';
import { ResourceCatalogue } from '../../../app/src/catalogue/catalogue.js';
import { definitionHandlers } from '../../../app/src/catalogue/definitions.js';

const recipe = (id, contributes, requires = []) => ({
    schemaVersion: 1,
    id,
    version: '1.0.0',
    name: id,
    contributes,
    requires,
});
test('GRoute datasets use the gaze study and vision filters', () => {
    assert(!builtinCatalogue.recipes.some((r) => r.contributes.some((c) => c.id === 'groute')));
    for (const task of ['attention', 'gaze-control', 'computer-vision', 'gaze-studies']) {
        const results = builtinCatalogue.query({ selected: [task] }, 'example');
        assert.equal(
            results.filter(
                (r) => r.id === 'pilots/protocol/groute/evidenceshift-pilot/manifest.json',
            ).length,
            1,
        );
    }
    assert.equal(
        builtinCatalogue
            .query({ selected: ['series'] }, 'example')
            .filter((r) => r.id.includes('/protocol/groute/')).length,
        0,
    );
    assert.equal(
        builtinCatalogue
            .query({ selected: ['attention', 'gaze-control', 'gaze-studies'] }, 'example')
            .filter((r) => r.id.includes('/protocol/groute/')).length,
        4,
    );
});
test('narrow research scope includes ancestor resources but never sibling projects or tasks', () => {
    const c = new ResourceCatalogue(
        [
            ...builtinCatalogue.recipes,
            recipe('test.sibling', [
                { kind: 'research-project', id: 'other', name: 'Other', parents: ['attention'] },
                {
                    kind: 'dataset',
                    id: 'other.data',
                    name: 'Other data',
                    classifications: ['other'],
                },
            ]),
        ],
        definitionHandlers,
    );
    assert.ok(c.query({ selected: ['gaze-studies'] }, 'published-model').length);
    assert.equal(c.query({ selected: ['gaze-studies'] }, 'dataset').length, 0);
    assert.ok(
        c
            .query({ selected: ['gaze-studies'] }, 'starter')
            .some((r) => r.id === 'ueyes-msinet-1s-fp16'),
    );
    assert.ok(
        !c
            .query({ selected: ['gaze-studies'] }, 'starter')
            .some((r) => r.id === 'yolox-nano' || r.id === 'detections'),
    );
    assert.equal(c.query({ selected: ['computer-vision'] }, 'dataset').length, 1);
});
test('recipe validation rejects duplicates, illegal edges, unknown dependencies, cycles and executable metadata', () => {
    const base = recipe('test.field', [{ kind: 'field', id: 'f', name: 'Field', parents: [] }]);
    assert.throws(() => new ResourceCatalogue([base, base]), /Duplicate/);
    assert.throws(
        () =>
            new ResourceCatalogue([
                recipe('invalid', [{ kind: 'task', id: 't', name: 'Task', parents: ['t'] }]),
            ]),
        /edge/,
    );
    assert.throws(
        () => new ResourceCatalogue([recipe('a', [], [{ id: 'b', version: '1.0.0' }])]),
        /Missing/,
    );
    assert.throws(
        () =>
            new ResourceCatalogue([
                recipe('a', [], [{ id: 'b', version: '1.0.0' }]),
                recipe('b', [], [{ id: 'a', version: '1.0.0' }]),
            ]),
        /cycle/,
    );
    assert.throws(
        () =>
            new ResourceCatalogue([
                recipe('bad', [
                    {
                        kind: 'viewer',
                        id: 'v',
                        name: 'V',
                        classifications: [],
                        entrypoint: 'https://bad.test/code.js',
                    },
                ]),
            ]),
        /Unsupported/,
    );
});
test('explicit inclusions, exclusions and open resource kinds are deterministic', () => {
    const r = { kind: 'new-scientific-kind', id: 'a', name: 'A', classifications: ['attention'] };
    const c = new ResourceCatalogue(
        [...builtinCatalogue.recipes, recipe('new', [r])],
        definitionHandlers,
    );
    assert.deepEqual(c.query({ selected: [], include: [r] }, r.kind), [r]);
    assert.deepEqual(c.query({ selected: ['attention'], include: [r], exclude: [r] }, r.kind), []);
});

import { parseLaboratoryDefinition, withWorkflow } from '../../../app/src/projects/laboratory.js';
import {
    createScopeClassification,
    installScopeRecipe,
    installScopeRecipes,
    resourceEnabled,
    taskGroups,
    validateTasks,
} from '../../../app/src/projects/tasks.js';
import { instantiateTemplate } from '../../../app/src/projects/templates.js';
import { standaloneWorkspace } from '../../../app/src/recipes/workspace.js';

test('all existing page resource predicates use field and research project scope', () => {
    const config = { enabled: ['gaze-studies'], custom: [], additions: {} };
    assert.ok(
        resourceEnabled(
            config,
            'example',
            'pilots/protocol/groute/evidenceshift-pilot/manifest.json',
            false,
        ),
    );
    assert.ok(resourceEnabled(config, 'published-model', 'eyeformer', false));
    assert.equal(resourceEnabled(config, 'starter', 'yolox-nano'), false);
    assert.ok(taskGroups(config).includes('vision'));
    assert.ok(
        resourceEnabled(
            { ...config, enabled: ['computer-vision'] },
            'starter',
            'yolox-nano',
            false,
        ),
    );
    assert.equal(
        resourceEnabled(
            { ...config, exclude: [{ kind: 'published-model', id: 'eyeformer' }] },
            'published-model',
            'eyeformer',
        ),
        false,
    );
    assert.ok(
        resourceEnabled(
            { ...config, include: [{ kind: 'starter', id: 'yolox-nano' }] },
            'starter',
            'yolox-nano',
            false,
        ),
    );
});
test('custom field, task and research project persist atomically with project definition', () => {
    let cfg = { enabled: [], custom: [], additions: {} };
    cfg = createScopeClassification(cfg, 'field', 'field.custom', 'My field', []);
    cfg = createScopeClassification(
        cfg,
        'task',
        'task.custom',
        'My task',
        ['field.custom'],
        ['vision'],
    );
    cfg = createScopeClassification(cfg, 'research-project', 'research.custom', 'My research', [
        'task.custom',
    ]);
    cfg = installScopeRecipe(
        cfg,
        recipe('custom.resources', [
            {
                kind: 'model',
                id: 'my-model@1',
                name: 'My model',
                classifications: ['research.custom'],
            },
        ]),
    );
    cfg = validateTasks({ ...cfg, enabled: ['field.custom'] });
    assert.ok(resourceEnabled(cfg, 'model', 'my-model@1', false));
    assert.equal(resourceEnabled({ ...cfg, enabled: [] }, 'model', 'my-model@1'), false);
    const definition = parseLaboratoryDefinition({ ...instantiateTemplate('vision'), tasks: cfg });
    assert.deepEqual(definition.tasks, cfg);
    assert.deepEqual(withWorkflow(definition, standaloneWorkspace, definition.workflow).tasks, cfg);
    assert.deepEqual(
        installScopeRecipes({ enabled: [], custom: [], additions: {} }, cfg.recipes).recipes,
        cfg.recipes,
    );
    assert.throws(
        () =>
            installScopeRecipes(cfg, [
                recipe('broken', [
                    { kind: 'task', id: 'broken', name: 'Broken', parents: ['missing'] },
                ]),
            ]),
        /edge/,
    );
    assert.equal(cfg.recipes.length, 4);
});

test('scope narrowing replaces only ancestor or descendant selections', () => {
    const c = builtinCatalogue;
    assert.deepEqual(c.select({ selected: ['computer-vision', 'speech'] }, 'attention', true), [
        'speech',
        'attention',
    ]);
    assert.deepEqual(
        c.select({ selected: ['attention', 'gaze-control', 'speech'] }, 'gaze-studies', true),
        ['speech', 'gaze-studies'],
    );
    assert.deepEqual(c.select({ selected: ['gaze-studies', 'speech'] }, 'computer-vision', true), [
        'speech',
        'computer-vision',
    ]);
    assert.deepEqual(c.select({ selected: ['attention', 'objects'] }, 'attention', false), [
        'objects',
    ]);
});
