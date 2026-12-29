// tests/integration/sessions/playback-archive.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { stagePredictions } from '../../../app/src/annotations/document.js';
import { identifyBinaryArtifact } from '../../../app/src/data/artifact-codec.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { installedDataRegistry } from '../../../app/src/data/catalogue.js';
import { decodeRecordFrame, encodeRecordFrame } from '../../../app/src/data/record-frame.js';
import { flowRevisionHash } from '../../../app/src/flows/execution.js';
import {
    PlaybackArchive,
    playbackArchiveMetadata,
    playbackArchiveRange,
    playbackArchives,
    readPlaybackSample,
} from '../../../app/src/models/playback-archive.js';
import { modelStarter } from '../../../app/src/models/starters.js';
import { appendSummary, exportTrack } from '../../../app/src/streaming/journal.js';
import { readSessionArtifact } from '../../../app/src/viewers/session-artifacts.js';

function memoryStore() {
    const headers = new Map(),
        chunks = new Map();
    return {
        headers,
        chunks,
        async create(m) {
            headers.set(m.id, structuredClone(m));
        },
        async append(id, c) {
            headers.set(id, appendSummary(headers.get(id), c));
            chunks.set(`${id}:${c.trackId}:${c.sequence}`, c);
        },
        async finish(id, state, issue) {
            const prev = headers.get(id);
            if (prev.state !== 'recording') return prev;
            const next = { ...prev, state, ...(issue ? { issue } : {}) };
            headers.set(id, next);
            return next;
        },
        async list() {
            return [...headers.values()];
        },
        async read(id, t, s) {
            return chunks.get(`${id}:${t}:${s}`);
        },
        async remove(id) {
            headers.delete(id);
        },
        async sourceRange(id, t, start, end, limit, after) {
            return [...chunks]
                .filter(
                    ([key, c]) =>
                        key.startsWith(`${id}:${t}:`) &&
                        c.sourceTimeMs >= start &&
                        c.sourceTimeMs <= end &&
                        (!after ||
                            c.sourceTimeMs > after.timeMs ||
                            (c.sourceTimeMs === after.timeMs && c.sequence > after.sequence)),
                )
                .map(([, c]) => ({ timeMs: c.sourceTimeMs, sequence: c.sequence }))
                .sort((a, b) => a.timeMs - b.timeMs || a.sequence - b.sequence)
                .slice(0, limit);
        },
    };
}
const source = { name: 'source.webm', mime: 'video/webm', blob: new Blob(['video']) };
const models = [{ definition: modelStarter('ueyes-msinet-3s-fp16') }];
const frame = { hash: 'f'.repeat(64), width: 64, height: 32 };
async function sample(sequence, timeMs, asset = source) {
    const assetHash = await hashBlob(asset.blob),
        a = {
            id: `prediction-${sequence}`,
            assetHash,
            label: 'Object',
            geometry: {
                type: 'box',
                points: [
                    [0.1, 0.2],
                    [0.4, 0.5],
                ],
            },
            timeMs,
            derivedFrom: `run-${sequence}`,
            frameInput: { ...frame, timeMs },
        };
    return {
        source: asset,
        sequence,
        timeMs,
        frame,
        layers: [
            {
                id: 'model:box',
                name: 'Objects',
                annotations: [a],
                artifact: { type: 'ignored', value: { large: 'not persisted' } },
                preview: true,
            },
        ],
        errors: [],
    };
}

test('durable analysis preserves acquisition order across backward and repeated media seeks, with lazy range pagination', async () => {
    const store = memoryStore(),
        archive = await PlaybackArchive.open(store, source, models, 1000);
    for (const [i, t] of [4000, 1000, 1000, 8000].entries())
        await archive.append(await sample(i, t));
    const manifest = await archive.finish();
    assert.equal(manifest.state, 'complete');
    assert.equal(manifest.tracks[0].chunks, 4);
    const reopened = { ...source, blob: new Blob(['video']) };
    assert.deepEqual(await playbackArchives(store, reopened), [manifest]);
    const first = await playbackArchiveRange(store, manifest, 0, 5000, 1);
    assert.deepEqual(first, [{ timeMs: 1000, sequence: 1 }]);
    const next = await playbackArchiveRange(store, manifest, 0, 5000, 10, first[0]);
    assert.deepEqual(next, [
        { timeMs: 1000, sequence: 2 },
        { timeMs: 4000, sequence: 0 },
    ]);
    const review = await readPlaybackSample(store, manifest, reopened, next[0]);
    assert.equal(review.source, reopened);
    assert.equal(review.layers[0].preview, true);
    assert.equal(review.layers[0].annotations[0].frameInput.timeMs, 1000);
    assert.equal(
        stagePredictions([], review.layers[0].annotations, await hashBlob(source.blob))[0]
            .reviewStatus,
        'prediction',
    );
    const times = [];
    await exportTrack(store, manifest, 'predictions', async (blob) => {
        const row = (await decodeRecordFrame(blob, 16 * 1024 * 1024, 4 * 1024 * 1024)).header;
        assert.equal(row.layers[0].artifact, undefined);
        times.push(row.timeMs);
    });
    assert.deepEqual(times, [4000, 1000, 1000, 8000]);
    assert.equal(
        playbackArchiveMetadata(manifest).models[0].definitionHash,
        await hashBlob(new Blob([JSON.stringify(models[0].definition)])),
    );
    assert.equal(
        (await playbackArchives(store, { ...source, blob: new Blob(['other video']) })).length,
        0,
    );
});

test('analysis validates source/frame provenance and sequence; corrupt stored payloads are rejected', async () => {
    const store = memoryStore(),
        archive = await PlaybackArchive.open(store, source, models, 1000),
        s = await sample(0, 500);
    await assert.rejects(archive.append({ ...s, source: { ...source } }), /source changed/);
    await assert.rejects(archive.append({ ...s, sequence: 1 }), /sequence/);
    await assert.rejects(
        archive.append({ ...s, frame: { ...frame, hash: '0'.repeat(64) } }),
        /source frame/,
    );
    await archive.append(s);
    const manifest = await archive.finish();
    await assert.rejects(
        readPlaybackSample(
            store,
            manifest,
            { ...source, blob: new Blob(['other']) },
            { timeMs: 500, sequence: 0 },
        ),
        /another source/,
    );
    const row = await store.read(manifest.id, 'predictions', 0);
    row.blob = new Blob(['broken']);
    await assert.rejects(
        readPlaybackSample(store, manifest, source, { timeMs: 500, sequence: 0 }),
        /corrupt/,
    );
    await assert.rejects(archive.append(await sample(1, 750)), /sequence/);
});

test('failed writes preserve committed samples and can finalize as interrupted, including capture errors with no frame', async () => {
    const store = memoryStore(),
        archive = await PlaybackArchive.open(store, source, models, 1000);
    await archive.append({
        source,
        sequence: 0,
        timeMs: 0,
        layers: [],
        errors: ['Frame unavailable'],
    });
    const append = store.append;
    store.append = async () => {
        throw Error('Quota exceeded');
    };
    await assert.rejects(archive.append(await sample(1, 100)), /Quota exceeded/);
    store.append = append;
    const manifest = await archive.finish('Quota exceeded');
    assert.equal(manifest.state, 'interrupted');
    assert.equal(manifest.tracks[0].chunks, 1);
    const review = await readPlaybackSample(store, manifest, source, { timeMs: 0, sequence: 0 });
    assert.deepEqual(review.errors, ['Frame unavailable']);
    assert.equal(review.frame, undefined);
});

test('visible timeline range excludes sticky labels and converts scroll and zoom to media time', async () => {
    const { visibleTimelineRange } = await import('../../../app/src/viewers/timeline-ranges.js');
    assert.deepEqual(visibleTimelineRange(10000, 200, 800, 200, 1000), { start: 0, end: 10000 });
    assert.deepEqual(visibleTimelineRange(10000, -600, 1600, 200, 1000), {
        start: 5000,
        end: 10000,
    });
    assert.deepEqual(visibleTimelineRange(10000, -200, 2000, 200, 1000), {
        start: 2000,
        end: 6000,
    });
    assert.deepEqual(visibleTimelineRange(10000, 200, 0, 200, 1000), { start: 0, end: 10000 });
});

test('timed document archives preserve page provenance and reject a different visit sequence', async () => {
    const pdf = {
        name: 'document.pdf',
        mime: 'application/pdf',
        blob: new Blob(['pdf']),
        viewerDocumentTimeline: {
            durationMs: 2000,
            visits: [
                { page: 1, timeMs: 0 },
                { page: 3, timeMs: 1000 },
            ],
        },
    };
    const store = memoryStore(),
        archive = await PlaybackArchive.open(store, pdf, models, 500);
    const value = await sample(0, 1200, pdf),
        annotation = value.layers[0].annotations[0];
    value.frame = { ...frame, page: 3 };
    annotation.page = 3;
    annotation.frameInput.page = 3;
    await assert.rejects(
        archive.append({ ...value, frame: { ...frame, page: 2 } }),
        /document page/,
    );
    await archive.append(value);
    const manifest = await archive.finish(),
        restored = await readPlaybackSample(store, manifest, pdf, { timeMs: 1200, sequence: 0 });
    assert.equal(restored.frame.page, 3);
    assert.equal(restored.layers[0].annotations[0].page, 3);
    const changed = {
        ...pdf,
        viewerDocumentTimeline: {
            durationMs: 2000,
            visits: [
                { page: 1, timeMs: 0 },
                { page: 2, timeMs: 1000 },
            ],
        },
    };
    assert.deepEqual(await playbackArchives(store, changed), []);
    await assert.rejects(
        readPlaybackSample(store, manifest, changed, { timeMs: 1200, sequence: 0 }),
        /another source/,
    );
});

test('model playback preserves exact binary output, deduplicates payloads, and rejects mismatched frame identity', async () => {
    const store = memoryStore(),
        archive = await PlaybackArchive.open(store, source, models, 500),
        value = await sample(0, 500);
    const sourceHash = await hashBlob(source.blob),
        data = installedDataRegistry();
    const binary = await identifyBinaryArtifact(
        {
            type: 'tensor.map',
            value: { x: { dtype: 'float32', shape: [3], data: Float32Array.of(0.125, -2, 3.5) } },
        },
        data,
    );
    const layer = {
        id: crypto.randomUUID(),
        name: 'Tensor',
        source: 'standalone',
        sourceHash,
        sourceMime: source.mime,
        runId: 'run-0',
        flowHash: await flowRevisionHash(models[0].definition.flow),
        node: 'node',
        port: 'tensor',
        createdAt: new Date().toISOString(),
        artifact: { type: 'tensor.map', value: null },
        ...binary,
        frameInput: { ...frame, sourceHash, timeMs: 500 },
    };
    value.scientificLayers = [layer, { ...layer, id: crypto.randomUUID() }];
    await assert.rejects(
        archive.append({
            ...value,
            scientificLayers: [{ ...layer, frameInput: { ...layer.frameInput, timeMs: 501 } }],
        }),
        /sampled frame/,
    );
    await archive.append(value);
    assert.equal(layer.payload, binary.payload);
    const manifest = await archive.finish(),
        position = { sequence: 0, timeMs: 500 },
        restored = await readPlaybackSample(store, manifest, source, position);
    assert.equal(restored.scientificLayers.length, 2);
    assert.deepEqual(
        (await readSessionArtifact(restored.scientificLayers[0])).value.x.data,
        Float32Array.of(0.125, -2, 3.5),
    );
    const chunk = await store.read(manifest.id, 'predictions', 0),
        { header, offset } = await decodeRecordFrame(chunk.blob, 16 * 1024 * 1024, 4 * 1024 * 1024);
    assert.equal(header.resources.length, 1);
    assert.equal(chunk.blob.size - offset, binary.payload.size);
    const corrupt = new Blob([new Uint8Array(binary.payload.size)]);
    chunk.blob = encodeRecordFrame(
        header,
        [corrupt],
        chunk.blob.type,
        16 * 1024 * 1024,
        4 * 1024 * 1024,
    );
    chunk.hash = await hashBlob(chunk.blob);
    await assert.rejects(readPlaybackSample(store, manifest, source, position), /checksum/);
});

test('stored model result streams retain a bounded temporal track with exact samples and reject ambiguous outputs', async () => {
    const { createNodeRegistry } = await import('../../../app/src/flows/catalogue.js');
    const { artifactStreamKey, visibleArtifactSamples } = await import(
        '../../../app/src/viewers/session-artifacts.js'
    );
    const { archivedTemporalLayers, retainArchivedTemporalTrack } = await import(
        '../../../app/src/viewers/retain-artifact.js'
    );
    const store = memoryStore(),
        registry = createNodeRegistry(),
        archive = await PlaybackArchive.open(store, source, models, 500),
        sourceHash = await hashBlob(source.blob),
        flowHash = await flowRevisionHash(models[0].definition.flow);
    for (const [sequence, timeMs] of [500, 1000, 1500].entries()) {
        const value = await sample(sequence, timeMs),
            binary = await identifyBinaryArtifact(
                {
                    type: 'tensor.map',
                    value: {
                        x: {
                            dtype: 'float32',
                            shape: [1],
                            data: Float32Array.of(sequence + 0.125),
                        },
                    },
                },
                registry.data,
            );
        const layer = {
            id: crypto.randomUUID(),
            name: 'Tensor',
            source: 'standalone',
            sourceHash,
            sourceMime: source.mime,
            runId: `run-${sequence}`,
            flowHash,
            node: 'node',
            port: 'tensor',
            createdAt: new Date().toISOString(),
            artifact: { type: 'tensor.map', value: null },
            ...binary,
            frameInput: { ...frame, sourceHash, timeMs },
        };
        value.scientificLayers =
            sequence === 2 ? [layer, { ...layer, id: crypto.randomUUID() }] : [layer];
        await archive.append(value);
    }
    const manifest = await archive.finish(),
        positions = await playbackArchiveRange(store, manifest, 0, 1500, 10),
        first = (await archivedTemporalLayers(store, manifest, source, registry, positions[0]))[0],
        key = artifactStreamKey(first),
        signal = new AbortController().signal;
    const retained = await retainArchivedTemporalTrack(
        store,
        manifest,
        source,
        registry,
        positions.slice(0, 2),
        key,
        signal,
    );
    assert.equal(retained.length, 2);
    assert.equal(retained[0].temporalTrack, retained[1].temporalTrack);
    assert.notEqual(retained[0].id, first.id);
    assert.deepEqual(
        (await readSessionArtifact(visibleArtifactSamples(retained, () => ({ timeMs: 1000 }))[0]))
            .value.x.data,
        Float32Array.of(1.125),
    );
    await assert.rejects(
        retainArchivedTemporalTrack(store, manifest, source, registry, positions, key, signal),
        /ambiguous/,
    );
    await assert.rejects(
        retainArchivedTemporalTrack(
            store,
            manifest,
            source,
            registry,
            positions.slice(0, 2),
            'missing',
            signal,
        ),
        /missing/,
    );
});

test('playback archives preserve references to more than four distinct models', async () => {
    const selected = Array.from({ length: 7 }, (_, i) => ({
        definition: { ...models[0].definition, id: `large-batch-${i}` },
    }));
    const store = memoryStore(),
        archive = await PlaybackArchive.open(store, source, selected, 1000);
    await archive.append(await sample(0, 500));
    const manifest = await archive.finish();
    assert.equal(playbackArchiveMetadata(manifest).models.length, 7);
    assert.equal(
        (await readPlaybackSample(store, manifest, source, { timeMs: 500, sequence: 0 })).sequence,
        0,
    );
});
