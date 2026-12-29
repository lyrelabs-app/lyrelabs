// tests/integration/datasets/linked-originals.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    assetByteSource,
    linkedAsset,
    requireMaterializedAsset,
    residentAssetBytes,
} from '../../../app/src/data/linked-assets.js';
import { MemoryKeys } from '../../../app/src/data/schema/query.js';
import { indexNativeSource } from '../../../app/src/datasets/native-index.js';
import {
    nativeProjectArchiveEntries,
    readNativeProjectArchive,
} from '../../../app/src/datasets/native-project-archive.js';
import { nativeFormats } from '../../../app/src/datasets/native-registry.js';
import { openTablePages } from '../../../app/src/domains/tabular/paged.js';
import { sampleTabKey } from '../../../app/src/viewers/sample-tabs.js';
import { automaticViewport, viewportRegistry } from '../../../app/src/viewers/viewport.js';

const schema = {
    format: 'lyrelabs-native-dataset/1',
    id: 'linked-files',
    config: {
        version: 1,
        id: 'linked-files',
        name: 'Linked originals',
        targetCount: 3,
        quotas: [{ modality: 'text', source: 'device', count: 3 }],
    },
    adapter: 'paths',
    options: {
        pattern: '**/{record}',
        extensions: {
            '.csv': 'text/csv',
            '.bin': 'application/octet-stream',
            '.mcap': 'application/octet-stream',
        },
        modality: 'text',
        source: 'device',
    },
};
test('indexed physical data supports a selected source and no full reads across unrelated formats', async () => {
    const reads = [];
    const size = 1_420_000_000;
    const files = {
        async *list() {
            yield 'signal.csv';
            yield 'data.bin';
            yield 'vehicle.mcap';
        },
        async read() {
            throw Error('Unexpected whole-file materialization');
        },
        async open(path) {
            return {
                size,
                stamp: `${path}:snapshot`,
                async read(offset, length, signal) {
                    signal?.throwIfAborted();
                    reads.push([path, offset, length]);
                    return new Blob([new Uint8Array(length)]);
                },
            };
        },
    };
    const source = await indexNativeSource(nativeFormats.open(schema, files), new MemoryKeys());
    assert.equal(reads.length, 0);
    for (const [name, viewer] of [
        ['signal.csv', 'tabular.paged'],
        ['data.bin', 'core.linked-bytes'],
        ['vehicle.mcap', 'rosbag.multimodal'],
    ]) {
        const original = await source.openAsset(name, 0);
        assert.equal(original.file.size, size);
        const asset = await linkedAsset(
            original.name,
            original.mime,
            { datasetId: schema.config.id, recordId: name, assetIndex: 0 },
            original.file,
        );
        assert.equal(asset.linkedSource.size, size);
        assert.equal(asset.blob.size, 64 * 1024);
        assert.equal(residentAssetBytes(asset), 64 * 1024);
        assert.equal(automaticViewport(asset).id, viewer);
        assert.throws(() => requireMaterializedAsset(asset), /browsing/);
        const page = await assetByteSource(asset).read(size - 4, 4);
        assert.equal(page.size, 4);
        const abort = new AbortController();
        abort.abort();
        await assert.rejects(() => assetByteSource(asset).read(0, 1, abort.signal), /abort/i);
        assert.ok(sampleTabKey(asset).includes(`${name}:snapshot`));
        for (const descriptor of viewportRegistry.list())
            if (descriptor.supports(asset)) assert.equal(descriptor.linkedSourceAccess, true);
    }
    assert.equal(reads.length, 6);
    assert.ok(reads.every(([, , length]) => length <= 64 * 1024));
});
test('native real Blob snapshots require neither prefix reads nor a hash pass', async () => {
    const blob = new File(['ordinary bytes'], 'recording.mp4', {
        lastModified: 1,
        type: 'video/mp4',
    });
    const asset = await linkedAsset(
        blob.name,
        blob.type,
        { datasetId: 'd', recordId: 'r', assetIndex: 0 },
        {
            blob,
            size: blob.size,
            stamp: 'metadata',
            async read() {
                throw Error('Unexpected read');
            },
        },
    );
    assert.equal(asset.blob, blob);
    assert.equal(residentAssetBytes(asset), 0);
    assert.equal(asset.reference, undefined);
    assert.equal(automaticViewport(asset), undefined);
});
test('reference-only native archive preserves ID and schema without reading originals', async () => {
    const base = 'projects/p/lab/';
    const original = {
        schema,
        reference: { kind: 'file', name: 'vehicle.mcap' },
        files: {
            async read() {
                throw Error('Unexpected media read');
            },
            list() {
                throw Error('Unexpected directory enumeration');
            },
        },
    };
    const files = new Map([
        [`${base}native-datasets/index.json`, new Blob([JSON.stringify([schema.config.id])])],
    ]);
    for await (const [path, blob] of nativeProjectArchiveEntries(
        base,
        original,
        (async function* () {})(),
    ))
        files.set(path, blob);
    assert.equal(files.size, 3);
    const [restored] = await readNativeProjectArchive(files, base);
    assert.equal(restored.schema.config.id, schema.config.id);
    assert.deepEqual(restored.reference, original.reference);
    await assert.rejects(async () => {
        for await (const _ of nativeProjectArchiveEntries(
            base,
            original,
            (async function* () {
                yield {};
            })(),
        )) {
        }
    }, /saved reviews/);
    files.set(`${base}native-datasets/${schema.config.id}/files/hidden.bin`, new Blob(['bytes']));
    await assert.rejects(() => readNativeProjectArchive(files, base), /must not contain/);
});

test('the same table pager reads large linked CSV data incrementally', async () => {
    const size = 1_420_000_004;
    let requested = 0;
    const asset = await linkedAsset(
        'measurements.csv',
        'text/csv',
        { datasetId: 'd', recordId: 'r', assetIndex: 0 },
        {
            size,
            stamp: 'csv',
            async read(offset, length) {
                requested += length;
                const text = new Uint8Array(length);
                const header = new TextEncoder().encode('a,b\n'),
                    row = new TextEncoder().encode('1,2\n');
                for (let i = 0; i < length; i++)
                    text[i] = offset + i < 4 ? header[offset + i] : row[(offset + i - 4) % 4];
                return new Blob([text]);
            },
        },
    );
    const pager = openTablePages(asset);
    try {
        const first = await pager.read(0);
        assert.deepEqual(first.table.columns, ['a', 'b']);
        assert.deepEqual(first.table.rows[0], ['1', '2']);
        assert.ok(first.hasNext);
        assert.ok(requested <= 4 * 1024 * 1024);
    } finally {
        pager.dispose();
    }
});

test('linked review edits are snapshot and channel scoped without materializing the original', async () => {
    const { linkedAnnotationTarget } = await import('../../../app/src/data/linked-assets.js');
    const { applyViewportEdit } = await import('../../../app/src/viewers/viewport-editing.js');
    const { annotationBelongsToSample } = await import(
        '../../../app/src/session/source-collection.js'
    );
    const { validateAnnotations } = await import('../../../app/src/annotations/document.js');
    const { SampleTabStore } = await import('../../../app/src/viewers/sample-tabs.js');
    const blob = new Blob(['recording']);
    const make = (stamp, recordId = 'record') =>
        linkedAsset(
            'test.mcap',
            'application/octet-stream',
            { datasetId: 'd', recordId, assetIndex: 0 },
            {
                blob,
                size: blob.size,
                stamp,
                async read() {
                    throw Error('Unexpected byte read');
                },
            },
        );
    const sample = await make('original'),
        same = await make('original'),
        changed = await make('changed'),
        other = await make('original', 'other');
    const target = linkedAnnotationTarget(sample);
    assert.match(target, /^linked:[a-f0-9]{64}$/);
    assert.equal(target, linkedAnnotationTarget(same));
    assert.notEqual(target, linkedAnnotationTarget(changed));
    assert.notEqual(target, linkedAnnotationTarget(other));
    const first = applyViewportEdit(
        sample,
        sample,
        target,
        [],
        {
            type: 'add',
            draft: {
                geometry: {
                    type: 'box',
                    points: [
                        [0.1, 0.1],
                        [0.9, 0.9],
                    ],
                },
                sourceChannel: '/camera/front',
                label: 'car',
                timeMs: 150.25,
            },
        },
        () => 'one',
    );
    assert.equal(first[0].sourceChannel, '/camera/front');
    assert.equal(first[0].timeMs, 150.25);
    assert.ok(annotationBelongsToSample(first[0], same));
    assert.ok(!annotationBelongsToSample(first[0], changed));
    assert.throws(() => validateAnnotations({ version: 1, items: first }, ['a'.repeat(64)]));
    const second = applyViewportEdit(sample, sample, target, first, {
        type: 'replace',
        before: first[0],
        after: { ...first[0], sourceChannel: '/camera/rear', label: 'car' },
    });
    assert.equal(second[0].sourceChannel, '/camera/front');
    const tabs = new SampleTabStore();
    const key = sampleTabKey(sample);
    tabs.open(key, sample, []);
    tabs.commit(key, second);
    assert.ok(tabs.dirty(key));
    assert.throws(
        () => tabs.commit(key, [{ ...second[0], assetHash: linkedAnnotationTarget(changed) }]),
        /snapshot/,
    );
    assert.throws(() => requireMaterializedAsset(sample), /browsing/);
});
