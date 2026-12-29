// tests/integration/evaluation/evaluator-recipes.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { installLibraryRecipes, libraryRecipeClosure } from '../../../app/src/catalogue/library.js';
import { comparisonReport } from '../../../app/src/evaluation/comparison-report.js';
import { defaultChart } from '../../../app/src/evaluation/dashboard.js';
import { evaluatorRecipe } from '../../../app/src/evaluation/definition.js';
import { availableEvaluationProtocols } from '../../../app/src/evaluation/protocols.js';
import {
    combineReports,
    metricIds,
    parseEvaluationRun,
    resultCSV,
    summarize,
} from '../../../app/src/evaluation/results.js';
import { metricGroup, scoreDirection } from '../../../app/src/evaluation/table-view.js';
import { parseLaboratoryDefinition } from '../../../app/src/projects/laboratory.js';
import {
    adoptScopeRecipes,
    createScopeClassification,
    initialTasks,
    installScopeRecipe,
    projectCatalogue,
    validateTasks,
} from '../../../app/src/projects/tasks.js';

const recipe = {
    schemaVersion: 1,
    id: 'test.evaluator',
    version: '1.0.0',
    name: 'Pilot evaluators',
    requires: [{ id: 'task.numeric', version: '1.0.0' }],
    contributes: [
        {
            kind: 'evaluation',
            id: 'pilot-numeric',
            name: 'Pilot numerical accuracy',
            classifications: ['numeric'],
            definition: {
                engine: 'comparison',
                metric: 'numeric',
                icon: 'chart',
                description: 'Aligned pilot outputs',
            },
        },
    ],
};
const storage = () => {
    const map = new Map();
    return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
};

test('installed evaluator is pinned, discovered through project scope and can be excluded', () => {
    const installed = installLibraryRecipes(storage(), 'account', [recipe]);
    const project = adoptScopeRecipes(
        { ...initialTasks(), enabled: ['numeric'] },
        libraryRecipeClosure(installed, recipe.id),
    );
    const protocol = availableEvaluationProtocols(project).find((p) => p.id === 'pilot-numeric');
    assert.equal(protocol.metric, 'numeric');
    assert.equal(protocol.name, 'Pilot numerical accuracy');
    assert.ok(
        availableEvaluationProtocols(validateTasks(JSON.parse(JSON.stringify(project)))).some(
            (p) => p.id === protocol.id,
        ),
    );
    assert.ok(
        !availableEvaluationProtocols({ ...project, enabled: ['speech'] }).some(
            (p) => p.id === protocol.id,
        ),
    );
    assert.ok(
        !availableEvaluationProtocols({
            ...project,
            exclude: [{ kind: 'evaluation', id: protocol.id }],
        }).some((p) => p.id === protocol.id),
    );
    assert.ok(
        !availableEvaluationProtocols({
            ...initialTasks(),
            exclude: [{ kind: 'evaluation', id: 'numeric' }],
        }).length,
    );
});

test('invalid evaluator metric, executable definition and native-engine impersonation are rejected', () => {
    for (const patch of [
        { metric: '__proto__' },
        { execute: 'https://example.com/code.js' },
        { engine: 'attention', metric: undefined },
        { metric: 'not-a-metric' },
        { icon: 'unknown' },
    ]) {
        const bad = structuredClone(recipe);
        bad.contributes[0].definition = JSON.parse(
            JSON.stringify({ ...bad.contributes[0].definition, ...patch }),
        );
        assert.throws(() => installLibraryRecipes(storage(), 'account', [bad]), /evaluator/);
    }
});

test('aggregate metrics retain corpus counts, identity, provenance and use common report/dashboard format', async () => {
    const model = {
        name: 'Model',
        model: 'model@1',
        output: { node: 'node', port: 'output' },
        samples: [{ name: 'sample', hash: 'a'.repeat(64), run: 'run', flowHash: 'b'.repeat(64) }],
    };
    const report = await comparisonReport(
        { id: 'pilot', name: 'Pilot', metric: 'classification' },
        '["cat","dog","dog"]',
        [
            { name: 'Same label', values: '["cat","cat","dog"]' },
            { name: 'Same label', values: '["cat","dog","dog"]' },
        ],
        [model, model],
    );
    assert.equal(report.unit, 'aggregate');
    assert.equal(report.rows.length, 2);
    assert.equal(report.rows[0].metrics.accuracy, 2 / 3);
    assert.equal(report.rows[1].metrics.accuracy, 1);
    assert.equal(report.rows[0].details.results.count, 3);
    assert.equal(report.rows[0].details.results.classes.length, 2);
    assert.deepEqual(report.rows[0].details.provenance, model);
    assert.notEqual(report.rows[0].modelKey, report.rows[1].modelKey);
    assert.equal(report.rows[0].reference, report.rows[1].reference);
    assert.match(report.rows[0].reference, /^[a-f0-9]{64}$/);
    assert.deepEqual(metricIds(report.rows), ['accuracy', 'macroF1']);
    assert.equal(summarize(report.rows, 'accuracy')[0].n, 1);
    const saved = {
        ...report,
        dashboard: {
            schema: 1,
            aggregation: 'comparison',
            summaryLayout: 'matrix',
            charts: [defaultChart('accuracy')],
        },
    };
    assert.deepEqual(parseEvaluationRun(JSON.stringify(saved)), saved);
    assert.match(resultCSV(report.rows), /Accuracy/);
    assert.throws(() => combineReports(report, report), /same evaluation/);
    assert.throws(
        () =>
            parseEvaluationRun(
                JSON.stringify({ ...report, rows: [report.rows[0], report.rows[0]] }),
            ),
        /aggregate/,
    );
    await assert.rejects(
        comparisonReport(
            { id: 'pilot', name: 'Pilot', metric: 'classification' },
            '["a"]',
            [{ name: 'A', values: '["a"]' }],
            [model, model],
        ),
        /provenance/,
    );
});

test('common result metrics preserve directions and exact corpus aggregation', async () => {
    const cases = [
        ['numeric', '[1,2,3]', '[1,4,3]', 'mae', 2 / 3, 'min'],
        ['segmentation', '[0,1,1,0]', '[0,1,0,0]', 'iou', 0.5, 'max'],
        ['transcription', '["hello world","one"]', '["hello","one"]', 'wer', 1 / 3, 'min'],
    ];
    for (const [metric, truth, values, key, expected, direction] of cases) {
        const run = await comparisonReport({ id: metric, name: metric, metric }, truth, [
            { name: 'Model', values },
        ]);
        assert.equal(run.rows[0].metrics[key], expected);
        assert.equal(scoreDirection(key), direction);
        assert.notEqual(metricGroup(key), 'Scanpath');
        assert.equal(parseEvaluationRun(JSON.stringify(run)).unit, 'aggregate');
    }
});

test('project evaluator authoring preserves classification dependencies and other project fields', () => {
    const original = createScopeClassification(
        { ...initialTasks(), enabled: ['numeric'] },
        'research-project',
        'pilot-research',
        'Pilot research',
        ['numeric'],
    );
    const recipe = evaluatorRecipe(
        'evaluator.authored',
        'Pilot overlap',
        'Compare binary pixels',
        'segmentation',
        ['numeric', 'pilot-research'],
        projectCatalogue(original).recipes,
    );
    assert.deepEqual(recipe.requires, [
        { id: 'task.numeric', version: '1.0.0' },
        { id: 'project.pilot-research', version: '1.0.0' },
    ]);
    const tasks = installScopeRecipe(original, recipe);
    assert.deepEqual(tasks.enabled, original.enabled);
    const project = parseLaboratoryDefinition({
        schemaVersion: 1,
        workspace: { id: 'standalone', version: 1 },
        workflow: null,
        tasks,
    });
    const restored = parseLaboratoryDefinition(JSON.parse(JSON.stringify(project)));
    assert.ok(
        availableEvaluationProtocols(restored.tasks).some(
            (p) => p.id === 'evaluator.authored' && p.metric === 'segmentation',
        ),
    );
    assert.throws(
        () =>
            evaluatorRecipe(
                'bad',
                'Bad',
                'Bad',
                'numeric',
                ['missing'],
                projectCatalogue(original).recipes,
            ),
        /Unknown evaluator classification/,
    );
});
