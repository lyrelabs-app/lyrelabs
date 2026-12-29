// tests/integration/platform/plugins.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { parseConfig, parseDataset, plan, targets } from '../../../app/src/datasets/manifest.js';
import { renderTemplate } from '../../../app/src/datasets/template.js';
import { generateText } from '../../../app/src/datasets/text-generator.js';
import { PluginRegistry } from '../../../app/src/plugin-host/registry.js';
import { StorageProtocolClient, storageEndpoint } from '../../../app/src/storage/remote-client.js';

const config = {
    version: 1,
    id: 'test',
    name: 'Example',
    targetCount: 7,
    quotas: [
        { modality: 'image', source: 'real', count: 2 },
        { modality: 'text', source: 'procedural', weight: 2 },
        { modality: 'unseen-type', source: 'other', weight: 1 },
    ],
};
const record = { id: 'one', modality: 'image', source: 'real', assets: [], fields: {} };

test('plugin registration detects dependencies, duplicate IDs and cycles', () => {
    const registry = new PluginRegistry();
    const plugin = (id, requires = []) => ({
        id,
        name: id,
        description: id,
        apiVersion: 1,
        requires,
    });
    registry.register(plugin('editor'));
    registry.register(plugin('storage', ['editor']));
    assert.deepEqual(
        registry.resolve(['storage']).map((x) => x.id),
        ['editor', 'storage'],
    );
    assert.throws(() => registry.register(plugin('editor')), /Duplicate/);
    registry.register(plugin('cycle', ['cycle']));
    assert.throws(() => registry.resolve(['cycle']), /Circular/);
    assert.throws(() => registry.resolve(['missing']), /Unknown/);
});
test('quota planning supports fixed counts and largest-remainder weights', () => {
    assert.deepEqual(targets(parseConfig(config)), [2, 3, 2]);
    const d = parseDataset({
        config,
        records: [record, { ...record, id: 'two', modality: 'new' }],
    });
    assert.deepEqual(
        plan(d).map((q) => [q.target, q.existing, q.missing, q.excess]),
        [
            [2, 1, 1, 0],
            [3, 0, 3, 0],
            [2, 0, 2, 0],
            [0, 1, 0, 1],
        ],
    );
    assert.throws(() => parseDataset({ config, records: [record, record] }), /Duplicate/);
    assert.throws(() => parseConfig({ ...config, targetCount: 1 }), /totals/);
});
test('templates cannot evaluate code and preserve previously generated records', async () => {
    assert.equal(renderTemplate('Quantity {{n}}', { n: 5 }), 'Quantity 5');
    assert.throws(() => renderTemplate('{{constructor}}', {}), /Missing/);
    const cfg = {
        ...config,
        settings: {
            template: {
                modality: 'text',
                source: 'procedural',
                template: '{{n}}',
                rows: [
                    { id: 'a', n: 1 },
                    { id: 'b', n: 2 },
                    { id: 'c', n: 3 },
                    { id: 'd', n: 4 },
                ],
            },
        },
    };
    const ds = { config: cfg, records: [] };
    const generated = await generateText(ds);
    assert.equal(generated.length, 3);
    for (const { record, blob } of generated)
        assert.equal(record.assets[0].hash, await hashBlob(blob));
    assert.equal(
        (await generateText({ ...ds, records: generated.map((x) => x.record) })).length,
        0,
    );
    const expanded = await generateText({
        config: { ...cfg, targetCount: 9 },
        records: generated.map((x) => x.record),
    });
    assert.equal(expanded.length, 1);
    assert.equal(await expanded[0].blob.text(), '4');
});
test('Garage endpoint permits TLS and loopback but rejects remote plaintext and credentials', () => {
    assert.equal(storageEndpoint('ws://127.0.0.1:8000'), 'ws://127.0.0.1:8000/');
    assert.throws(() => storageEndpoint('ws://example.org'), /WSS/);
    assert.throws(() => storageEndpoint('wss://name:secret@example.org'), /WSS/);
});
class FakeSocket extends EventTarget {
    readyState = 0;
    bufferedAmount = 0;
    messages = [];
    id = '';
    constructor() {
        super();
        queueMicrotask(() => {
            this.readyState = 1;
            this.dispatchEvent(new Event('open'));
        });
    }
    close() {
        this.readyState = 3;
        this.dispatchEvent(new Event('close'));
    }
    emit(data) {
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
    }
    reply(id, type, other = {}) {
        this.emit(JSON.stringify({ id, type, ok: true, ...other }));
    }
    send(data) {
        this.messages.push(data);
        if (typeof data !== 'string') return;
        const msg = JSON.parse(data);
        if (msg.op === 'hello')
            this.reply(msg.id, 'result', { protocol: 'texlyre-storage', version: 1, chunkSize: 2 });
        if (msg.op === 'getHead') this.reply(msg.id, 'result', { head: null });
        if (msg.op === 'putObject') this.reply(msg.id, 'ready');
        if (msg.type === 'binaryEnd') this.reply(msg.id, 'result');
        if (msg.op === 'getObject') {
            this.reply(msg.id, 'binaryStart', { size: 3 });
            this.emit(new Uint8Array([1, 2, 3]).buffer);
            this.reply(msg.id, 'binaryEnd');
        }
    }
}
test('Garage protocol handshake, bounded upload and binary retrieval', async () => {
    const socket = new FakeSocket();
    const client = new StorageProtocolClient('ws://localhost:8000', () => socket);
    await client.connect();
    assert.equal(await client.head('example'), null);
    await client.request(
        'putObject',
        { projectId: 'example', objectId: 'test' },
        new Uint8Array([1, 2, 3]),
    );
    assert.deepEqual(
        socket.messages.filter((x) => typeof x !== 'string').map((x) => Array.from(x)),
        [[1, 2], [3]],
    );
    const { bytes } = await client.request(
        'getObject',
        { projectId: 'example', objectId: 'test' },
        undefined,
        true,
    );
    assert.deepEqual(Array.from(bytes), [1, 2, 3]);
    client.close();
});

import { decodeMediaResult } from '../../../app/src/datasets/media-client.js';
import { RemoteDataset } from '../../../app/src/storage/remote-dataset.js';

test('Garage working dataset commits assets once, opens lazily, and detects concurrent edits', async () => {
    let head = null;
    const objects = new Map(),
        revisions = new Map();
    const calls = [];
    const connect = () => ({
        async connect() {},
        close() {},
        async head() {
            return head;
        },
        async request(op, fields, bytes) {
            calls.push([op, fields.objectId]);
            if (op === 'putObject') {
                objects.set(fields.objectId, bytes);
                return { reply: {} };
            }
            if (op === 'getObject') return { bytes: objects.get(fields.objectId) };
            if (op === 'getRevision') return { bytes: revisions.get(fields.revisionId) };
            if (op === 'commitHead') {
                assert.equal(fields.expectedHead, head);
                head = fields.newRevision;
                revisions.set(head, bytes);
                return { reply: { head } };
            }
            throw Error(op);
        },
    });
    const original = { config, records: [] };
    const storage = await RemoteDataset.open(connect, 'test', original);
    const blob = new Blob(['data'], { type: 'text/plain' });
    const hash = await hashBlob(blob);
    const asset = { hash, name: 'test.txt', mime: blob.type, size: blob.size };
    await storage.putAsset(blob, asset);
    await storage.update((current) => ({ ...current, records: [{ ...record, assets: [asset] }] }));
    assert.equal(
        calls.filter(([op, objectId]) => op === 'putObject' && objectId === hash).length,
        1,
    );
    const reopened = await RemoteDataset.open(connect, 'test');
    assert.equal(
        calls.filter(([op, objectId]) => op === 'getObject' && objectId === hash).length,
        0,
    );
    assert.equal(await (await reopened.getAsset(hash)).text(), 'data');
    await reopened.update((current) => ({
        ...current,
        config: { ...current.config, name: 'Edited' },
    }));
    assert.equal(
        calls.filter(([op, objectId]) => op === 'putObject' && objectId === hash).length,
        1,
    );
    await assert.rejects(
        storage.update((current) => current),
        /Remote revision changed/,
    );
    assert.equal(await storage.refresh(), true);
    assert.equal(storage.dataset.config.name, 'Edited');
    assert.equal(await storage.refresh(), false);
    assert.equal(
        calls.filter(([op, objectId]) => op === 'putObject' && objectId === hash).length,
        1,
    );
    await assert.rejects(
        reopened.update((current) => ({
            ...current,
            records: [{ ...record, assets: [{ ...asset, hash: 'a'.repeat(64) }] }],
        })),
        /has not been stored/,
    );
    assert.equal(reopened.dataset.config.name, 'Edited');
});

test('media execution binary results validate every asset before storage', async () => {
    const candidate = {
        key: 'recipe-key',
        recipe: {
            id: 'r',
            provider: 'example',
            modality: 'text',
            source: 'procedural',
            options: {},
            rows: [],
        },
        row: { id: 'a' },
    };
    const blob = new Blob(['hello'], { type: 'text/plain' });
    const manifest = new Blob([
        JSON.stringify({
            assets: [
                { name: 'x.txt', mime: blob.type, hash: await hashBlob(blob), size: blob.size },
            ],
            fields: {},
            recipeHash: 'a'.repeat(64),
        }),
    ]);
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, manifest.size);
    const result = await decodeMediaResult(candidate, new Blob([prefix, manifest, blob]));
    assert.equal(await result.blobs[0].text(), 'hello');
    assert.equal(result.record.fields.recipeKey, 'recipe-key');
    await assert.rejects(
        decodeMediaResult(candidate, new Blob([prefix, manifest, 'wrong'])),
        /Invalid media asset/,
    );
    await assert.rejects(
        decodeMediaResult(candidate, new Blob([prefix, manifest, 'hi'])),
        /Truncated/,
    );
});
