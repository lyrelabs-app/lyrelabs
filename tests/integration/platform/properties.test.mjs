// tests/integration/platform/properties.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { appConfig } from '../../../app/src/app-config.js';

import {
    parseConfig,
    readConfig,
    sanitizeConfig,
    WorkspacePersistence,
    writeConfig,
} from '../../../app/src/workspace/state/properties.js';

const recipe = 'lyrelabs.attention-models';
const props = (value) => ({ recipeProperties: { [recipe]: value } });
const attention = (value) => value.recipeProperties[recipe];
const memory = () => {
    const m = new Map();
    return { getItem: (k) => m.get(k), setItem: (k, v) => m.set(k, v) };
};
test('configuration ignores retired standalone settings and excludes credentials', () => {
    const s = memory();
    s.setItem('theme', 'light');
    s.setItem('modelBackend', 'webgpu');
    assert.equal(readConfig(s, 'settings').theme, appConfig.defaultTheme.palette);
    assert.equal(readConfig(s, 'settings').backend, 'wasm');
    const p = writeConfig(s, 'settings', {
        theme: 'light',
        backend: 'wasm',
        serverService: 'gaze-test',
        token: 'secret',
    });
    assert.equal(p.token, undefined);
    assert.deepEqual(readConfig(s, 'settings'), p);
});
test('properties are validated and ongoing operations are excluded', () => {
    const s = memory();
    const v = writeConfig(s, 'properties', {
        page: 'sessions',
        tab: 'layers',
        ...props({
            position: 234,
            zoom: 20,
            budget: '-1',
            recording: true,
            modelId: 'x',
            sessionId: 'my session',
        }),
    });
    assert.equal(attention(v).zoom, 4);
    assert.equal(attention(v).budget, '');
    assert.equal(attention(v).recording, undefined);
    assert.deepEqual(readConfig(s, 'properties'), v);
    assert.equal(sanitizeConfig('properties', { page: 'bad' }).page, 'explore');
});
test('import validates version and ignores retired HTTP settings', () => {
    assert.throws(() => parseConfig('{"version":2}'));
    const data = parseConfig(
        JSON.stringify({
            version: 1,
            settings: { serverUrl: 'https://example.com', token: 'x' },
            properties: props({ camera: 'continuous' }),
        }),
    );
    assert.equal(data.settings.serverService, '');
    assert.equal(data.settings.serverUrl, undefined);
    assert.equal(attention(data.properties).camera, 'continuous');
});

test('workspace persistence writes only changed sanitized sections', () => {
    const values = new Map();
    const writes = [];
    const storage = {
        getItem: (key) => values.get(key),
        setItem(key, value) {
            writes.push(key);
            values.set(key, value);
        },
    };
    const persistence = new WorkspacePersistence(storage);
    persistence.save({ theme: 'light', token: 'secret' }, props({ zoom: 1 }));
    persistence.save({ theme: 'light', token: 'changed' }, props({ zoom: 1 }));
    assert.equal(writes.length, 2);
    persistence.save({ theme: 'light' }, props({ zoom: 2 }));
    assert.deepEqual(writes, [
        'gaze-lens.settings.v1',
        'gaze-lens.properties.v1',
        'gaze-lens.properties.v1',
    ]);
    assert.equal(attention(readConfig(storage, 'properties'))?.zoom, 2);
    assert.equal(readConfig(storage, 'settings').token, undefined);
});

test('failed property write is retried without repeating the committed settings', () => {
    const writes = [];
    let fail = true;
    const persistence = new WorkspacePersistence({
        setItem(key) {
            if (key.includes('properties') && fail) throw Error('storage failure');
            writes.push(key);
        },
    });
    assert.throws(() => persistence.save({}, {}), /storage failure/);
    fail = false;
    persistence.save({}, {});
    assert.deepEqual(writes, ['gaze-lens.settings.v1', 'gaze-lens.properties.v1']);
});

test('dataset workspace selection persists alongside the plugins route', () => {
    const s = memory();
    for (const page of ['datasets', 'plugins']) {
        writeConfig(s, 'properties', { page });
        assert.equal(readConfig(s, 'properties').page, page);
    }
});

test('shared configuration import rejects changed accounts and preserves accepted config pending reload', async () => {
    const { installConfigurationCommands } = await import(
        '../../../app/src/workspace/state/configuration-commands.js'
    );
    const { settingsCommands, settingsView } = await import(
        '../../../app/src/workspace/state/settings-state.js'
    );
    const previous = globalThis.localStorage;
    const priorCommands = { ...settingsCommands };
    const storage = memory();
    globalThis.localStorage = storage;
    try {
        storage.setItem('lyrelabs-current-user', 'one');
        writeConfig(storage, 'properties', props({ zoom: 2 }));
        let deferred = 0;
        installConfigurationCommands({
            settings: () => ({}),
            properties: () => ({}),
            deferPersistence: () => {
                deferred++;
            },
        });
        const content = JSON.stringify({
            version: 1,
            settings: { theme: 'light' },
            properties: props({ zoom: 4 }),
        });
        await settingsCommands.importConfig({
            size: content.length,
            async text() {
                storage.setItem('lyrelabs-current-user', 'two');
                return content;
            },
        });
        assert.match(settingsView.snapshot.configStatus, /account changed/);
        assert.equal(deferred, 0);
        assert.equal(attention(readConfig(storage, 'properties'))?.zoom, undefined);
        storage.setItem('lyrelabs-current-user', 'one');
        assert.equal(attention(readConfig(storage, 'properties'))?.zoom, 2);
        await settingsCommands.importConfig(new File([content], 'config.json'));
        assert.equal(deferred, 1);
        assert.equal(attention(readConfig(storage, 'properties'))?.zoom, 4);
        assert.equal(readConfig(storage, 'settings').theme, 'light');
        assert.match(settingsView.snapshot.configStatus, /Reload/);
    } finally {
        Object.assign(settingsCommands, priorCommands);
        globalThis.localStorage = previous;
    }
});
