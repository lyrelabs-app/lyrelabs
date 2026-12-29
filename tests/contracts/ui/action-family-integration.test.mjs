// tests/contracts/ui/action-family-integration.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { pluginActions } from '../../../app/src/plugin-host/catalogue.js';
import { initialTasks, projectResourceFilter } from '../../../app/src/projects/tasks.js';

const source = (p) => readFileSync(p, 'utf8');
test('Explore declares a single datasets family with primary sample picker and plugin menu actions', () => {
    const s = source('src/components/workspace/ExplorePage.tsx');
    assert.equal((s.match(/<ActionMenu\s+icon="dataset"/g) || []).length, 1);
    assert.equal((s.match(/<IconButton\s+icon="dataset"/g) || []).length, 0);
    assert.match(s, /primary=\{\{\s*id:\s*'choose-sample'/);
    assert.match(s, /slot="explore.toolbar"\s+family="datasets"\s+menuItem/);
    assert.match(s, /slot="explore.sample"\s+family="datasets"\s+menuItem/);
    assert.match(s, /slot="explore.toolbar"\s+excludeFamily="datasets"/);
    assert.match(s, /excludeFamily="datasets"\s+input=/);
    const browse = pluginActions('explore.toolbar', ['datasets']).filter(
        (x) => x.action.family === 'datasets',
    );
    const add = pluginActions('explore.sample', ['datasets']).filter(
        (x) => x.action.family === 'datasets',
    );
    assert.deepEqual(
        browse.map((x) => x.action.id),
        ['browse'],
    );
    assert.deepEqual(
        add.map((x) => x.action.id),
        ['add'],
    );
    assert.equal(pluginActions('explore.toolbar', []).length, 0);
});
test('shared headers use one disclosure for fixed and responsive secondary commands', () => {
    const viewer = source('src/components/workspace/Viewer.tsx');
    assert.match(viewer, /overflowActions=\{\s*\(?close\)?\s*=>/);
    assert(!viewer.includes('<ToolbarMenu'));
    for (const path of [
        'src/components/flows/FlowPage.tsx',
        'src/components/evaluation/MetricChart.tsx',
        'packages/scene-editor/src/EnvironmentEditor.tsx',
        'packages/plugins/datasets/src/components/NativeDatasetEditor.tsx',
        'packages/scene-editor/src/Scene3DEditor.tsx',
    ])
        assert(source(path).includes('overflowActions='), path);
});

test('Flow metadata and import formats are action families rather than duplicate commands', () => {
    const flow = source('src/components/flows/FlowPage.tsx');
    const menu = source('src/components/flows/FlowSourceMenu.tsx');
    const studio = source('src/components/circuits/CircuitStudio.tsx');
    assert.match(flow, /<FlowSourceMenu\s/);
    assert.match(studio, /<FlowSourceMenu\s+circuit/);
    assert.doesNotMatch(studio, /<Modal/);
    assert.match(menu, /<ActionMenu\s+icon="import"/);
    assert.match(menu, /id: 'link-source',[\s\S]*?!canLinkSource/);
    assert.match(menu, /flow\?\.source\?\.linkedOriginal[\s\S]*?id: 'reopen-linked-source'/);
    assert.match(menu, /importers\.list\(\)/);
    const visible = projectResourceFilter(initialTasks(undefined, ['electrical-circuits']));
    const [action] = pluginActions('flow-schematic', ['circuits'], undefined, visible);
    assert.equal(action.action.page, 'circuits');
    assert.equal(action.action.icon, 'circuit');
    assert.equal(action.action.command, 'edit-circuit');
    assert.deepEqual(pluginActions('flow-schematic', [], undefined, visible), []);
    const home = pluginActions('explore.home', ['circuits'], undefined, visible);
    assert.equal(home.filter((item) => item.action.command === 'edit-circuit').length, 1);
    assert.match(flow, /<ActionMenu\s+icon="pencil"\s+label=\{uiText\('Edit flow'\)\}/);
    assert.match(flow, /id: 'execution',\s*label: uiText\(\s*'Execution configuration',?\s*\)/);
    assert.ok(!flow.includes('flowSourceImportLabel(flowImporters)'));
});
