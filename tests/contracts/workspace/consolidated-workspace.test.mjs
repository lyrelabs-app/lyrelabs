// tests/contracts/workspace/consolidated-workspace.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { availableEvaluationProtocols } from '../../../app/src/evaluation/protocols.js';
import { pluginPageEnabled, registry } from '../../../app/src/plugin-host/catalogue.js';
import { initialTasks } from '../../../app/src/projects/tasks.js';
import { navigationFor, workspaceRecipes } from '../../../app/src/recipes/workspace.js';
import { fittedViewport } from '../../../app/src/viewers/coordinates.js';

test('every laboratory template exposes one canonical workspace for viewing, models and evaluation', () => {
    const standard = ['explore', 'sessions', 'models', 'evaluation', 'flows', 'plugins'];
    const contributions = registry
        .list()
        .flatMap((plugin) =>
            (plugin.pages ?? []).map((page) => ({ page: page.id, owner: plugin.id })),
        );
    const expected = new Set(contributions.map(({ page }) => page));
    const baseline = navigationFor(workspaceRecipes[0]).map((page) => page.id);
    for (const recipe of workspaceRecipes) {
        const actual = navigationFor(recipe).map((page) => page.id);
        assert.deepEqual(actual, baseline);
        assert.equal(actual.length, expected.size);
        assert.deepEqual(new Set(actual), expected);
        assert.deepEqual(
            actual.filter((page) => standard.includes(page)),
            standard.filter((id) => expected.has(id)),
        );
        assert.deepEqual(
            actual.filter((page) => pluginPageEnabled(page, [])),
            [],
        );
    }
    for (const { page, owner } of contributions) {
        assert.equal(pluginPageEnabled(page, []), false);
        assert.equal(pluginPageEnabled(page, [owner]), true);
    }
    assert.equal(existsSync('src/components/samples/SamplesPage.tsx'), false);
    assert.equal(existsSync('src/components/evaluation/MetricsPage.tsx'), false);
    const viewer = readFileSync('src/components/workspace/ExplorePage.tsx', 'utf8');
    assert.match(viewer, /<Viewer\b/);
    assert.match(viewer, /<Inspector\b/);
    assert.match(viewer, /<Timeline\b/);
    assert.deepEqual(
        availableEvaluationProtocols({
            ...initialTasks(),
            enabled: ['attention', 'numeric', 'objects', 'speech'],
        }).map((p) => p.id),
        ['attention', 'numeric', 'classification', 'segmentation', 'transcription', 'detection'],
    );
});

test('annotation coordinates honor the original canvas letterboxing and scaling', () => {
    assert.deepEqual(fittedViewport(10, 20, 400, 400, 800, 400), {
        x: 10,
        y: 120,
        width: 400,
        height: 200,
    });
    assert.deepEqual(fittedViewport(10, 20, 400, 400, 400, 800), {
        x: 110,
        y: 20,
        width: 200,
        height: 400,
    });
    assert.equal(fittedViewport(0, 0, 0, 100, 100, 100), null);
});
