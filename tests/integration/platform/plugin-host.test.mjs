// tests/integration/platform/plugin-host.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    installedPluginIds,
    pluginActions,
    pluginPageEnabled,
    registry,
} from '../../../app/src/plugin-host/catalogue.js';
import { pluginSettingKey, validPluginSetting } from '../../../app/src/plugin-host/contracts.js';
import { PluginRegistry } from '../../../app/src/plugin-host/registry.js';
import { PluginRuntime } from '../../../app/src/plugin-host/runtime.js';
import { contentPages } from '../../../app/src/workspace/pages.js';

const manifest = (id, requires = []) => ({
    id,
    name: id,
    apiVersion: 1,
    description: '',
    version: '1.0.0',
    icon: 'code',
    requires,
    pages: [{ id, label: id, title: id, icon: 'code', order: 50 }],
    commands: [{ id: 'open', label: 'Open' }],
});

test('plugin discovery contributes navigation and filters unavailable packages without dropping other plugins', () => {
    const installed = registry.list();
    for (const plugin of installed) {
        assert(installedPluginIds([plugin.id, 'uninstalled']).includes(plugin.id));
        for (const page of plugin.pages ?? []) {
            assert(contentPages.includes(page.id));
            assert(!pluginPageEnabled(page.id, []));
            assert(pluginPageEnabled(page.id, [plugin.id]));
        }
    }
    assert(!pluginPageEnabled('explore', []));
    assert(!pluginPageEnabled('missing', ['missing']));
    assert.deepEqual(installedPluginIds(['uninstalled']), []);
});

test('scoped lazy activation resolves dependencies, deduplicates loading and disposes in reverse order', async () => {
    const entries = new PluginRegistry();
    entries.register(manifest('base'));
    entries.register(manifest('editor', ['base']));
    const calls = [],
        pages = [];
    const loader = (id) => async () => {
        calls.push(`load:${id}`);
        return {
            activate(scope) {
                calls.push(`activate:${id}`);
                scope.onDispose(() => calls.push(`dispose:${id}`));
            },
            commands: { open: (_, scope) => scope.openPage(id) },
        };
    };
    const host = new PluginRuntime(
        entries,
        { base: loader('base'), editor: loader('editor') },
        (page) => pages.push(page),
    );
    host.setEnabled(['editor']);
    assert.deepEqual(calls, []);
    const pending = host.load('editor');
    assert.equal(pending, host.load('editor'));
    await pending;
    await host.invoke('editor', 'open');
    assert.deepEqual(pages, ['editor']);
    assert.deepEqual(calls, ['load:base', 'activate:base', 'load:editor', 'activate:editor']);
    host.setEnabled([]);
    assert.deepEqual(calls.slice(-2), ['dispose:editor', 'dispose:base']);
    await assert.rejects(host.invoke('editor', 'open'), /unavailable/);
    await assert.rejects(host.invoke('editor', 'unknown'), /Unknown plugin command/);
});

test('disabling a pending activation prevents stale commands and releases late registrations', async () => {
    const entries = new PluginRegistry();
    entries.register(manifest('editor'));
    let finish, started;
    const start = new Promise((resolve) => {
        started = resolve;
    });
    const wait = new Promise((resolve) => {
        finish = resolve;
    });
    let released = 0,
        ran = 0;
    const host = new PluginRuntime(
        entries,
        {
            editor: async () => ({
                async activate(scope) {
                    started();
                    await wait;
                    scope.onDispose(() => released++);
                },
                commands: { open: () => ran++ },
            }),
        },
        () => {},
    );
    host.setEnabled(['editor']);
    const task = host.invoke('editor', 'open');
    const rejected = assert.rejects(task);
    await start;
    host.dispose();
    finish();
    await rejected;
    assert.equal(released, 1);
    assert.equal(ran, 0);
});

test('plugin settings are scoped and validate typed values', () => {
    assert.notEqual(pluginSettingKey('editor', 'size'), pluginSettingKey('datasets', 'size'));
    const definition = { type: 'number', min: 6, max: 120, step: 1 };
    assert(validPluginSetting(definition, 24));
    for (const value of [NaN, '24', 0, 121, 6.2]) assert(!validPluginSetting(definition, value));
    assert(validPluginSetting({ type: 'select', options: [{ value: 'a' }] }, 'a'));
    assert(!validPluginSetting({ type: 'select', options: [{ value: 'a' }] }, 'b'));
});

test('disabled plugins contribute no actions; resource actions match their declared kind', () => {
    assert.deepEqual(pluginActions('explore.sample', []), []);
    assert.equal(pluginActions('explore.sample', ['datasets'])[0].action.dialog, 'add-sample');
    assert.deepEqual(pluginActions('session.resource', ['datasets'], 'model'), []);
    assert.equal(
        pluginActions('session.resource', ['datasets'], 'dataset')[0].action.command,
        'open-resource',
    );
});

test('optional page guards veto requested disable without forcing a plugin dependency', async () => {
    const entries = new PluginRegistry();
    entries.register(manifest('editor'));
    entries.register(manifest('other'));
    const host = new PluginRuntime(entries, {}, () => {});
    host.setEnabled(['editor', 'other']);
    let asked = 0;
    const unregister = host.registerDisableGuard('editor', () => {
        asked++;
        return false;
    });
    assert.equal(await host.canSetEnabled(['editor', 'other']), true);
    assert.equal(asked, 0);
    assert.equal(await host.canSetEnabled(['other']), false);
    assert.equal(asked, 1);
    unregister();
    assert.equal(await host.canSetEnabled(['other']), true);
    host.setEnabled(['other']);
    host.setEnabled(['editor', 'other']);
    host.registerDisableGuard('editor', () => false);
    host.dispose();
    host.setEnabled(['editor']);
    assert.equal(await host.canSetEnabled([]), true);
});
