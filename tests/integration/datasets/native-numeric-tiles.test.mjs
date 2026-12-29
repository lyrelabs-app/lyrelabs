// tests/integration/datasets/native-numeric-tiles.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync, gzipSync } from 'node:zlib';

import { nativeRecordSnapshot } from '../../../app/src/datasets/explore-records.js';
import {
    nativeTileOffset,
    nativeWindowIndex,
    nativeWindowSpans,
    planNativeNumericWindow,
} from '../../../app/src/datasets/native-numeric.js';
import { nativeGridView, nativeVolumeView } from '../../../app/src/datasets/native-record-view.js';
import { nativeFormats } from '../../../app/src/datasets/native-registry.js';
import { nativeValueTargetView } from '../../../app/src/datasets/native-value-annotations.js';
import { parseGridField } from '../../../app/src/domains/fields/grid.js';
import { automaticViewport } from '../../../app/src/viewers/viewport.js';

const config = {
    version: 1,
    id: 'fixture',
    name: 'Fixture',
    targetCount: 0,
    quotas: [{ modality: 'numeric', source: 'local', weight: 1 }],
};
const schema = (adapter, options) => ({
    format: 'lyrelabs-native-dataset/1',
    id: 'fixture@1',
    adapter,
    options,
    config,
});
function backend(entries) {
    const ranges = [];
    return {
        ranges,
        files: {
            async read() {
                throw Error('Whole-file read unexpected');
            },
            async open(path) {
                const blob = entries[path];
                if (!blob) throw new DOMException('Missing', 'NotFoundError');
                return {
                    size: blob.size,
                    revision: 'tile-fixture',
                    async read(offset, length, signal) {
                        signal?.throwIfAborted();
                        ranges.push([path, offset, length]);
                        return blob.slice(offset, offset + length);
                    },
                };
            },
        },
    };
}
function npy(shape, payload) {
    const literal = `{'descr': '<i2', 'fortran_order': False, 'shape': (${shape.join(', ')}), }`;
    const length = Math.ceil((10 + literal.length + 1) / 64) * 64 - 10;
    const header = Buffer.alloc(10 + length, 32);
    header[0] = 0x93;
    header.write('NUMPY', 1);
    header[6] = 1;
    header[7] = 0;
    header.writeUInt16LE(length, 8);
    header.write(literal, 10);
    header[header.length - 1] = 10;
    return { blob: new Blob([header, payload]), offset: header.length };
}
const int16 = (size) => {
    const values = new Int16Array(size);
    for (let i = 0; i < size; i++) values[i] = (i % 30000) - 15000;
    return values;
};
const zmeta = (shape, chunks, codec = null) =>
    new Blob([
        JSON.stringify({
            zarr_format: 2,
            shape,
            chunks,
            dtype: '<i2',
            compressor: codec ? { id: codec } : null,
            fill_value: -7,
            filters: null,
            order: 'C',
        }),
    ]);

test('plane tile ordinals cover a higher-rank array exactly once, with clipped edges and absolute plane indices', () => {
    const shape = [2, 3, 70, 130],
        origin = [3, 7, 11, 19];
    const first = planNativeNumericWindow(shape, 0, origin);
    assert.deepEqual(first.grid, { shape: [64, 64], origin: [11, 19] });
    assert.deepEqual(first.tile.plane, [3, 7]);
    assert.equal(first.tile.total, 36);
    const visited = new Uint8Array(first.total);
    for (let ordinal = 0; ordinal < first.tile.total; ordinal++) {
        const offset = nativeTileOffset(first.tile, ordinal);
        const window = planNativeNumericWindow(shape, offset, origin);
        assert.equal(window.tile.index, ordinal);
        const spans = [...nativeWindowSpans(window)];
        assert.ok(spans.length <= 64);
        assert.equal(
            spans.reduce((n, span) => n + span.count, 0),
            window.count,
        );
        for (let i = 0; i < window.count; i++) {
            const index = nativeWindowIndex(window, i);
            assert.equal(visited[index], 0);
            visited[index] = 1;
        }
    }
    assert.ok(visited.every((n) => n === 1));
    const last = planNativeNumericWindow(shape, nativeTileOffset(first.tile, 35), origin);
    assert.deepEqual(last.grid, { shape: [6, 2], origin: [75, 147] });
    assert.deepEqual(last.tile.plane, [4, 9]);
    assert.equal(nativeWindowIndex(last, last.count - 1), first.total - 1);
    assert.throws(() => planNativeNumericWindow(shape, 1, origin), /offset/);
    assert.throws(() => nativeTileOffset(first.tile, 36), /index/);
    assert.throws(() => nativeWindowIndex(last, last.count), /index/);
    const huge = planNativeNumericWindow([100000, 4097, 4097], 0);
    const end = planNativeNumericWindow(
        [100000, 4097, 4097],
        nativeTileOffset(huge.tile, huge.tile.total - 1),
    );
    assert.equal(nativeWindowIndex(end, end.count - 1), huge.total - 1);
});

test('wide NPY values use at most 64 exact ranges per tile, retaining record and plane indices', async () => {
    const shape = [2, 3, 70, 2051],
        rowSize = 3 * 70 * 2051;
    const values = int16(shape[0] * rowSize),
        file = npy(shape, values);
    const b = backend({ 'wide.npy': file.blob });
    const source = nativeFormats.open(schema('numpy.npy', { path: 'wide.npy' }), b.files);
    const offset = 70 * 2051 + 64 * 2051 + 2048;
    const tile = await source.openNumericWindow('1', offset);
    assert.deepEqual(tile.tile.plane, [1]);
    assert.deepEqual(tile.grid, { shape: [6, 3], origin: [64, 2048] });
    assert.equal(tile.count, 18);
    assert.deepEqual(
        tile.record.fields.values,
        Array.from(
            { length: 18 },
            (_, i) => values[rowSize + offset + Math.floor(i / 3) * 2051 + (i % 3)],
        ),
    );
    assert.deepEqual(
        b.ranges.filter(([, pos]) => pos >= file.offset),
        Array.from({ length: 6 }, (_, i) => [
            'wide.npy',
            file.offset + (rowSize + offset + i * 2051) * 2,
            6,
        ]),
    );
    assert.equal(tile.dataRevision, 'tile-fixture');
    assert.deepEqual(tile.record.fields.windowTile, tile.tile);
    assert.deepEqual(tile.record.assets, []);
    const grid = nativeGridView({ ...tile.record.fields, ...tile.grid });
    assert.deepEqual(parseGridField(await grid.input.blob.text()).origin, [2048, 64, 0]);
    const snapshot = await nativeRecordSnapshot('fixture', { record: tile.record });
    const next = await source.openNumericWindow(
        '1',
        nativeTileOffset(tile.tile, tile.tile.index + 1),
    );
    assert.notEqual(
        snapshot.valueDigest,
        (await nativeRecordSnapshot('fixture', { record: next.record })).valueDigest,
    );
    await assert.rejects(source.openNumericWindow('1', offset + 1), /offset/);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(source.openNumericWindow('1', offset, abort.signal), /abort/i);
});

test('wide records within full-reader limits also gain bounded Explore tiles without changing full data access', async () => {
    const shape = [1, 4, 2051],
        values = int16(4 * 2051);
    const b = backend({ 'wide.npy': npy(shape, values).blob });
    const source = nativeFormats.open(schema('numpy.npy', { path: 'wide.npy' }), b.files);
    assert.deepEqual((await source.openNumericWindow('0', 0)).grid, {
        shape: [4, 64],
        origin: [0, 0],
    });
    assert.deepEqual((await source.openRecord('0')).record.fields.values, Array.from(values));
});

for (const codec of [null, 'gzip', 'zlib'])
    test(`3D clipped Zarr ${codec ?? 'raw'} tiles preserve the selected plane and skip padded columns`, async () => {
        const shape = [5, 70, 515],
            chunks = [4, 256, 512],
            values = int16(chunks.reduce((a, b) => a * b));
        const raw = Buffer.from(values.buffer),
            data = codec === 'gzip' ? gzipSync(raw) : codec === 'zlib' ? deflateSync(raw) : raw;
        const b = backend({
            'array/.zarray': zmeta(shape, chunks, codec),
            'array/0.0.1': new Blob([data]),
        });
        const source = nativeFormats.open(schema('array.zarr-v2', { path: 'array' }), b.files);
        const offset = 2 * 70 * 3 + 64 * 3;
        const selected = await source.openNumericWindow('1', offset);
        assert.deepEqual(selected.grid, { shape: [6, 3], origin: [64, 512] });
        assert.deepEqual(selected.tile.plane, [2]);
        assert.deepEqual(
            selected.record.fields.values,
            Array.from(
                { length: 18 },
                (_, i) => values[(2 * 256 + 64 + Math.floor(i / 3)) * 512 + (i % 3)],
            ),
        );
        const reads = b.ranges.filter(([path]) => path === 'array/0.0.1');
        if (!codec)
            assert.deepEqual(
                reads,
                Array.from({ length: 6 }, (_, i) => [
                    'array/0.0.1',
                    (2 * 256 + 64 + i) * 512 * 2,
                    6,
                ]),
            );
        else assert.ok(reads.every(([, , length]) => length <= 1024 * 1024));
        const missing = await source.openNumericWindow('3', 0);
        assert.deepEqual(missing.tile.plane, [4]);
        assert.ok(missing.record.fields.values.every((value) => value === -7));
        assert.equal(missing.dataRevision, 'missing');
    });

test('wide FITS tile uses calibrated original samples and preserves missing pixels', async () => {
    const width = 2051,
        height = 64,
        card = (key, value) => `${key.padEnd(8)}= ${value}`.padEnd(80);
    const header = Buffer.from(
        [
            card('SIMPLE', 'T'),
            card('BITPIX', '16'),
            card('NAXIS', '2'),
            card('NAXIS1', String(width)),
            card('NAXIS2', String(height)),
            card('BSCALE', '2'),
            card('BZERO', '10'),
            card('BLANK', '-999'),
            'END'.padEnd(80),
        ]
            .join('')
            .padEnd(2880),
    );
    const data = Buffer.alloc(Math.ceil((width * height * 2) / 2880) * 2880);
    for (let i = 0; i < width * height; i++) data.writeInt16BE(i % 30000, i * 2);
    data.writeInt16BE(-999, 2048 * 2);
    const b = backend({ 'wide.fits': new Blob([header, data]) });
    const source = nativeFormats.open(
        schema('image.fits', { path: 'wide.fits', rows: height }),
        b.files,
    );
    const tile = await source.openNumericWindow('0', 2048);
    assert.deepEqual(tile.grid, { shape: [64, 3], origin: [0, 2048] });
    assert.equal(tile.record.fields.values[0], null);
    assert.equal(tile.record.fields.values[3], ((width + 2048) % 30000) * 2 + 10);
    assert.deepEqual(
        b.ranges.filter(([, pos]) => pos >= 2880),
        Array.from({ length: 64 }, (_, i) => ['wide.fits', 2880 + (2048 + i * width) * 2, 6]),
    );
    assert.equal(nativeGridView({ ...tile.record.fields, ...tile.grid }), undefined);
});

test('wide NIfTI tile preserves original frame, spacing and big-endian calibrated values', async () => {
    const width = 2051,
        height = 20,
        frames = 2,
        header = Buffer.alloc(352);
    header.writeInt32BE(348, 0);
    [4, width, height, 1, frames].forEach((v, i) => {
        header.writeInt16BE(v, 40 + i * 2);
    });
    header.writeInt16BE(4, 70);
    header.writeInt16BE(16, 72);
    [1, 2, 3, 4].forEach((v, i) => {
        header.writeFloatBE(v, 76 + 4 * i);
    });
    header.writeFloatBE(352, 108);
    header.writeFloatBE(2, 112);
    header.writeFloatBE(1, 116);
    header[123] = 2;
    header.write('n+1\0', 344);
    const data = Buffer.alloc(width * height * frames * 2);
    for (let i = 0; i < data.length / 2; i++) data.writeInt16BE(i % 30000, i * 2);
    const b = backend({ 'wide.nii': new Blob([header, data]) });
    const source = nativeFormats.open(
        schema('volume.nifti', { path: 'wide.nii', rows: height }),
        b.files,
    );
    const tile = await source.openNumericWindow('1', 2048);
    assert.deepEqual(tile.grid, { shape: [20, 3], origin: [0, 2048] });
    assert.equal(tile.record.fields.frame, 1);
    assert.deepEqual(tile.record.fields.spacing, [2, 3, 4]);
    const start = width * height + 2048;
    assert.deepEqual(
        tile.record.fields.values,
        Array.from(
            { length: 60 },
            (_, i) => ((start + Math.floor(i / 3) * width + (i % 3)) % 30000) * 2 + 1,
        ),
    );
    assert.deepEqual(
        b.ranges.filter(([, pos]) => pos >= 352),
        Array.from({ length: 20 }, (_, i) => ['wide.nii', 352 + (start + i * width) * 2, 6]),
    );
});

test('complete native 3D chunks reuse registered scientific field planes without synthetic media ownership', async () => {
    const values = int16(24);
    const b = backend({
        'array/.zarray': zmeta([4, 6, 8], [2, 3, 4]),
        'array/1.1.1': new Blob([values]),
    });
    const source = nativeFormats.open(schema('array.zarr-v2', { path: 'array' }), b.files);
    const selected = await source.openRecord('7');
    assert.equal(await source.openNumericWindow('7', 0), undefined);
    const view = nativeVolumeView(selected.record.fields);
    assert.equal(view.kind, 'stored-volume');
    assert.equal(view.input.reference, undefined);
    const field = parseGridField(await view.input.blob.text());
    assert.deepEqual(field.dimensions, [4, 3, 2]);
    assert.deepEqual(field.origin, [4, 3, 2]);
    assert.deepEqual(field.values, Array.from(values));
    assert.equal(automaticViewport(view.input).id, 'field.grid');
    assert.equal(nativeValueTargetView(selected.record, { kind: 'grid' }), undefined);
    const plane = nativeValueTargetView(selected.record, {
        kind: 'volume-plane',
        axis: 2,
        index: 1,
    });
    assert.deepEqual(
        parseGridField(await plane.input.blob.text()).values,
        Array.from(values.slice(12)),
    );
    assert.equal(plane.input.reference, undefined);
    assert.equal(
        nativeVolumeView({ ...selected.record.fields, values: [null, ...values.slice(1)] }),
        undefined,
    );
});
