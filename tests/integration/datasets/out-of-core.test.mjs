// tests/integration/datasets/out-of-core.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import {
    fileLayoutBackend,
    LazyLayout,
    writeLazyLayout,
} from '../../../app/src/data/schema/lazy.js';
import { editedRows } from '../../../app/src/data/schema/mutation.js';
import {
    buildIndex,
    indexedRows,
    indexKey,
    MemoryKeys,
    validateRelationship,
} from '../../../app/src/data/schema/query.js';
import { incrementalSha256 } from '../../../app/src/data/schema/sha256.js';
import { blobZipSource, openZip64, writeZip64 } from '../../../app/src/data/schema/zip64.js';

const schema = {
    id: 'test',
    kind: 'table',
    version: 1,
    sections: [
        {
            field: 'rows',
            path: 'rows/{index}.json',
            codec: 'json',
            batchSize: 3,
            index: 'rows/index.json',
        },
    ],
    resources: {},
};
async function fixture(rows) {
    const files = new Map();
    await writeLazyLayout(schema, { rows }, async (p, b) => files.set(p, b));
    return {
        files,
        engine: await LazyLayout.open(
            fileLayoutBackend(async (p) => {
                if (!files.has(p)) throw Error('missing');
                return files.get(p);
            }),
        ),
    };
}
const collect = async (iterable) => {
    const a = [];
    for await (const x of iterable) a.push(x);
    return a;
};
test('secondary index contract: typed exact lookup and sorted cursor paging', async () => {
    const { engine } = await fixture([{ v: 4 }, { v: 2 }, { v: '2' }, { v: 2 }, { v: 1 }]);
    const rows = await engine.collection('rows');
    let entries = [],
        writes = 0;
    const cmp = (a, b) =>
        a.key[0] - b.key[0] ||
        (a.key[1] < b.key[1] ? -1 : a.key[1] > b.key[1] ? 1 : 0) ||
        a.row - b.row;
    const store = {
        async clear() {
            entries = [];
        },
        async add(batch) {
            writes++;
            entries.push(...batch);
        },
        async find({ lower, upper, after, descending, limit }) {
            const result = entries
                .filter(
                    (e) =>
                        (!lower || cmp(e, { key: lower, row: 0 }) >= 0) &&
                        (!upper || cmp(e, { key: upper, row: Number.MAX_SAFE_INTEGER }) <= 0) &&
                        (!after || (descending ? cmp(e, after) < 0 : cmp(e, after) > 0)),
                )
                .sort((a, b) => (descending ? -cmp(a, b) : cmp(a, b)));
            return result.slice(0, limit);
        },
    };
    await buildIndex(rows, ['v'], store);
    assert.equal(writes, 1);
    assert.deepEqual(
        (
            await collect(
                indexedRows(rows, store, { lower: indexKey(2), upper: indexKey(2), limit: 1 }),
            )
        ).map((x) => x.index),
        [1, 3],
    );
    assert.deepEqual(
        (await collect(indexedRows(rows, store, { descending: true, limit: 2 }))).map(
            (x) => x.index,
        ),
        [2, 0, 3, 1, 4],
    );
});
test('relationship validation rejects missing and duplicate typed target keys', async () => {
    const source = (await fixture([{ id: 2 }, { id: null }])).engine,
        target = (await fixture([{ id: 2 }])).engine;
    await validateRelationship(
        await source.collection('rows'),
        await target.collection('rows'),
        ['id'],
        ['id'],
        new MemoryKeys(),
    );
    const invalid = (await fixture([{ id: '2' }])).engine;
    await assert.rejects(
        validateRelationship(
            await source.collection('rows'),
            await invalid.collection('rows'),
            ['id'],
            ['id'],
            new MemoryKeys(),
        ),
        /Missing relationship/,
    );
    const duplicate = (await fixture([{ id: 2 }, { id: 2 }])).engine;
    await assert.rejects(
        validateRelationship(
            await source.collection('rows'),
            await duplicate.collection('rows'),
            ['id'],
            ['id'],
            new MemoryKeys(),
        ),
        /Duplicate/,
    );
});
test('structural edits stream across pages and publish one generation', async () => {
    const { files } = await fixture([0, 1, 2, 3, 4, 5, 6]);
    const staged = new Map();
    let fail = false;
    const backend = fileLayoutBackend(async (p) => files.get(p) ?? staged.get(p), {
        stage: async (p, codec, value) => {
            const { schemaCodecs } = await import('../../../app/src/data/schema/layout.js');
            staged.set(p, await schemaCodecs.get(codec).encode(value));
        },
        publish: async (expected, next) => {
            assert.deepEqual(JSON.parse(await files.get('manifest.json').text()).schema, expected);
            if (fail) throw Error('conflict');
            files.set(
                'manifest.json',
                new Blob([JSON.stringify({ format: 'lyrelabs-data/1', schema: next })]),
            );
        },
        exclusive: async (work) => work(),
    });
    const engine = await LazyLayout.open(backend),
        original = await engine.collection('rows');
    assert.deepEqual(
        await collect(editedRows(original, { type: 'move', from: 0, to: 6 })),
        [1, 2, 3, 4, 5, 6, 0],
    );
    assert.deepEqual(
        await collect(editedRows(original, { type: 'move', from: 6, to: 0 })),
        [6, 0, 1, 2, 3, 4, 5],
    );
    let current = await engine.editCollection('rows', { type: 'insert', at: 3, value: 9 });
    assert.deepEqual(await current.range(0, 8), [0, 1, 2, 9, 3, 4, 5, 6]);
    await assert.rejects(original.page(0), /generation/);
    current = await engine.editCollection('rows', { type: 'delete', at: 4 });
    assert.deepEqual(await current.range(0, 7), [0, 1, 2, 9, 4, 5, 6]);
    current = await engine.editCollection('rows', { type: 'move', from: 6, to: 0 });
    assert.deepEqual(await current.range(0, 7), [6, 0, 1, 2, 9, 4, 5]);
    fail = true;
    await assert.rejects(engine.editCollection('rows', { type: 'delete', at: 0 }), /conflict/);
    assert.deepEqual(await current.range(0, 7), [6, 0, 1, 2, 9, 4, 5]);
});
test('ZIP64 streaming roundtrip, bounded reads and unsafe paths', async () => {
    const parts = [];
    const data = new Blob([new Uint8Array(3 * 1024 * 1024).fill(9)]);
    await writeZip64(
        [
            ['metadata.json', new Blob(['{}'])],
            ['data/binary', data],
        ],
        async (b) => parts.push(b),
        new MemoryKeys(),
    );
    const blob = new Blob(parts),
        source = blobZipSource(blob),
        reads = [];
    const zip = await openZip64(
        {
            ...source,
            async read(o, n) {
                reads.push(n);
                return source.read(o, n);
            },
        },
        new MemoryKeys(),
    );
    assert.equal(zip.count, 2);
    assert.equal(await (await zip.readFile('metadata.json')).text(), '{}');
    assert.deepEqual(
        new Uint8Array(await (await zip.range('data/binary', 2_000_000, 5)).arrayBuffer()),
        new Uint8Array(5).fill(9),
    );
    assert(Math.max(...reads) < 100000);
    let count = 0;
    for await (const part of zip.stream('data/binary')) count += part.length;
    assert.equal(count, data.size);
    assert(Math.max(...reads) <= 1024 * 1024);
    await zip.close();
    await assert.rejects(
        writeZip64([['../bad', new Blob()]], async () => {}, new MemoryKeys()),
        /Invalid schema path/,
    );
});
test('incremental SHA256 matches native digest for chunk boundaries and padding', async () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 1048575, 1048576, 1048577, 9 * 1024 * 1024]) {
        const data = new Uint8Array(n).map((_, i) => i % 251);
        assert.equal(
            await incrementalSha256(new Blob([data])),
            createHash('sha256').update(data).digest('hex'),
        );
    }
});
test('streaming text codecs support escaped quotes, multiline fields, CRLF and JSONL', async () => {
    const { streamTextRows } = await import('../../../app/src/data/schema/text-stream.js');
    const prefix = 'x'.repeat(65531);
    const csv = new Blob(['id,value\r\n1,"', prefix, '""\r\nend"\r\n2,hello\r\n']);
    const rows = await collect(streamTextRows(csv, 'csv'));
    assert.deepEqual(rows, [
        { id: '1', value: `${prefix}"\r\nend` },
        { id: '2', value: 'hello' },
    ]);
    assert.deepEqual(await collect(streamTextRows(new Blob(['{"a":1}\n\n{"a":2}\n']), 'jsonl')), [
        { a: 1 },
        { a: 2 },
    ]);
    await assert.rejects(collect(streamTextRows(new Blob(['a,b\n1,"missing']), 'csv')), /Unclosed/);
});
test('remote hierarchical index is immutable and bounded per lookup/update', async () => {
    const { RemoteIndex } = await import('../../../app/src/storage/remote-index.js');
    const objects = new Map();
    let reads = 0,
        writes = 0;
    const client = {
        async request(op, f, bytes) {
            if (op === 'getObject') {
                reads++;
                return { bytes: objects.get(f.objectId) };
            }
            if (op === 'putObject') {
                writes++;
                objects.set(f.objectId, bytes);
                return { reply: {} };
            }
            throw Error(op);
        },
    };
    const index = new RemoteIndex(client, 'p'),
        root = await index.fromSnapshot(Array.from({ length: 10000 }, (_, i) => [`key:${i}`, i]));
    const fresh = new RemoteIndex(client, 'p');
    reads = 0;
    writes = 0;
    assert.equal(await fresh.get(root, 'key:9999'), 9999);
    assert(reads <= 5);
    const updated = await fresh.set(root, 'key:9999', -1);
    assert(writes <= 5);
    assert.equal(await fresh.get(updated, 'key:9999'), -1);
    assert.equal(await fresh.get(root, 'key:9999'), 9999);
    assert.equal(await fresh.get(updated, 'key:1'), 1);
});
test('native dataset virtual schema requests only selected page from the authorized service', async () => {
    const { openNativeDataset } = await import('../../../app/src/data/schema/native.js');
    const calls = [];
    const engine = await openNativeDataset(async (spec) => {
        calls.push(spec);
        if (spec.operation === 'inspect')
            return { format: 'hdf5', count: 1000000000, pageSize: 128, writable: false };
        return Array.from({ length: spec.length }, (_, i) => spec.start + i);
    }, 'large');
    const rows = await engine.collection('rows');
    assert.equal(calls.length, 1);
    assert.equal((await rows.range(999999999, 1))[0], 999999999);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].length, 128);
    assert.equal(engine.writable, false);
});
test('lazy package ZIP export consumes binary ranges and preserves a readable dataset', async () => {
    const { datasetSchema } = await import('../../../app/src/data/schema/defaults.js');
    const { writeDatasetPackage, readDatasetPackage } = await import(
        '../../../app/src/datasets/package.js'
    );
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const { exportLazyDatasetZip } = await import('../../../app/src/datasets/lazy-export.js');
    const payload = new Blob([new Uint8Array(3 * 1024 * 1024).fill(7)]),
        asset = {
            name: 'test.bin',
            mime: 'application/octet-stream',
            size: payload.size,
            hash: await hashBlob(payload),
        },
        config = {
            version: 1,
            id: 'test',
            name: 'Test',
            targetCount: 1,
            quotas: [{ modality: 'text', source: 'local', weight: 1 }],
        },
        dataset = {
            config,
            records: [
                { id: 'one', modality: 'text', source: 'local', assets: [asset], fields: {} },
            ],
        },
        files = new Map();
    await writeDatasetPackage(
        dataset,
        async () => payload,
        async (p, b) => files.set(p, b),
        datasetSchema,
    );
    const ranges = [];
    const engine = await LazyLayout.open(
        fileLayoutBackend(async (p) => files.get(p), {
            resource: async (p, r) => {
                assert(r);
                ranges.push(r);
                return files.get(p).slice(r.offset, r.offset + r.length);
            },
        }),
    );
    const chunks = [];
    await exportLazyDatasetZip(engine, async (b) => chunks.push(b));
    assert.equal(ranges.length, 3);
    const zip = await openZip64(blobZipSource(new Blob(chunks)), new MemoryKeys());
    const opened = await readDatasetPackage((p) => zip.readFile(p));
    assert.deepEqual(opened.dataset, dataset);
    assert.equal(await hashBlob(await opened.readAsset(asset)), asset.hash);
    await zip.close();
});
test('lazy evaluation selection stops at requested records rather than materialising entire collection', async () => {
    const { datasetEvaluationPlanLazy } = await import(
        '../../../app/src/evaluation/dataset-input.js'
    );
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const blob = new Blob(['1,2'], { type: 'text/csv' }),
        asset = { name: 'a.csv', mime: blob.type, size: blob.size, hash: await hashBlob(blob) },
        config = {
            version: 1,
            id: 'test',
            name: 'Test',
            targetCount: 1,
            quotas: [{ modality: 'text', source: 'local', weight: 1 }],
        };
    const row = {
        id: 'first',
        modality: 'text',
        source: 'local',
        assets: [asset],
        fields: { truth: [1, 2] },
    };
    let scanned = 0;
    const collection = {
        count: 1e9,
        async *scan() {
            scanned++;
            yield { index: 0, value: row };
            throw Error('unneeded scan');
        },
    };
    const entries = await datasetEvaluationPlanLazy(
        config,
        collection,
        { recordIds: ['first'], assetIndex: 0, referencePath: ['truth'] },
        'numeric',
    );
    assert.deepEqual(entries[0].expected, [1, 2]);
    assert.equal(scanned, 1);
    await assert.rejects(
        datasetEvaluationPlanLazy(
            config,
            collection,
            { recordIds: [], assetIndex: 0, referencePath: ['truth'] },
            'numeric',
        ),
        /256/,
    );
});
test('new native adapter IDs require no client changes and expose optimistic row edits', async () => {
    const { openNativeDataset } = await import('../../../app/src/data/schema/native.js');
    let value = [{ v: 1 }, { v: 2 }];
    const engine = await openNativeDataset(async (spec) => {
        if (spec.operation === 'inspect')
            return { format: 'thirdparty.custom-table', count: 2, pageSize: 2, writable: true };
        if (spec.operation === 'page') return structuredClone(value);
        if (spec.operation === 'replace') {
            assert.deepEqual(spec.expected, value);
            value = structuredClone(spec.rows);
            return { ok: true };
        }
        throw Error('unsupported');
    }, 'custom');
    const rows = await engine.collection('rows'),
        expected = await rows.page(0);
    await rows.replacePage(0, expected, [{ v: 3 }, { v: 2 }]);
    assert.deepEqual(await rows.page(0), [{ v: 3 }, { v: 2 }]);
});
test('relationship constraints reject invalid edits before publishing', async () => {
    const relational = {
        ...schema,
        sections: [
            ...schema.sections,
            {
                field: 'target',
                path: 'target/{index}.json',
                index: 'target/index.json',
                batchSize: 2,
                codec: 'json',
            },
        ],
        relationships: [
            { source: 'rows', sourcePath: ['fk'], target: 'target', targetPath: ['id'] },
        ],
    };
    const files = new Map();
    await writeLazyLayout(
        relational,
        { rows: [{ fk: 1 }], target: [{ id: 1 }, { id: 2 }] },
        async (p, b) => files.set(p, b),
    );
    let commits = 0;
    const { schemaCodecs } = await import('../../../app/src/data/schema/layout.js');
    const engine = await LazyLayout.open(
        fileLayoutBackend(async (p) => files.get(p), {
            stage: async (p, c, v) => files.set(p, await schemaCodecs.get(c).encode(v)),
            publish: async (_, next) => {
                commits++;
                files.set(
                    'manifest.json',
                    new Blob([JSON.stringify({ format: 'lyrelabs-data/1', schema: next })]),
                );
            },
            exclusive: async (work) => work(),
            replace: async () => {
                throw Error('relationship edit bypassed generation');
            },
        }),
    );
    await assert.rejects(
        engine.editCollection('target', { type: 'delete', at: 0 }),
        /Missing relationship/,
    );
    assert.equal(commits, 0);
    const rows = await engine.collection('rows');
    await assert.rejects(rows.replacePage(0, [{ fk: 1 }], [{ fk: 3 }]), /Missing relationship/);
    assert.equal(commits, 0);
    await rows.replacePage(0, [{ fk: 1 }], [{ fk: 2 }]);
    assert.equal(commits, 1);
    assert.deepEqual(await (await engine.collection('rows')).page(0), [{ fk: 2 }]);
});
test('ZIP64 project and session entry reader supports directories and stored blobs', async () => {
    const { readArchive } = await import('../../../app/src/projects/archive.js');
    const { packSessionTo, unpackSession, sessionArchiveEntries, unpackSessionEntries } =
        await import('../../../app/src/session/archive.js');
    const session = {
        id: 'test',
        name: 'Test',
        kind: 'image',
        createdAt: '2026-01-01T00:00:00.000Z',
        media: new Blob(['abc'], { type: 'image/png' }),
    };
    const chunks = [];
    await packSessionTo(session, async (b) => chunks.push(b));
    assert.equal(await (await unpackSession(new Blob(chunks))).media.text(), 'abc');
    assert.equal(
        (await unpackSessionEntries(new Map(await sessionArchiveEntries(session)))).name,
        'Test',
    );
    const archive = [];
    await writeZip64(
        [
            ['folder/', new Blob()],
            ['folder/a', new Blob(['data'])],
        ],
        async (b) => archive.push(b),
    );
    const files = await readArchive(new Blob(archive), { directories: true });
    assert.equal(await files.get('folder/a').text(), 'data');
    assert(files.has('folder/'));
});
test('initial streaming writes enforce foreign keys before making descriptor visible', async () => {
    const relational = {
        ...schema,
        sections: [
            ...schema.sections,
            {
                field: 'target',
                path: 'target/{index}.json',
                index: 'target/index.json',
                batchSize: 2,
                codec: 'json',
            },
        ],
        relationships: [
            { source: 'rows', sourcePath: ['fk'], target: 'target', targetPath: ['id'] },
        ],
    };
    const files = new Map();
    await assert.rejects(
        writeLazyLayout(relational, { rows: [{ fk: 9 }], target: [{ id: 1 }] }, async (p, b) =>
            files.set(p, b),
        ),
        /Missing relationship/,
    );
    assert(!files.has('manifest.json'));
    await writeLazyLayout(relational, { rows: [{ fk: 1 }], target: [{ id: 1 }] }, async (p, b) =>
        files.set(p, b),
    );
    assert(files.has('manifest.json'));
});
test('project package catalogue opens without reading record batches', async () => {
    const { writeProjectDatasetPackages, openProjectDatasetPackages } = await import(
        '../../../app/src/datasets/project-packages.js'
    );
    const config = {
        version: 1,
        id: 'test',
        name: 'Test',
        targetCount: 1,
        quotas: [{ modality: 'text', source: 'local', weight: 1 }],
    };
    const row = { id: 'one', modality: 'text', source: 'local', assets: [], fields: {} };
    const files = new Map();
    await writeProjectDatasetPackages(
        [{ config, records: [row] }],
        async () => undefined,
        async (p, b) => files.set(p, b),
    );
    const batch = files.get('datasets/test/records/0.jsonl');
    files.delete('datasets/test/records/0.jsonl');
    const [opened] = await openProjectDatasetPackages(files, '');
    assert.equal(opened.records.count, 1);
    files.set('datasets/test/records/0.jsonl', batch);
    assert.deepEqual(await opened.records.page(0), [row]);
});
