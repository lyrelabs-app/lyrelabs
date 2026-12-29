// tests/integration/datasets/native-datasets.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { directoryFiles } from '../../../app/src/datasets/directory.js';
import { pairedComparison } from '../../../app/src/evaluation/paired.js';
import {
    parseEvaluationRun,
    resultCSV,
    validateBenchmarkRows,
} from '../../../app/src/evaluation/results.js';
import { parseDataset } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/datasets/benchmark-dataset.js';
import {
    nativeDataset,
    registerDataset,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/datasets/native.js';
import {
    rasterAnnotations,
    rasterDensity,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/datasets/raster.js';
import {
    benchmarkPlan,
    imageProtocol,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/image-benchmark.js';

const mit = [
    'ALLSTIMULI/a.jpeg',
    'ALLFIXATIONMAPS/a_fixPts.jpg',
    'ALLFIXATIONMAPS/a_fixMap.jpg',
    'ALLFIXATIONMAPS/unused_fixPts.jpg',
];
const cat = [
    'trainSet/Stimuli/Action/001.jpg',
    'trainSet/FIXATIONLOCS/Action/001.png',
    'trainSet/FIXATIONMAPS/Action/001.jpg',
    'trainSet/Stimuli/Object/001.jpg',
    'trainSet/FIXATIONLOCS/Object/001.png',
    'trainSet/FIXATIONMAPS/Object/001.jpg',
];
const fixatons = ['STIMULI/b.jpg', 'FIXATION_MAPS/b.png', 'SALIENCY_MAPS/b.png'];
const frame = (video, number) => [
    `frames/${video}/${number}.jpg`,
    `annotation/${video}/fixation/${number}.png`,
    `annotation/${video}/maps/${number}.png`,
];

test('native datasets register by exact relative stem and do not open media or annotations', async () => {
    const dataset = await registerDataset(
        'mit1003',
        'release',
        30,
        async () => {
            throw Error('unexpected read');
        },
        async () => mit,
    );
    assert.deepEqual(dataset.samples, [
        { id: 'a', image: mit[0], annotations: mit[1], densityMap: mit[2] },
    ]);
    assert.deepEqual(
        nativeDataset('cat2000', cat, '1').samples.map((s) => s.id),
        ['Action/001', 'Object/001'],
    );
    assert.equal(nativeDataset('fixatons', fixatons, '1').samples[0].densityMap, fixatons[2]);
    assert.throws(() => nativeDataset('mit1003', mit.slice(0, 2), '1'), /Missing density/);
    assert.throws(
        () => nativeDataset('cat2000', [...cat, 'trainSet/Stimuli/Action/001.png'], '1'),
        /Ambiguous/,
    );
    assert.throws(() => nativeDataset('mit1003', [...mit, '../secret'], '1'), /Invalid relative/);
    assert.throws(() => nativeDataset('fixatons', [], '1'), /No supported samples/);
    assert.throws(() => nativeDataset('fixatons', fixatons, ''), /version/);
});

test('directory enumeration accesses names without calling getFile', async () => {
    const directory = {
        async *entries() {
            yield [
                'images',
                {
                    kind: 'directory',
                    async *entries() {
                        yield ['a.png', { kind: 'file' }];
                    },
                },
            ];
            yield ['.hidden', { kind: 'file' }];
            yield ['dataset.json', { kind: 'file' }];
        },
    };
    assert.deepEqual(await directoryFiles(directory)(), ['images/a.png', 'dataset.json']);
});

test('DHF1K selects only declared validation videos and one-based stride, preserving groups', () => {
    const dataset = nativeDataset(
        'dhf1k',
        [
            ...frame('600', '0001'),
            ...frame('601', '0001'),
            ...frame('601', '0002'),
            ...frame('601', '0031'),
            ...frame('700', '0001'),
            ...frame('701', '0001'),
        ],
        '1',
        30,
    );
    assert.equal(dataset.framewise, true);
    assert.deepEqual(
        dataset.samples.map((s) => [s.id, s.group]),
        [
            ['601/0001', '601'],
            ['601/0031', '601'],
            ['700/0001', '700'],
        ],
    );
    assert.equal(imageProtocol(dataset), 'framewise-saliency-grid128-v1+flow-runtime-v2');
    assert.throws(() => nativeDataset('dhf1k', frame('601', '0001'), '1', 0), /stride/);
    assert.throws(() => parseDataset({ ...dataset, schema: 1, framewise: false }), /Framewise/);
});

test('raster annotations threshold fixation pixels, preserve original coordinates and reject incompatible data', () => {
    const raster = { width: 2, height: 2, values: Uint8Array.of(0, 127, 128, 255) };
    const density = { ...raster, values: Uint8Array.of(1, 2, 3, 4) };
    assert.deepEqual(rasterAnnotations(raster, density), {
        fixations: [
            { x: 0.25, y: 0.75 },
            { x: 0.75, y: 0.75 },
        ],
        density,
        imageSize: { width: 2, height: 2 },
    });
    assert.throws(() => rasterAnnotations(raster, { ...density, height: 3 }), /dimensions/);
    assert.throws(
        () => rasterAnnotations({ ...raster, values: new Uint8Array(4) }, density),
        /No occupied/,
    );
    assert.throws(() => rasterDensity({ ...density, values: new Uint8Array(4) }), /Empty/);
});

test('framewise plans retain raster paths and grouping through report import and reject altered groups', () => {
    const dataset = nativeDataset('dhf1k', frame('601', '0001'), '1');
    const plan = benchmarkPlan(dataset, [{ name: 'Model', key: 'model' }]);
    const sample = dataset.samples[0];
    const row = {
        sample: sample.id,
        reference: sample.annotations,
        group: sample.group,
        model: 'Model',
        modelKey: JSON.stringify(['model', 'wasm']),
        benchmarkKey: 'model',
        metrics: { nss: 1 },
    };
    const report = {
        schema: 1,
        dataset: 'DHF',
        protocol: imageProtocol(dataset),
        startedAt: '2026-01-01',
        rows: [row],
        errors: [],
        status: 'complete',
        plan,
    };
    assert.deepEqual(parseEvaluationRun(JSON.stringify(report)), report);
    assert.throws(() => validateBenchmarkRows(plan, [{ ...row, group: '602' }]), /unexpected/);
    assert.match(resultCSV([row]), /Video group/);
});

test('video paired comparison averages shared frames within each video, not across all frames', () => {
    const row = (sample, group, modelKey, nss) => ({
        sample,
        group,
        reference: sample,
        modelKey,
        metrics: { nss },
    });
    const rows = [
        row('1', 'a', 'A', 2),
        row('1', 'a', 'B', 0),
        row('2', 'a', 'A', 4),
        row('2', 'a', 'B', 0),
        row('3', 'a', 'A', 100),
        row('4', 'b', 'A', 1),
        row('4', 'b', 'B', 0),
    ];
    const comparison = pairedComparison(rows, 'A', 'B', 'nss');
    assert.equal(comparison.n, 2);
    assert.equal(comparison.difference, 2);
    assert.deepEqual(
        comparison.observations.map((o) => o.references),
        [2, 1],
    );
    assert.equal(
        pairedComparison(
            rows.filter((r) => r.group === 'a'),
            'A',
            'B',
            'nss',
        ).lower,
        null,
    );
});

test('temporal manifests preserve clip order and audio alignment in checkpoints', async () => {
    const { supportsDatasetBenchmark, temporalInputs } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/image-benchmark.js'
    );
    const sample = {
        id: 'v/2',
        image: 'v/2.png',
        annotations: 'v/2.json',
        group: 'v',
        clip: { fps: 10, frames: ['v/1.png', 'v/2.png'] },
        audio: { rate: 16000, path: 'v/audio.json' },
    };
    const manifest = {
        schema: 1,
        name: 'AV',
        version: '1',
        split: 'test',
        framewise: true,
        samples: [sample],
    };
    const dataset = parseDataset(manifest);
    assert.equal(imageProtocol(dataset), 'temporal-saliency-grid128-v1+flow-runtime-v2');
    const spec = {
        kind: 'saliency',
        clipFrames: 2,
        clipFps: 10,
        audioInput: 'pcm',
        audioRate: 16000,
        audioSamples: 128,
    };
    assert.equal(supportsDatasetBenchmark({ spec }, dataset), true);
    assert.equal(supportsDatasetBenchmark({ spec: { ...spec, clipFps: 20 } }, dataset), false);
    assert.equal(supportsDatasetBenchmark({ spec }, null), false);
    assert.throws(
        () =>
            parseDataset({
                ...manifest,
                samples: [{ ...sample, clip: { fps: 10, frames: ['v/2.png', 'v/1.png'] } }],
            }),
        /ending at/,
    );
    assert.throws(() => parseDataset({ ...manifest, framewise: false }), /grouped framewise/);
    assert.throws(
        () =>
            parseDataset({
                ...manifest,
                samples: [{ ...sample, audio: { rate: 16000, path: '../audio.json' } }],
            }),
        /Invalid relative/,
    );
    const plan = benchmarkPlan(dataset, [{ key: 'a', name: 'A' }]);
    const report = {
        schema: 1,
        plan,
        protocol: imageProtocol(dataset),
        dataset: 'AV',
        startedAt: '2026-01-01',
        rows: [],
        errors: [],
        status: 'cancelled',
    };
    assert.deepEqual(parseEvaluationRun(JSON.stringify(report)), report);
    const audioSpec = { ...spec, clipFrames: undefined };
    const inputs = await temporalInputs(
        audioSpec,
        sample,
        async () =>
            new Blob([JSON.stringify(Array.from({ length: 130 }, (_, index) => index / 130))]),
        new Blob(),
    );
    assert.equal(inputs.clip, null);
    assert.equal(inputs.audio.length, 128);
    assert.ok(Math.abs(inputs.audio[0] - 2 / 130) < 1e-6);
    await assert.rejects(
        temporalInputs(audioSpec, sample, async () => new Blob(['[1,2]']), new Blob()),
        /PCM/,
    );
});

test('DHF1K builds chronological clips from external extracted frames, without crossing videos or filling gaps', () => {
    const paths = [
        ...frame('601', '0001'),
        ...frame('601', '0002'),
        ...frame('601', '0003'),
        ...frame('602', '0001'),
        ...frame('602', '0002'),
        ...frame('602', '0003'),
    ];
    const dataset = nativeDataset('dhf1k', paths, '1', 1, { frames: 3, fps: 30 });
    assert.deepEqual(
        dataset.samples.map((sample) => sample.id),
        ['601/0003', '602/0003'],
    );
    assert.deepEqual(dataset.samples[0].clip, {
        fps: 30,
        frames: ['frames/601/0001.jpg', 'frames/601/0002.jpg', 'frames/601/0003.jpg'],
    });
    assert.equal(imageProtocol(dataset), 'temporal-saliency-grid128-v1+flow-runtime-v2');
    assert.throws(
        () =>
            nativeDataset(
                'dhf1k',
                paths.filter((path) => path !== 'frames/601/0002.jpg'),
                '1',
                1,
                { frames: 3, fps: 30 },
            ),
        /Missing clip frame/,
    );
    assert.throws(
        () => nativeDataset('dhf1k', paths, '1', 1, { frames: 65, fps: 30 }),
        /Clip requires/,
    );
    assert.throws(
        () => nativeDataset('dhf1k', [...paths, 'frames/0601/1.jpg'], '1', 1),
        /Ambiguous/,
    );
});
