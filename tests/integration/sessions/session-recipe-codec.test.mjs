// tests/integration/sessions/session-recipe-codec.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ContextCaptureWorkspace } from '../../../app/src/chat/capture-workspace.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import { SessionCodecs, sessionCodecs } from '../../../app/src/session/codec.js';
import {
    prepareSessionResources,
    restoreSessionResources,
} from '../../../app/src/session/resource-snapshot.js';

const base = () => ({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind: 'activity',
    name: 'Generic capture',
    createdAt: '2026-01-01T00:00:00.000Z',
    media: new Blob(['sample'], { type: 'text/plain' }),
});
test('neutral sessions round-trip without scientific recipe defaults', async () => {
    const source = base();
    const row = await unpackSession(await packSession(source), source.id);
    const saved = await prepareSessionResources(source);
    const restored = await restoreSessionResources(saved.row, saved.content);
    for (const session of [row, restored]) {
        assert.equal(await session.media.text(), 'sample');
        for (const key of ['recipe', 'payload', 'fixations', 'tracks', 'maps', 'regions'])
            assert.equal(Object.hasOwn(session, key), false, key);
    }
    await assert.rejects(
        sessionCodecs.encode({ ...source, fixations: [] }),
        /Unexpected session field/,
    );
});
test('registered payloads enforce ownership, resource integrity and detached snapshots', async () => {
    const resource = new Blob(['scientific data']);
    const hash = await hashBlob(resource);
    let release;
    const wait = new Promise((resolve) => {
        release = resolve;
    });
    const codec = {
        id: 'example.samples',
        fields: ['samples'],
        async encode(session) {
            await wait;
            return { data: { samples: session.samples }, resources: new Map([[hash, resource]]) };
        },
        async decode(data, resources) {
            assert.equal(await resources.get(hash).text(), 'scientific data');
            return data;
        },
        json(session) {
            return { samples: session.samples };
        },
    };
    const codecs = new SessionCodecs([codec]);
    const source = { ...base(), recipe: codec.id, samples: [1, 2] };
    const pending = codecs.encode(source);
    source.samples[0] = 99;
    release();
    const { metadata, resources } = await pending;
    assert.deepEqual(metadata.payload.data.samples, [1, 2]);
    assert.equal(Object.hasOwn(metadata, 'samples'), false);
    assert.deepEqual((await codecs.decode(metadata, resources)).samples, [1, 2]);
    await assert.rejects(
        codecs.decode(metadata, new Map([[hash, new Blob(['changed'])]])),
        /invalid scientific payload resource/,
    );
    await assert.rejects(
        codecs.encode({ ...source, recipe: 'unknown.recipe' }),
        /Unregistered session recipe/,
    );
    await assert.rejects(
        codecs.decode(
            { ...metadata, payload: { ...metadata.payload, data: { extra: 1 } } },
            resources,
        ),
        /Unexpected scientific payload field/,
    );
    assert.throws(() => new SessionCodecs([codec, codec]), /duplicate session codec/);
    assert.throws(
        () => new SessionCodecs([{ ...codec, fields: ['media'] }]),
        /Invalid or duplicate session codec/,
    );
});
test('context capture rejects text that arrives after source identity changes', async () => {
    const session = base();
    let identity = 1,
        resolveText,
        changes = 0;
    const pendingText = new Promise((resolve) => {
        resolveText = resolve;
    });
    const host = {
        session: () => session,
        identity: () => identity,
        position: () => ({ timeMs: 12 }),
        text: () => pendingText,
        changed: () => changes++,
        error: assert.fail,
    };
    const panel = { callbacks: { canText: () => true }, render() {}, status() {} };
    const capture = new ContextCaptureWorkspace(host, panel, { controls() {} }, {}, {});
    const pending = capture.capture('text');
    identity = 2;
    resolveText('old source');
    await assert.rejects(pending, /Source changed/);
    assert.equal(session.context, undefined);
    assert.equal(changes, 0);
    host.text = () => 'current source';
    await capture.capture('text');
    assert.equal(session.context.observations[0].text, 'current source');
    assert.deepEqual(session.context.observations[0].referenceIds, []);
    assert.equal(changes, 1);
});
