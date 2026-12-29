// tests/integration/sessions/remote-sessions.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { encryptedStorage, newProjectKey } from '../../../app/src/projects/encrypted-storage.js';
import {
    initializeCatalogue,
    linkDataset,
    readCatalogue,
} from '../../../app/src/projects/remote-project.js';
import { createSession } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { STORAGE_CHUNK_BYTES } from '../../../app/src/storage/remote-blob.js';
import { RemoteSessions } from '../../../app/src/storage/remote-session.js';

const projectId = '0f4c7ab0-1234-4234-8abc-123456789012';
function backend() {
    const heads = new Map(),
        revisions = new Map(),
        objects = new Map();
    const connect = () => ({
        async connect() {},
        close() {},
        async head(id) {
            return heads.get(id) ?? null;
        },
        async request(op, f, bytes) {
            const key = `${f.projectId}:`;
            if (op === 'getRevision') return { bytes: revisions.get(key + f.revisionId) };
            if (op === 'getObject') return { bytes: objects.get(key + f.objectId) };
            if (op === 'putObject') {
                objects.set(key + f.objectId, bytes);
                return { reply: {} };
            }
            if (op === 'commitHead') {
                if (f.expectedHead !== (heads.get(f.projectId) ?? null)) throw Error('stale-head');
                heads.set(f.projectId, f.newRevision);
                revisions.set(key + f.newRevision, bytes);
                return { reply: { head: f.newRevision } };
            }
            throw Error(op);
        },
    });
    return { connect, heads, revisions, objects };
}
const row = () => ({
    ...createSession('Capture fixture', 'capture'),
    duration: 2000,
    mediaStartMs: 200,
    mediaDurationMs: 1800,
    media: new Blob([new Uint8Array(STORAGE_CHUNK_BYTES + 17).fill(0x42)], { type: 'video/webm' }),
    events: [{ x: 0.2, y: 0.3, timestamp: 750, trackId: 'model' }],
    tracks: [
        {
            id: 'model',
            key: 'model',
            kind: 'predicted',
            name: 'Fixture',
            createdAt: new Date().toISOString(),
        },
    ],
    maps: [
        {
            id: 'map-1',
            trackId: 'model',
            width: 2,
            height: 2,
            timeMs: 750,
            values: Float32Array.from([0.1, 0.2, 0.3, 0.4]),
            encoding: 'float32',
            normalization: 'sum',
        },
    ],
});
test('remote sessions support complete recordings, tracks and maps in an encrypted project without datasets', async () => {
    const b = backend(),
        key = newProjectKey(),
        connect = await encryptedStorage(b.connect, key);
    await initializeCatalogue(connect, projectId, 'Sessions only');
    const session = row(),
        storage = new RemoteSessions(connect, projectId);
    const saved = await storage.save(session, null);
    assert.equal(saved.archive.chunks.length, 2);
    assert.equal((await storage.list()).length, 1);
    assert.equal((await readCatalogue(connect(), projectId)).catalogue.datasets.length, 0);
    const other = new RemoteSessions(await encryptedStorage(b.connect, key), projectId);
    const restored = await other.open((await other.list())[0]);
    assert.equal(restored.id, session.id);
    assert.equal(restored.media.type, 'video/webm');
    assert.deepEqual(
        new Uint8Array(await restored.media.arrayBuffer()),
        new Uint8Array(await session.media.arrayBuffer()),
    );
    assert.deepEqual(restored.events, session.events);
    assert.deepEqual(restored.maps, session.maps);
    assert.equal(restored.mediaStartMs, 200);
    assert.equal(restored.mediaDurationMs, 1800);
    for (const bytes of [...b.revisions.values(), ...b.objects.values()]) {
        assert.equal(bytes[0], 1);
        assert.doesNotMatch(new TextDecoder().decode(bytes), /Capture fixture|Sessions only/);
    }
    await assert.rejects(
        new RemoteSessions(await encryptedStorage(b.connect, newProjectKey()), projectId).list(),
        /decryption failed/,
    );
});
test('session changes preserve dataset references and stale edits/removal are rejected', async () => {
    const b = backend(),
        storage = new RemoteSessions(b.connect, projectId),
        session = row();
    await initializeCatalogue(b.connect, projectId, 'Project');
    const first = await storage.save(session, null);
    await linkDataset(b.connect, projectId, 'Project', 'dataset');
    const updated = await storage.save({ ...session, name: 'Edited' }, first.revision);
    assert.equal((await readCatalogue(b.connect(), projectId)).catalogue.datasets.length, 1);
    await assert.rejects(storage.save(session, first.revision), /Remote session changed/);
    await assert.rejects(storage.remove(first), /Remote session changed/);
    await storage.remove(updated);
    assert.deepEqual(await storage.list(), []);
    assert.equal((await readCatalogue(b.connect(), projectId)).catalogue.datasets[0].id, 'dataset');
});
test('malformed remote chunks and session identity mismatch are rejected', async () => {
    const b = backend(),
        storage = new RemoteSessions(b.connect, projectId),
        session = row();
    await initializeCatalogue(b.connect, projectId, 'Project');
    const link = await storage.save(session, null);
    await assert.rejects(
        storage.open({ ...link, metadata: { ...link.metadata, id: 'different' } }),
        /Session ID mismatch/,
    );
    const bytes = b.objects.get(`${projectId}:${link.archive.chunks[0]}`);
    bytes[0] ^= 1;
    await assert.rejects(storage.open(link), /checksum mismatch/);
});
test('ordinary session imports retain their existing fresh-ID behavior', async () => {
    const session = row();
    const restored = await unpackSession(await packSession(session));
    assert.notEqual(restored.id, session.id);
});
test('analysis-only sessions preserve fixations and maps without pretending to contain a recording', async () => {
    const b = backend(),
        storage = new RemoteSessions(b.connect, projectId);
    await initializeCatalogue(b.connect, projectId, 'Analysis only');
    const original = { ...row(), media: null, mediaDurationMs: undefined };
    const link = await storage.save(original, null);
    assert.equal(link.metadata.mediaBytes, 0);
    assert.equal(link.metadata.canOpen, false);
    assert.ok(link.metadata.resourceBytes > 0);
    const reopened = await new RemoteSessions(b.connect, projectId).open(link);
    assert.ok(!reopened.media);
    assert.deepEqual(reopened.events, original.events);
    assert.deepEqual(reopened.maps, original.maps);
});

test('encrypted remote viewer sessions preserve media and separate observations across devices', async () => {
    const b = backend(),
        key = newProjectKey(),
        connect = await encryptedStorage(b.connect, key);
    await initializeCatalogue(connect, projectId, 'Viewer sessions');
    await linkDataset(connect, projectId, 'Viewer sessions', 'dataset');
    const media = new Blob(['synthetic audio'], { type: 'audio/wav' });
    const observations = new Blob(['observation fixture'], { type: 'application/json' });
    const session = await createViewerSession(
        {
            name: 'audio.wav',
            mime: media.type,
            blob: media,
            attachments: [
                {
                    name: 'audio.wav.observations.json',
                    mime: observations.type,
                    blob: observations,
                },
            ],
        },
        [],
    );
    const storage = new RemoteSessions(connect, projectId);
    const saved = await storage.save(session, null);
    const restored = await new RemoteSessions(
        await encryptedStorage(b.connect, key),
        projectId,
    ).open(saved);
    const sample = await viewerSessionSample(restored);
    assert.equal(await sample.blob.text(), 'synthetic audio');
    assert.equal(await sample.attachments[0].blob.text(), 'observation fixture');
    assert.equal((await readCatalogue(connect(), projectId)).catalogue.datasets[0].id, 'dataset');
    await assert.rejects(storage.save(session, null), /Remote session changed/);
    for (const bytes of b.objects.values())
        assert.doesNotMatch(new TextDecoder().decode(bytes), /synthetic audio|observation fixture/);
});
