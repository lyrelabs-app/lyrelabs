// tests/integration/platform/recipe-config.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    accountRecipes,
    DISABLED_STORAGE_CONFIGS,
    ENDPOINT_PREFIX,
    GROUP_PREFIX,
    parseRecipeImport,
    SERVICE_PREFIX,
    STORAGE_CONFIGS,
    serviceTransportLabel,
    updateAccountRecipes,
} from '../../../app/src/types/service-config.js';

const storage = {
    id: 'garage',
    name: 'Garage',
    enabled: true,
    transportConfig: { type: 'webrtc', roomId: 'room', contentLength: true },
};
const service = {
    id: 'media',
    name: 'Media',
    enabled: true,
    protocol: 'media-execution/1',
    transportConfig: { type: 'websocket', url: 'ws://localhost:9072/ws' },
};
test('reads legacy string storage settings and upstream disabled list, disabled wins', () => {
    const data = {
        [STORAGE_CONFIGS]: JSON.stringify([storage]),
        [DISABLED_STORAGE_CONFIGS]: [{ ...storage, enabled: false }],
        [SERVICE_PREFIX + service.id]: service,
    };
    assert.deepEqual(
        accountRecipes(data).map((r) => r.id),
        ['media'],
    );
    assert.deepEqual(
        accountRecipes(data, true).map((r) => [r.id, r.enabled]),
        [
            ['garage', false],
            ['media', true],
        ],
    );
});
test('storage enable, disable, update and remove follow upstream separate list semantics', () => {
    const a = parseRecipeImport(JSON.stringify(storage), 'storage')[0];
    assert.equal(a.transportConfig.contentLength, true);
    let data = updateAccountRecipes({ unrelated: 'retain' }, [a]);
    assert.equal(data[STORAGE_CONFIGS].length, 1);
    data = updateAccountRecipes(data, [{ ...a, enabled: false }]);
    assert.equal(data[STORAGE_CONFIGS].length, 0);
    assert.equal(data[DISABLED_STORAGE_CONFIGS].length, 1);
    assert.equal(accountRecipes(data).length, 0);
    data = updateAccountRecipes(data, [{ ...a, name: 'Updated', enabled: true }]);
    assert.equal(data[DISABLED_STORAGE_CONFIGS].length, 0);
    assert.equal(accountRecipes(data)[0].name, 'Updated');
    data = updateAccountRecipes(data, [a], true);
    assert.equal(accountRecipes(data, true).length, 0);
    assert.equal(data.unrelated, 'retain');
});
test('batch recipe import validates all entries before returning, rejects duplicate and mismatched types', () => {
    assert.equal(
        parseRecipeImport(JSON.stringify([service, { ...service, id: 'second' }]), 'service')
            .length,
        2,
    );
    assert.throws(
        () => parseRecipeImport(JSON.stringify([service, service]), 'service'),
        /Duplicate/,
    );
    assert.throws(
        () =>
            parseRecipeImport(
                JSON.stringify([service, { ...service, id: 'bad', protocol: '' }]),
                'service',
            ),
        /protocol/,
    );
    assert.throws(
        () => parseRecipeImport(JSON.stringify({ ...service, kind: 'service' }), 'storage'),
        /type/,
    );
    assert.throws(
        () =>
            parseRecipeImport(
                JSON.stringify({
                    ...service,
                    transportConfig: { type: 'websocket', url: 'https://example.org' },
                }),
                'service',
            ),
        /WebSocket/,
    );
    assert.throws(
        () =>
            parseRecipeImport(
                JSON.stringify({
                    ...service,
                    transportConfig: { type: 'websocket', url: 'ws://user:pw@example.org' },
                }),
                'service',
            ),
        /WebSocket/,
    );
});
test('upstream configurations default to enabled and retain recipe icon', () => {
    const { enabled: _enabled, ...entry } = storage;
    const raw = { ...entry, icon: 'database' };
    assert.equal(accountRecipes({ [STORAGE_CONFIGS]: [raw] })[0].enabled, true);
    assert.equal(parseRecipeImport(JSON.stringify(raw), 'storage')[0].icon, 'database');
});

test('host endpoints are distinct by machine and appear only once across groups', () => {
    const a = {
        ...service,
        id: 'machine-a.media',
        instanceId: 'machine-a',
        recipeId: 'media',
        transportConfig: { type: 'webrtc' },
    };
    const b = { ...a, id: 'machine-b.media', instanceId: 'machine-b' };
    const settings = {
        [ENDPOINT_PREFIX + a.id]: a,
        [ENDPOINT_PREFIX + b.id]: b,
        [`${GROUP_PREFIX}first`]: { id: 'first', name: 'Data', members: [a.id, b.id] },
        [`${GROUP_PREFIX}second`]: { id: 'second', name: 'Analysis', members: [a.id] },
    };
    const found = accountRecipes(settings);
    assert.equal(found.length, 2);
    assert.deepEqual(found[0].groups, ['Analysis', 'Data']);
    assert.deepEqual(found[1].groups, ['Data']);
    assert.equal(serviceTransportLabel('service', a.id), 'endpoint:machine-a.media');
    assert.equal(serviceTransportLabel('storage', 'garage'), 'storage:garage');
    const updated = updateAccountRecipes(settings, [{ ...found[0], enabled: false }]);
    assert.deepEqual(updated[ENDPOINT_PREFIX + a.id], a);
    assert.deepEqual(
        accountRecipes(updated).map((c) => c.id),
        [b.id],
    );
    assert.throws(() => updateAccountRecipes(settings, [found[0]], true), /Chelys/);
});
