// tests/integration/sessions/capture-save.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    createSession,
    snapshotAfterFinalization,
    snapshotSession,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js';
import { sessionMetadata } from '../../../app/src/session/metadata.js';

test('saving an active capture waits for video bytes before snapshotting', async () => {
    const active = createSession('Screen capture', 'capture');
    active.events.push({ x: 0.5, y: 0.6, timestamp: 100 });
    let media = null;
    const saved = await snapshotAfterFinalization(
        () => active,
        async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            media = new Blob(['recorded media'], { type: 'video/webm' });
        },
        () => Boolean(media?.size),
        () => snapshotSession(active, 1000, { objective: '', media, availableRegions: [] }),
    );
    assert.equal(sessionMetadata(saved).mediaBytes, media.size);
    assert.equal(saved.events.length, 1);
});

test('saving does not silently persist incomplete capture or a different active session', async () => {
    let active = createSession('Original', 'capture');
    const snapshot = () => {
        throw Error('Unexpected snapshot');
    };
    assert.equal(
        await snapshotAfterFinalization(
            () => active,
            async () => {},
            () => false,
            snapshot,
        ),
        null,
    );
    await assert.rejects(
        snapshotAfterFinalization(
            () => active,
            async () => {
                active = createSession('Other', 'image');
            },
            () => true,
            snapshot,
        ),
        /active session changed/,
    );
});
