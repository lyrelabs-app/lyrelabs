// tests/integration/platform/blob-compatibility.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { AttentionService } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/attention-service.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import { mockGazeService } from '../../fixtures/gaze-service.js';

test('server clip serialization copies only the view, including shared-buffer input', async () => {
    const mock = mockGazeService((spec, body) => {
        assert.equal(spec.path, '/api/predict');
        assert.deepEqual([...Buffer.from(body.clip, 'base64')], [2, 3]);
        return { fixation: { x: 0.5, y: 0.5 } };
    });
    const server = new AttentionService(mock.open);
    const canvas = { toBlob: (callback) => callback(new Blob(['frame'], { type: 'image/png' })) };
    for (const buffer of [new ArrayBuffer(4), new SharedArrayBuffer(4)]) {
        new Uint8Array(buffer).set([1, 2, 3, 4]);
        await server.predict(canvas, [], null, new Uint8Array(buffer, 1, 2));
    }
    assert.equal(mock.closed(), 2);
});

test('archive restores media bytes without including adjacent ZIP entries', async () => {
    const media = new Blob([Uint8Array.of(0, 255, 42, 128)], { type: 'image/png' });
    const original = {
        id: 'original',
        name: 'Binary media',
        kind: 'image',
        createdAt: '2026-11-14T00:00:00Z',
        media,
    };
    const restored = await unpackSession(await packSession(original));
    assert.equal(restored.media.type, media.type);
    assert.deepEqual(
        new Uint8Array(await restored.media.arrayBuffer()),
        new Uint8Array(await media.arrayBuffer()),
    );
});
