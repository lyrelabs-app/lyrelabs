// tests/integration/platform/project-sharing.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { appConfig } from '../../../app/src/app-config.js';

import { setProjectScope } from '../../../app/src/projects/scope.js';
import {
    shareAvailability,
    sharedOfferKey,
    sharedServiceDescriptor,
} from '../../../app/src/projects/shared-services.js';
import {
    readConfig,
    WorkspacePersistence,
    writeConfig,
} from '../../../app/src/workspace/state/properties.js';

const service = {
    kind: 'storage',
    id: 'garage',
    name: 'Garage',
    enabled: true,
    transportConfig: {
        type: 'webrtc',
        roomId: 'shared-room',
        url: 'ws://localhost:7060',
        signaling: ['wss://signaling.example'],
    },
};
test('shareable service descriptor omits upstream and account details', () => {
    const shared = sharedServiceDescriptor({
        ...service,
        env: { token: 'secret' },
        transportConfig: {
            ...service.transportConfig,
            controlRoomId: 'private-account',
            contentLength: true,
        },
    });
    assert.deepEqual(shared, {
        kind: 'storage',
        id: 'garage',
        name: 'Garage',
        enabled: true,
        transportConfig: {
            type: 'webrtc',
            roomId: 'shared-room',
            signaling: ['wss://signaling.example'],
        },
    });
    assert.equal(
        shareAvailability({ ...service, transportConfig: { type: 'webrtc' } }).includes('explicit'),
        true,
    );
});
test('invalid and private endpoints are never advertised', () => {
    for (const transportConfig of [
        { type: 'worker' },
        { type: 'websocket', url: 'ws://localhost:7060' },
        { type: 'websocket', url: 'wss://user:password@storage.example' },
        { type: 'websocket', url: 'wss://storage.example?token=secret' },
        { type: 'webrtc', roomId: 19 },
        { type: 'webrtc', roomId: 'room', signaling: ['wss://user:pass@signal.example'] },
    ])
        assert.equal(sharedServiceDescriptor({ ...service, transportConfig }), null);
    assert.equal(sharedServiceDescriptor(null), null);
    assert.equal(sharedServiceDescriptor({ ...service, enabled: false }), null);
    assert.notEqual(
        sharedOfferKey(1, service),
        sharedOfferKey(1, {
            ...service,
            transportConfig: { ...service.transportConfig, roomId: 'different' },
        }),
    );
});
test('account workspace config shares settings and isolates properties per project', () => {
    const data = new Map([
        ['lyrelabs-current-user', 'a'],
        ['texlyre-user-a-settings', JSON.stringify({ 'generic-storage-configs': '[]' })],
    ]);
    const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
    setProjectScope('70c2002e-b4a1-4147-b7b8-b6740b2ddab3');
    writeConfig(storage, 'settings', { theme: 'light' });
    writeConfig(storage, 'properties', { page: 'plugins' });
    assert.equal(readConfig(storage, 'settings').theme, 'light');
    assert.equal(readConfig(storage, 'properties').page, 'plugins');
    assert.equal(JSON.parse(data.get('texlyre-user-a-settings'))['generic-storage-configs'], '[]');
    setProjectScope('70c2002e-b4a1-4147-b7b8-b6740b2ddab4');
    assert.equal(readConfig(storage, 'properties').page, 'explore');
    assert.equal(readConfig(storage, 'settings').theme, 'light');
    new WorkspacePersistence(storage).save({ theme: 'light' }, { page: 'sessions' });
    assert.equal(readConfig(storage, 'properties').page, 'sessions');
    data.set('lyrelabs-current-user', 'b');
    assert.equal(readConfig(storage, 'settings').theme, appConfig.defaultTheme.palette);
    setProjectScope(null);
});
