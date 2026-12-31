// tests/integration/workspace/native-retirement.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AttentionService } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/attention-service.js';
import { initializeModelWorkspace } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/model-workspace.js';
import {
    modelCommands,
    modelView,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/model-state.js';
import { providerControls } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/provider-control-state.js';
import { selectGazeService } from '../../../app/src/recipes/packages/lyrelabs.attention-models/service-selection.js';
import { attentionSourceView } from '../../../app/src/recipes/packages/lyrelabs.attention-models/source-state.js';
import { workspaceRuntimes } from '../../../app/src/workspace/runtime.js';
import { WorkspaceConfiguration } from '../../../app/src/workspace/state/configuration.js';
import { readConfig, writeConfig } from '../../../app/src/workspace/state/properties.js';
import { settingsCommands, settingsView } from '../../../app/src/workspace/state/settings-state.js';
import { workspaceSelection } from '../../../app/src/workspace/state/workspace-selection.js';

const storage = () => {
    const data = new Map();
    return {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
    };
};

test('attention model and service roles initialize without a viewer or DOM and share one runtime', async () => {
    assert.equal(globalThis.document, undefined);
    globalThis.localStorage = storage();
    await Promise.all([
        workspaceRuntimes.activateRole('scientific-models'),
        workspaceRuntimes.activateRole('execution-service'),
    ]);
    const models = initializeModelWorkspace();
    assert.equal(workspaceRuntimes.state('gaze.workspace', 1), 'idle');
    assert.equal(attentionSourceView.snapshot.ready, false);
    assert.ok(JSON.parse(modelView.snapshot.specText).name);
    assert.equal(models.runtime.engine, undefined);
    assert.equal(initializeModelWorkspace(), models);
    const original = AttentionService.prototype.connect;
    try {
        const opener = async () => {
            throw Error('No real connection in this test');
        };
        selectGazeService(opener);
        AttentionService.prototype.connect = async function () {
            this.info = { reading: { name: 'Reader', backend: 'test' } };
            return this.info;
        };
        await models.connect();
        assert.equal(settingsView.snapshot.serverConnected, true);
        assert.equal(models.server, modelView.snapshot.deviceServer);
        providerControls.update({ mode: 'learned-reading' });
        assert.equal(models.refreshStatus().mode, 'learned-reading');
        assert.equal(modelView.snapshot.effectiveBackend, 'Active: test');
        await models.disconnect();
        assert.equal(models.server, null);
        assert.equal(providerControls.snapshot.mode, 'reading');
        assert.equal(modelView.snapshot.effectiveBackend, 'Active: CPU (reading heuristic)');
        assert.equal(workspaceRuntimes.state('gaze.workspace', 1), 'idle');
        const detach = models.attachViewer({
            beforeChange() {
                throw Error('Viewer changed');
            },
            resetPrediction() {},
            afterChange() {},
            async beforeDisconnect() {},
        });
        await assert.rejects(
            models.modelOperation(() => assert.fail('Must not start')),
            /Viewer changed/,
        );
        assert.equal(models.busy, false);
        assert.equal(modelView.snapshot.busy, false);
        detach();
        await models.modelOperation(() => {});
        assert.equal(models.busy, false);
        assert.equal(typeof modelCommands.install, 'function');
        let finish;
        AttentionService.prototype.connect = () =>
            new Promise((resolve) => {
                finish = resolve;
            });
        const connecting = models.connect();
        assert.ok(settingsView.snapshot.serverBusy);
        selectGazeService(async () => {
            throw Error('Different service');
        });
        finish({});
        await assert.rejects(connecting, /changed while connecting/);
        assert.equal(models.server, null);
        assert.equal(settingsView.snapshot.serverConnected, false);
    } finally {
        AttentionService.prototype.connect = original;
        selectGazeService(null);
        providerControls.update({ mode: 'free' });
    }
});

test('shared configuration owns property persistence even with a renderer attached and defers changes after import', async () => {
    const recipe = 'lyrelabs.attention-models';
    const props = (value) => ({ recipeProperties: { [recipe]: value } });
    const current = () => readConfig(store, 'properties').recipeProperties[recipe];
    const store = storage();
    globalThis.localStorage = store;
    globalThis.document = {
        documentElement: { dataset: {}, querySelector: () => null, classList: { toggle() {} } },
    };
    writeConfig(store, 'properties', {
        page: 'explore',
        ...props({ zoom: 2, sessionId: 'saved' }),
    });
    const config = new WorkspaceConfiguration(store);
    config.start();
    try {
        const handler = settingsCommands.theme;
        const unregister = config.register(recipe, () => ({ ...current(), zoom: 3 }));
        config.save();
        assert.equal(current().zoom, 3);
        assert.equal(settingsCommands.theme, handler);
        unregister();
        config.save(props({ modelId: 'model' }));
        assert.equal(current().modelId, 'model');
        await settingsCommands.importConfig(
            new Blob([
                JSON.stringify({
                    version: 1,
                    settings: { theme: 'light' },
                    properties: props({ zoom: 4, sessionId: 'imported' }),
                }),
            ]),
        );
        assert.equal(config.writable, false);
        workspaceSelection.selectPage('models');
        config.save(props({ sessionId: 'stale' }));
        settingsCommands.theme();
        assert.equal(current().sessionId, 'imported');
        assert.equal(current().zoom, 4);
        assert.equal(readConfig(store, 'settings').theme, 'light');
        assert.equal(settingsCommands.theme, handler);
    } finally {
        config.close();
        delete globalThis.document;
    }
});
