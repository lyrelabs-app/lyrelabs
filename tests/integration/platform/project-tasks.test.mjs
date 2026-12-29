// tests/integration/platform/project-tasks.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { batchAnnotations } from '../../../app/src/annotations/batch.js';
import {
    parseLaboratoryDefinition,
    projectWorkspace,
    withWorkflow,
} from '../../../app/src/projects/laboratory.js';
import {
    datasetExampleEnabled,
    initialTasks,
    resourceEnabled,
    taskGroups,
    validateTasks,
} from '../../../app/src/projects/tasks.js';
import { instantiateTemplate } from '../../../app/src/projects/templates.js';
import { standaloneWorkspace } from '../../../app/src/recipes/workspace.js';
import { SampleTabStore } from '../../../app/src/viewers/sample-tabs.js';

const base = () => ({ enabled: [], custom: [], additions: {} });
test('tasks combine resource memberships across catalogue kinds; disabling a task removes exclusive assignments', () => {
    const cfg = {
        ...base(),
        enabled: ['attention', 'series'],
        additions: {
            attention: [
                { kind: 'model', id: 'a@1' },
                { kind: 'dataset', id: 'a' },
                { kind: 'flow', id: 'f' },
            ],
            series: [
                { kind: 'model', id: 'a@1' },
                { kind: 'model', id: 'b@1' },
            ],
        },
    };
    assert.ok(taskGroups(cfg).includes('signals'));
    assert.ok(resourceEnabled(cfg, 'evaluation', 'attention', false));
    for (const [kind, id] of [
        ['model', 'a@1'],
        ['dataset', 'a'],
        ['flow', 'f'],
    ])
        assert.ok(resourceEnabled(cfg, kind, id, false));
    const disabled = { ...cfg, enabled: ['series'] };
    assert.ok(resourceEnabled(disabled, 'model', 'a@1', false));
    assert.equal(resourceEnabled(disabled, 'dataset', 'a'), false);
    assert.equal(resourceEnabled(disabled, 'flow', 'f'), false);
    assert.ok(resourceEnabled(disabled, 'model', 'unassigned'));
    const example = {
        group: 'Arbitrary display name',
        path: 'pilots/protocol/groute/evidenceshift-pilot/manifest.json',
        toolGroups: ['protocol'],
    };
    assert.ok(datasetExampleEnabled(cfg, example));
    assert.equal(datasetExampleEnabled(disabled, example), false);
    assert.ok(datasetExampleEnabled({ ...disabled, enabled: ['evidence'] }, example));
});
test('custom task definitions and resource assignments survive laboratory validation and workflow updates', () => {
    const tasks = validateTasks({
        ...base(),
        enabled: ['custom-science'],
        custom: [
            {
                id: 'custom-science',
                name: 'My experiment',
                groups: ['vision'],
                resources: [
                    { kind: 'viewer', id: 'spatial' },
                    { kind: 'evaluation', id: 'attention' },
                ],
            },
        ],
        additions: { 'custom-science': [{ kind: 'model', id: 'my-model@1' }] },
    });
    const definition = parseLaboratoryDefinition({ ...instantiateTemplate('vision'), tasks });
    assert.deepEqual(definition.tasks, tasks);
    assert.deepEqual(
        withWorkflow(definition, standaloneWorkspace, definition.workflow).tasks,
        tasks,
    );
    assert.ok(resourceEnabled(tasks, 'viewer', 'spatial', false));
    assert.throws(() => validateTasks({ ...tasks, enabled: ['unknown'] }), /Unknown/);
    assert.throws(() => validateTasks({ ...tasks, additions: { unknown: [] } }), /Unknown/);
    assert.ok(initialTasks('signals').enabled.includes('series'));
    assert.equal(
        projectWorkspace(
            { getItem: () => JSON.stringify(definition) },
            { userId: 'a', projectId: 'p' },
        ).capabilities.length,
        0,
    );
});
const cat = { id: 'car', name: 'Car', color: '#123456' };
const item = (id, timeMs) => ({
    id,
    assetHash: 'a'.repeat(64),
    geometry: {
        type: 'box',
        points: [
            [0.1, 0.1],
            [0.3, 0.3],
        ],
    },
    label: 'old',
    timeMs,
});
test('batch edits are atomic, validate every selected record, preserve originals and reject out-of-range shifts', () => {
    const items = [item('one', 100), item('two', 200), item('three', 300)];
    const rules = [
        { geometry: 'box', multiple: false, extensible: false, required: true, categories: [cat] },
    ];
    assert.throws(
        () => batchAnnotations(items, ['one', 'two'], { type: 'label', label: 'new' }, rules),
        /category/,
    );
    const tagged = batchAnnotations(
        items,
        ['one', 'two'],
        { type: 'categories', categories: [cat] },
        rules,
    );
    assert.equal(tagged[1].categories[0].id, 'car');
    assert.equal(items[0].categories, undefined);
    assert.equal(
        batchAnnotations(tagged, ['one', 'two'], { type: 'label', label: 'new' }, rules)[1].label,
        'new',
    );
    assert.throws(
        () =>
            batchAnnotations(items, ['one', 'two'], {
                type: 'shift',
                axis: 'time',
                extent: 250,
                delta: 100,
            }),
        /range|time|duration/i,
    );
    assert.deepEqual(
        batchAnnotations(items, ['one', 'two'], {
            type: 'shift',
            axis: 'time',
            extent: 1000,
            delta: 100,
        }).map((a) => a.timeMs),
        [200, 300, 300],
    );
    assert.equal(batchAnnotations(items, ['one', 'three'], { type: 'remove' }).length, 1);
});
test('tab order and grouped close keep the active tab or choose the nearest survivor', () => {
    const tabs = new SampleTabStore();
    for (const key of ['a', 'b', 'c', 'd'])
        tabs.open(key, { name: key, mime: 'image/png', blob: new Blob() }, []);
    assert.ok(tabs.move('c', -1));
    assert.deepEqual(
        tabs.list().map((t) => t.key),
        ['a', 'c', 'b', 'd'],
    );
    assert.equal(tabs.closeMany(['a', 'd'], 'b').key, 'b');
    assert.equal(tabs.closeMany(['b'], 'b').key, 'c');
    assert.equal(tabs.closeMany(['c'], 'c'), undefined);
});
