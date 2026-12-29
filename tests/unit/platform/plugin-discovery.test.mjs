// tests/unit/platform/plugin-discovery.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { coreCapabilities } from '../../../app/src/capabilities/core.js';
import {
    contributionVisible,
    pluginActions,
    registry,
} from '../../../app/src/plugin-host/catalogue.js';
import { initialTasks, projectResourceFilter } from '../../../app/src/projects/tasks.js';
import { walkthroughTargets } from '../../../app/src/projects/walkthrough-targets.js';
import { WorkspaceSelection } from '../../../app/src/workspace/state/workspace-selection.js';

test('page access notifies mounted tools when only a neighbouring destination changes', () => {
    const selection = new WorkspaceSelection();
    selection.restrictPages(['explore', 'flows'], 'explore');
    const states = [];
    const unsubscribe = selection.subscribePages(() => states.push(selection.availablePages()));
    selection.restrictPages(['explore', 'flows', 'ide'], 'explore');
    selection.restrictPages(['explore', 'flows', 'ide'], 'explore');
    selection.restrictPages(['explore', 'flows'], 'explore');
    assert.equal(selection.workspacePage, 'explore');
    unsubscribe();
    selection.restrictPages(['explore'], 'explore');
    assert.deepEqual(states, [
        ['explore', 'flows', 'ide', 'settings'],
        ['explore', 'flows', 'settings'],
    ]);
});

test('workspace actions require their provider and their destination page', () => {
    for (const owner of registry
        .list()
        .filter((p) => ['ide', 'datasets', 'environments', 'cad', 'circuits'].includes(p.id))) {
        for (const action of owner.actions) {
            assert.ok(
                owner.pages.some((p) => p.id === action.page),
                action.id,
            );
            const offered = (enabled, pages) =>
                pluginActions(action.slot, enabled, action.resourceKind, () => true, pages).some(
                    (item) => item.action.id === action.id && item.plugin === owner.id,
                );
            assert.ok(offered([owner.id], [action.page]), action.id);
            assert.equal(offered([], [action.page]), false, action.id);
            assert.equal(offered([owner.id], ['explore']), false, action.id);
        }
    }
});

test('walkthrough navigation and circuit targets obey page and resource visibility', () => {
    const visible = (...ids) => projectResourceFilter(initialTasks(undefined, ids, ['common']));
    for (const page of ['ide', 'datasets', 'environments']) {
        const nav = walkthroughTargets.find((t) => t.id === `navigation.${page}`);
        if (!nav) continue;
        assert.equal(contributionVisible(nav, visible(), ['flows']), false);
        assert.equal(contributionVisible(nav, visible(), [page]), true);
    }
    const circuits = walkthroughTargets.filter((t) => t.id.startsWith('environments.circuits.'));
    if (registry.list().some((p) => p.id === 'circuits')) assert.ok(circuits.length > 0);
    for (const target of circuits) {
        assert.equal(contributionVisible(target, visible('psychology'), ['circuits']), false);
        assert.equal(
            contributionVisible(target, visible('electrical-circuits'), ['circuits']),
            true,
        );
        assert.equal(contributionVisible(target, visible('electrical-circuits'), ['flows']), false);
    }
});

test('missing and disabled pages reject navigation, history and saved views', () => {
    const selection = new WorkspaceSelection();
    selection.restrictPages(['sessions', 'models'], 'explore');
    assert.equal(selection.workspacePage, 'sessions');
    selection.selectPage('flows', true);
    selection.restorePage('flows', 'editor');
    selection.selectPage('unknown', true);
    assert.equal(selection.workspacePage, 'sessions');
    selection.restrictPages([], 'explore');
    assert.equal(selection.workspacePage, '');
    assert.deepEqual(selection.availablePages(), ['settings']);
    selection.restrictPages(['sessions', 'flows'], 'flows');
    assert.equal(selection.workspacePage, 'flows');
    selection.restrictPages(['sessions'], 'flows');
    assert.equal(selection.workspacePage, 'sessions');
});

test('Flow tools can still validate a graph without the optional Flows page', async () => {
    const operations = coreCapabilities
        .capabilities()
        .filter(({ id }) => id.startsWith('core.flows.'));
    assert.equal(operations.find(({ id }) => id === 'core.flows.open_flow').page, 'flows');
    for (const name of ['run_flow', 'validate_flow', 'list_flows', 'list_importers'])
        assert.equal(operations.find(({ id }) => id === `core.flows.${name}`).page, undefined);
    const { newFlow } = await import('../../../app/src/flows/graph.js');
    const output = await coreCapabilities.invokeCapability(
        'core.flows.validate_flow',
        { flow: newFlow('Check') },
        {
            guard(page) {
                assert.equal(page, undefined);
            },
        },
    );
    assert.equal(JSON.parse(output).valid, true);
});
