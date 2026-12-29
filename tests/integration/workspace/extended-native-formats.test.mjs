// tests/integration/workspace/extended-native-formats.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { meshExtension, meshNeedsCompanions } from '../../../app/src/data/model-formats.js';
import { writeZip64 } from '../../../app/src/data/schema/zip64.js';
import { openNativeArchive } from '../../../app/src/datasets/native-archives.js';
import { nativeAlignedSignalView } from '../../../app/src/datasets/native-record-view.js';
import { nativeFormats } from '../../../app/src/datasets/native-registry.js';
import { parseOffMesh } from '../../../app/src/viewers/off-mesh.js';

const config = {
    version: 1,
    id: 'fixture',
    name: 'Fixture',
    targetCount: 0,
    quotas: [{ modality: 'image', source: 'local', weight: 1 }],
};
const schema = (adapter, options) => ({
    format: 'lyrelabs-native-dataset/1',
    id: 'fixture@1',
    config,
    adapter,
    options,
});
function backend(path, blob) {
    const ranges = [];
    return {
        ranges,
        files: {
            async *list() {
                yield path;
            },
            async read() {
                throw Error('Unexpected full read');
            },
            async open(name) {
                assert.equal(name, path);
                return {
                    size: blob.size,
                    revision: 'fixture',
                    async read(offset, length) {
                        ranges.push([offset, length]);
                        assert.ok(offset >= 0 && offset + length <= blob.size);
                        return blob.slice(offset, offset + length);
                    },
                };
            },
        },
    };
}
function tar(name, payload) {
    const head = Buffer.alloc(512);
    const put = (v, o, n) => head.write(v, o, n, 'ascii');
    put(name, 0, 100);
    put('0000644\0', 100, 8);
    put('0000000\0', 108, 8);
    put('0000000\0', 116, 8);
    put(`${payload.length.toString(8).padStart(11, '0')}\0`, 124, 12);
    put('00000000000\0', 136, 12);
    put('        ', 148, 8);
    put('0', 156, 1);
    put('ustar\0', 257, 6);
    put('00', 263, 2);
    put(
        `${head
            .reduce((a, b) => a + b, 0)
            .toString(8)
            .padStart(6, '0')}\0 `,
        148,
        8,
    );
    return Buffer.concat([
        head,
        payload,
        Buffer.alloc(((512 - (payload.length % 512)) % 512) + 1024),
    ]);
}
const child = schema('paths', {
    pattern: '**/{file}',
    extensions: { '.off': 'application/octet-stream' },
    modality: 'image',
    source: 'local',
});
async function scan(source) {
    const result = [];
    for await (const row of source.scan()) result.push(row.value.record.id);
    return result;
}
for (const codec of ['zip', 'tar', 'tar.gz'])
    test(`native ${codec} can compose a directory schema without extracting the collection`, async () => {
        const payload = Buffer.from('OFF\n3 1 0\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n');
        let bytes;
        if (codec === 'zip') {
            const parts = [];
            await writeZip64([['mesh/a.off', new Blob([payload])]], async (b) =>
                parts.push(b.slice()),
            );
            bytes = new Blob(parts);
        } else {
            const raw = tar('mesh/a.off', payload);
            bytes = new Blob([codec === 'tar.gz' ? gzipSync(raw) : raw]);
        }
        const b = backend('data', bytes);
        const source = nativeFormats.open(
            schema('archive', { path: 'data', codec, schema: child }),
            b.files,
        );
        assert.deepEqual(await scan(source), ['mesh/a.off']);
        if (codec === 'tar') assert.ok(b.ranges.every(([o, n]) => n === 512 && o !== 512));
        const selected = await source.openRecord('mesh/a.off');
        assert.equal(
            await (await selected.readAsset(selected.record.assets[0])).text(),
            payload.toString(),
        );
        assert.equal(source.capabilities.patch, false);
    });
test('TAR rejects unsafe paths and corrupt headers', async () => {
    for (const bad of [
        tar('../bad', Buffer.from('x')),
        (() => {
            const b = tar('safe', Buffer.from('x'));
            b[10] = 1;
            return b;
        })(),
    ]) {
        const b = backend('x', new Blob([bad]));
        await assert.rejects(openNativeArchive(b.files, 'x', 'tar'));
    }
});
function edf(width = 2, reserved = '') {
    const n = 2;
    const min = width === 2 ? -32768 : -8388608,
        max = width === 2 ? 32767 : 8388607;
    const f = (value, len) => String(value).padEnd(len, ' ');
    const fixed = Buffer.from(
        [
            f(width === 2 ? '0' : 'X BIOSEMI'.replace(' ', ''), 8),
            f('test', 80),
            f('test', 80),
            f('01.01.26', 8),
            f('00.00.00', 8),
            f(768, 8),
            f(reserved, 44),
            f(2, 8),
            f(1, 8),
            f(n, 4),
        ].join(''),
        'ascii',
    );
    if (width === 3) fixed[0] = 255;
    const cols = [
        [['Cz', 'EOG'], 16],
        [['', ''], 80],
        [['uV', 'uV'], 8],
        [[-100, -100], 8],
        [[100, 100], 8],
        [[min, min], 8],
        [[max, max], 8],
        [['', ''], 80],
        [[2, 2], 8],
        [['', ''], 32],
    ];
    const extra = Buffer.from(
        cols.map(([v, l]) => v.map((x) => f(x, l)).join('')).join(''),
        'ascii',
    );
    const data = Buffer.alloc(8 * width);
    [min, max, 0, 0, max, min, 0, 0].forEach((x, i) => {
        data.writeIntLE(x, i * width, width);
    });
    return new Blob([fixed, extra, data]);
}
for (const [width, ext] of [
    [2, 'edf'],
    [3, 'bdf'],
])
    test(`${ext} reads calibrated selected signal ranges`, async () => {
        const b = backend(`x.${ext}`, edf(width));
        const source = nativeFormats.open(
            schema('signal.edf', { path: `x.${ext}`, channel: 0 }),
            b.files,
        );
        assert.deepEqual(await scan(source), ['0', '1']);
        assert.ok(b.ranges.every(([o]) => o < 768));
        const selected = await source.openRecord('1');
        assert.deepEqual(selected.record.fields.signals[0].values, [100, -100]);
        assert.equal(selected.record.fields.startSeconds, 1);
        assert.ok(b.ranges.some(([o, n]) => o === 768 + 4 * width && n === 2 * width));
    });
test('EDF rejects discontinuous time rather than inventing timestamps', async () => {
    const b = backend('x.edf', edf(2, 'EDF+D'));
    await assert.rejects(
        nativeFormats.open(schema('signal.edf', { path: 'x.edf' }), b.files).count(),
        /Discontinuous/,
    );
});
test('3D recognition and bounded OFF geometry', () => {
    assert.equal(meshExtension('mesh.GLB'), '.glb');
    assert.equal(meshExtension('mesh.fbx'), '.fbx');
    assert.equal(meshExtension('mesh.txt'), undefined);
    assert.equal(meshNeedsCompanions('mesh.gltf'), true);
    const mesh = parseOffMesh('OFF\n4 1 0\n0 0 0\n1 0 0\n1 1 0\n0 1 0\n4 0 1 2 3');
    assert.equal(mesh.positions.length, 12);
    assert.deepEqual([...mesh.indices], [0, 1, 2, 0, 2, 3]);
    assert.throws(() => parseOffMesh('OFF\n3 1 0\n0 0 0\n1 0 0\n0 1 0\n3 0 1 9'));
});

for (const [width, ext] of [
    [2, 'edf'],
    [3, 'bdf'],
]) {
    test(`${ext} aligned native review preserves unequal rates and calibrated samples`, async () => {
        const header = Buffer.from(await edf(width).slice(0, 768).arrayBuffer());
        header.write('4       2       ', 256 + 216 * 2, 16, 'ascii');
        const min = width === 2 ? -32768 : -8388608;
        const max = width === 2 ? 32767 : 8388607;
        const raw = Buffer.alloc(12 * width);
        [min, max, min, max, max, min, max, min, max, min, min, max].forEach((v, i) => {
            raw.writeIntLE(v, i * width, width);
        });
        const path = `aligned.${ext}`;
        const b = backend(path, new Blob([header, raw]));
        const source = nativeFormats.open(schema('signal.edf', { path }), b.files);
        assert.deepEqual(await scan(source), ['0', '1']);
        const selected = await source.openRecord('1');
        const view = nativeAlignedSignalView(selected.record.fields);
        const data = JSON.parse(await view.input.blob.text());
        assert.deepEqual(
            data.channels.map((c) => c.time),
            [
                [1, 1.25, 1.5, 1.75],
                [1, 1.5],
            ],
        );
        assert.deepEqual(
            data.channels.map((c) => c.values),
            [
                [100, -100, 100, -100],
                [-100, 100],
            ],
        );
        assert.equal(data.endSeconds, 2);
        assert.deepEqual(selected.record.assets, []);
        assert.ok(b.ranges.some(([o, n]) => o === 768 + 6 * width && n === 4 * width));
    });
}
