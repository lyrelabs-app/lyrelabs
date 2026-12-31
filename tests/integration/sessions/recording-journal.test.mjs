// tests/integration/sessions/recording-journal.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    appendSummary,
    exportTrack,
    extendRecordingTracks,
    MAX_CHUNK_BYTES,
    RecordingJournal,
} from '../../../app/src/streaming/journal.js';
import { createMediaJournal } from '../../../app/src/streaming/media-journal.js';
import { decodeObservation } from '../../../app/src/streaming/observation-codec.js';
import { importRecording, packRecording } from '../../../app/src/streaming/recording-transfer.js';
import { LivePipeline } from '../../../app/src/streaming/runtime.js';

function memoryStore() {
    const headers = new Map(),
        chunks = new Map();
    return {
        headers,
        chunks,
        async create(manifest) {
            headers.set(manifest.id, structuredClone(manifest));
        },
        async append(id, chunk) {
            const summary = appendSummary(headers.get(id), chunk);
            chunks.set(`${id}:${chunk.trackId}:${chunk.sequence}`, chunk);
            headers.set(id, summary);
        },
        async appendBatch(id, batch, tracks = []) {
            const summary = batch.reduce(
                appendSummary,
                extendRecordingTracks(headers.get(id), tracks),
            );
            for (const chunk of batch)
                chunks.set(`${id}:${chunk.trackId}:${chunk.sequence}`, chunk);
            headers.set(id, summary);
        },
        async finish(id, state, issue, finalMetadata) {
            const row = headers.get(id);
            if (row.state !== 'recording') return row;
            const result = {
                ...row,
                state,
                ...(issue ? { issue } : {}),
                ...(finalMetadata ? { finalMetadata } : {}),
            };
            headers.set(id, result);
            return result;
        },
        async list() {
            return [...headers.values()];
        },
        async read(id, trackId, sequence) {
            return chunks.get(`${id}:${trackId}:${sequence}`);
        },
        async remove(id) {
            headers.delete(id);
        },
    };
}
const defs = [
    { id: 'video', name: 'Camera', kind: 'media', mime: 'video/webm' },
    { id: 'sound', name: 'Microphone', kind: 'media', mime: 'audio/webm' },
];
const text = (x) => new Blob([x]);
function emitChunk(recorder, blob) {
    const event = new Event('dataavailable');
    Object.defineProperty(event, 'data', { value: blob });
    recorder.dispatchEvent(event);
}

test('independent tracks are persisted incrementally, exported in order, and share explicit clock metadata', async () => {
    const store = memoryStore();
    const journal = await RecordingJournal.open(store, defs, assert.fail);
    assert(journal.enqueue('video', text('video1'), 0, 1000));
    assert(journal.enqueue('sound', text('audio1'), 5, 1005));
    assert(journal.enqueue('video', text('video2'), 1000, 2010));
    assert(journal.enqueue('sound', text('audio2'), 1005, 2020));
    const manifest = await journal.finish(undefined, { stats: { dropped: 1 } });
    assert.equal(manifest.state, 'complete');
    assert.equal(manifest.clock, 'session-monotonic-estimate');
    assert.deepEqual(
        manifest.tracks.map((t) => [t.chunks, t.bytes, t.firstMs, t.lastMs]),
        [
            [2, 12, 0, 2010],
            [2, 12, 5, 2020],
        ],
    );
    assert.deepEqual(manifest.finalMetadata, { stats: { dropped: 1 } });
    const output = [],
        times = [];
    await exportTrack(store, manifest, 'sound', async (blob, chunk) => {
        output.push(await blob.text());
        times.push(chunk.startMs);
    });
    assert.deepEqual(output, ['audio1', 'audio2']);
    assert.deepEqual(times, [5, 1005]);
    assert.equal(journal.enqueue('video', text('late'), 2030, 2040), false);
    assert.equal(await journal.finish(), manifest);
});

test('write failure and invalid ordering preserve prior chunks and mark recording interrupted', async () => {
    const store = memoryStore(),
        errors = [];
    const journal = await RecordingJournal.open(store, defs, (error) => errors.push(error));
    journal.enqueue('video', text('good'), 0, 100);
    journal.enqueue('video', text('out of order'), 99, 120);
    journal.enqueue('video', text('must not skip the gap'), 120, 200);
    const manifest = await journal.finish();
    assert.equal(manifest.state, 'interrupted');
    assert.equal(manifest.tracks[0].chunks, 1);
    assert.equal(errors.length, 1);
    const chunks = [];
    await exportTrack(store, manifest, 'video', async (b) => chunks.push(await b.text()));
    assert.deepEqual(chunks, ['good']);
    const original = await store.read(manifest.id, 'video', 0);
    original.blob = text('bad');
    await assert.rejects(
        exportTrack(store, manifest, 'video', async () => {}),
        /corrupt/,
    );
});

test('oversized chunks stop acquisition explicitly, and accepted queued chunks are still committed', async () => {
    const store = memoryStore(),
        errors = [];
    const journal = await RecordingJournal.open(store, defs, (e) => errors.push(e));
    journal.enqueue('video', text('retained'), 0, 10);
    assert.equal(
        journal.enqueue('video', new Blob([new Uint8Array(MAX_CHUNK_BYTES + 1)]), 10, 20),
        false,
    );
    assert.equal(journal.enqueue('sound', text('too late'), 0, 10), false);
    const row = await journal.finish();
    assert.equal(row.state, 'interrupted');
    assert.equal(row.tracks[0].chunks, 1);
    assert.equal(row.tracks[1].chunks, 0);
    assert.equal(errors.length, 1);
});

test('live pipeline can stream observations to durable sink without an accumulating in-memory report', async () => {
    let done;
    const received = new Promise((resolve) => {
        done = resolve;
    });
    const definition = {
        id: 'example.numeric',
        name: 'Numeric',
        description: 'sensor',
        formats: ['text'],
        defaultIntervalMs: 1,
        open() {
            return {
                async process() {
                    return { runId: 'run', outputs: { value: { type: 'number', value: 2 } } };
                },
                dispose() {},
            };
        },
    };
    const pipeline = new LivePipeline([{ definition, intervalMs: 1 }], done, (_id, error) =>
        assert.fail(String(error)),
    );
    await pipeline.initialize();
    pipeline.offer({
        sourceId: 'sensor.input',
        sequence: 0,
        timeMs: 5,
        asset: { name: 'reading.txt', mime: 'text/plain', blob: text('2') },
    });
    const row = await received;
    assert.equal(row.artifact.value, 2);
    pipeline.stop();
});

test('independent native recorder fragments and observation chunks are journaled and final chunks flush before completion', async () => {
    const oldRecorder = globalThis.MediaRecorder,
        oldStream = globalThis.MediaStream;
    const recorders = [];
    globalThis.MediaStream = class {
        constructor(tracks) {
            this.tracks = tracks;
        }
        getTracks() {
            return this.tracks;
        }
    };
    globalThis.MediaRecorder = class extends EventTarget {
        constructor(stream) {
            super();
            this.track = stream.getTracks()[0];
            this.mimeType = `${this.track.kind}/webm`;
            this.state = 'inactive';
            recorders.push(this);
        }
        start() {
            this.state = 'recording';
            emitChunk(this, text(`${this.track.kind}-start`));
        }
        stop() {
            this.state = 'inactive';
            queueMicrotask(() => {
                emitChunk(this, text(`${this.track.kind}-end`));
                this.dispatchEvent(new Event('stop'));
            });
        }
    };
    try {
        const store = memoryStore(),
            source = new MediaStream(
                ['video', 'audio'].map((kind) => ({ kind, label: kind, getSettings: () => ({}) })),
            );
        const selections = [
            {
                definition: { id: 'custom.sensor', name: 'Custom' },
                sourceId: 'sensor.reading',
                intervalMs: 10,
            },
        ];
        const group = await createMediaJournal(store, source, selections, assert.fail);
        group.start();
        assert(
            await group.observeBatch([
                {
                    processorId: 'custom.sensor',
                    sourceId: 'sensor.reading',
                    sequence: 0,
                    sourceHash: 'a'.repeat(64),
                    sourceMime: 'text/plain',
                    format: 'text',
                    runId: 'run',
                    output: 'value',
                    timeMs: group.now(),
                    artifact: { type: 'number', value: 3 },
                },
            ]),
        );
        const manifest = await group.stop();
        assert.equal(manifest.state, 'complete');
        assert.equal(recorders.length, 2);
        assert.deepEqual(
            manifest.tracks.map((t) => t.chunks),
            [2, 2, 1],
        );
        const result = [];
        await exportTrack(store, manifest, 'media-0', async (b) => result.push(await b.text()));
        assert.deepEqual(result, ['video-start', 'video-end']);
        const rows = [];
        await exportTrack(store, manifest, 'observations-0', async (b) =>
            rows.push(await decodeObservation(b)),
        );
        assert.equal(rows[0].artifact.value, 3);
    } finally {
        globalThis.MediaRecorder = oldRecorder;
        globalThis.MediaStream = oldStream;
    }
});

test('separate recorder finalizes the live draft and explicitly records unique media bindings', async () => {
    const oldRecorder = globalThis.MediaRecorder,
        oldStream = globalThis.MediaStream;
    globalThis.MediaStream = class {
        constructor(tracks) {
            this.tracks = tracks;
        }
        getTracks() {
            return this.tracks;
        }
    };
    globalThis.MediaRecorder = class extends EventTarget {
        constructor(stream) {
            super();
            this.mimeType = `${stream.getTracks()[0].kind}/webm`;
            this.state = 'inactive';
        }
        start() {
            this.state = 'recording';
            emitChunk(this, text('media'));
        }
        stop() {
            this.state = 'inactive';
            queueMicrotask(() => {
                this.dispatchEvent(new Event('stop'));
            });
        }
    };
    try {
        const store = memoryStore(),
            source = new MediaStream(
                ['video', 'audio'].map((kind) => ({ kind, label: kind, getSettings: () => ({}) })),
            );
        const group = await createMediaJournal(
            store,
            source,
            [
                {
                    definition: { id: 'vision', name: 'Vision' },
                    sourceId: 'camera.frames',
                    intervalMs: 100,
                },
            ],
            assert.fail,
            () => true,
            true,
        );
        const hash = 'a'.repeat(64),
            draft = {
                version: 1,
                axis: 'live-session-ms',
                sourceHash: hash,
                primaryKind: 'video',
                recordingStartMs: 0,
                recordingEndMs: 1000,
                items: [
                    {
                        id: 'note',
                        assetHash: hash,
                        label: 'Draft',
                        geometry: { type: 'note' },
                        timeMs: 10,
                    },
                ],
            };
        let now = 10;
        group.start(() => now);
        now = 1000;
        const manifest = await group.stop(undefined, undefined, draft);
        assert.equal(manifest.state, 'complete');
        assert.equal(manifest.tracks[0].firstMs, 10);
        assert.equal(manifest.tracks.at(-1).firstMs, 1000);
        assert.deepEqual(manifest.tracks[0].metadata.sourceIds, ['camera.frames']);
        assert.deepEqual(manifest.tracks[1].metadata.sourceIds, ['microphone.pcm']);
        assert.equal(manifest.tracks[2].metadata.mediaTrackId, 'media-0');
        const saved = await store.read(manifest.id, 'annotations-draft', 0);
        assert.deepEqual(JSON.parse(await saved.blob.text()), draft);
    } finally {
        globalThis.MediaRecorder = oldRecorder;
        globalThis.MediaStream = oldStream;
    }
});

test('durable observation batches acknowledge only committed writes and reject all rows after an invalid coordinate', async () => {
    const store = memoryStore(),
        errors = [];
    const journal = await RecordingJournal.open(store, defs, (error) => errors.push(error));
    assert(
        await journal.persist([
            { trackId: 'video', blob: text('first'), startMs: 0, endMs: 10 },
            { trackId: 'sound', blob: text('second'), startMs: 0, endMs: 10 },
        ]),
    );
    assert.equal(
        await journal.persist([
            { trackId: 'video', blob: text('should roll back'), startMs: 10, endMs: 20 },
            { trackId: 'sound', blob: text('invalid'), startMs: 5, endMs: 20 },
        ]),
        false,
    );
    const manifest = await journal.finish();
    assert.equal(manifest.state, 'interrupted');
    assert.deepEqual(
        manifest.tracks.map((t) => t.chunks),
        [1, 1],
    );
    assert.equal(errors.length, 1);
    assert.equal(await store.read(manifest.id, 'video', 1), undefined);
});

test('live feedback and publishing wait for durable acknowledgement and discard failed writes', async () => {
    for (const success of [true, false]) {
        let entered,
            acknowledge,
            finished,
            committed = 0,
            discarded = 0;
        const waiting = new Promise((resolve) => {
                entered = resolve;
            }),
            completion = new Promise((resolve) => {
                finished = resolve;
            }),
            gate = new Promise((resolve) => {
                acknowledge = resolve;
            });
        const rows = [];
        const definition = {
            id: 'test.commit',
            name: 'Commit',
            description: 'Test',
            formats: ['text'],
            defaultIntervalMs: 1,
            open() {
                return {
                    async process() {
                        return {
                            runId: 'run',
                            outputs: {
                                a: { type: 'number', value: 1 },
                                b: { type: 'number', value: 2 },
                            },
                            commit() {
                                committed++;
                            },
                            discard() {
                                discarded++;
                                finished();
                            },
                        };
                    },
                    dispose() {},
                };
            },
        };
        const pipeline = new LivePipeline(
            [{ definition, intervalMs: 1 }],
            (row) => {
                rows.push(row);
                if (rows.length === 2) finished();
            },
            () => {},
            async (batch) => {
                assert.equal(batch.length, 2);
                entered();
                return gate;
            },
        );
        await pipeline.initialize();
        pipeline.offer({
            sourceId: 'test.input',
            sequence: 0,
            timeMs: 10,
            asset: { name: 'sample.txt', mime: 'text/plain', blob: text('input') },
        });
        await waiting;
        assert.equal(committed, 0);
        assert.equal(rows.length, 0);
        acknowledge(success);
        await completion;
        assert.equal(committed, Number(success));
        assert.equal(discarded, Number(!success));
        assert.equal(rows.length, success ? 2 : 0);
        pipeline.stop();
    }
});

test('live binary observations and prepared feedback share one journal transaction; recovery sees only committed state', async () => {
    const { createNodeRegistry } = await import('../../../app/src/flows/catalogue.js');
    const { workflowProcessor } = await import('../../../app/src/streaming/workflow.js');
    const { StatefulFlow } = await import('../../../app/src/flows/stateful.js');
    const { liveFeedbackScope, readLiveFeedback, feedbackTracks, feedbackChunk } = await import(
        '../../../app/src/streaming/live-feedback.js'
    );
    const { encodeObservation, OBSERVATION_MIME } = await import(
        '../../../app/src/streaming/observation-codec.js'
    );
    const { observationsAt } = await import('../../../app/src/streaming/playback.js');
    const registry = createNodeRegistry();
    const node = (id, type, settings = {}) => ({ id, type, version: 1, x: 0, y: 0, settings });
    const edge = (id, from, out, to, input) => ({ id, from, out, to, in: input });
    const graph = {
        schemaVersion: 1,
        id: 'accumulator',
        name: 'Accumulator',
        nodes: [
            node('source', 'input.sample'),
            node('length', 'asset.byte-length'),
            node('previous', 'input.previous-number', { slot: 'total', initial: 0 }),
            node('sum', 'math.add'),
            node('bytes', 'asset.retain-bytes'),
        ],
        edges: [
            edge('raw', 'source', 'asset', 'bytes', 'asset'),
            edge('one', 'source', 'asset', 'length', 'asset'),
            edge('two', 'length', 'length', 'sum', 'a'),
            edge('three', 'previous', 'number', 'sum', 'b'),
        ],
        feedbackRoutes: [{ slot: 'total', node: 'sum', port: 'sum' }],
    };
    const definition = workflowProcessor(graph, registry, ['text']),
        selections = [{ definition, sourceId: 'sensor.input', intervalMs: 1 }];
    const store = memoryStore(),
        errors = [];
    const journal = await RecordingJournal.open(
        store,
        [
            {
                id: 'observations',
                name: 'Values',
                kind: 'observations',
                mime: OBSERVATION_MIME,
                metadata: { processorId: definition.id, sourceId: 'sensor.input' },
            },
            ...feedbackTracks(selections),
        ],
        (e) => errors.push(e),
    );
    const source = { name: 'sample.txt', mime: 'text/plain', blob: text('abc') };
    let received, rejected;
    const failed = new Promise((resolve) => {
            rejected = resolve;
        }),
        accepted = new Promise((resolve) => {
            received = resolve;
        });
    const pipeline = new LivePipeline(
        selections,
        (row) => {
            if (row.output === 'sum.sum') received(row);
        },
        (_id, e) => {
            errors.push(String(e));
            rejected();
        },
        async (rows, feedback) => {
            assert(feedback);
            const chunks = [];
            for (const row of rows)
                chunks.push({
                    trackId: 'observations',
                    blob: await encodeObservation(row),
                    startMs: row.timeMs,
                    endMs: row.timeMs,
                });
            chunks.push(feedbackChunk(feedback, selections, rows));
            if (rows[0].sequence === 1) chunks.push({ ...chunks[0], startMs: 0, endMs: 0 });
            return journal.persist(chunks);
        },
    );
    pipeline.bindRecording(journal.manifest.id);
    await pipeline.initialize();
    pipeline.offer({ sourceId: 'sensor.input', sequence: 0, timeMs: 10, asset: source });
    const first = await accepted;
    assert.equal(first.artifact.value, 3);
    await new Promise((r) => setTimeout(r, 5));
    pipeline.offer({ sourceId: 'sensor.input', sequence: 1, timeMs: 20, asset: source });
    await failed;
    pipeline.stop();
    const manifest = await journal.finish();
    assert.equal(manifest.state, 'interrupted');
    assert.deepEqual(
        manifest.tracks.map((t) => t.chunks),
        [2, 1],
    );
    const scope = await liveFeedbackScope(
        manifest.id,
        definition.id,
        { 'sensor.input': 'sensor.input' },
        [],
    );
    const checkpoint = await readLiveFeedback(
        store,
        manifest,
        definition.id,
        scope,
        first.provenance.flowHash,
    );
    assert.equal(checkpoint.nextIndex, 1);
    assert.equal(checkpoint.previousRunId, first.runId);
    await assert.rejects(
        readLiveFeedback(store, manifest, definition.id, 'f'.repeat(64), first.provenance.flowHash),
        /identity/,
    );
    const state = new StatefulFlow(graph, registry);
    await state.restore(checkpoint, scope);
    const step = await state.prepare(
        { inputs: { sample: { type: 'asset', value: source } } },
        new AbortController().signal,
    );
    assert.equal(step.run.outputs.get('sum').sum.value, 6);
    step.discard();
    state.dispose();
    const observations = (await observationsAt(store, manifest, 'observations', 20)).rows;
    assert.equal(observations.find((r) => r.output === 'sum.sum').artifact.value, 3);
    assert.equal(
        await observations.find((r) => r.output === 'bytes.file').artifact.value.blob.text(),
        'abc',
    );
});

test('live binary output retains exact raw bytes; framed observations reject checksum changes and JSON-only reports omit it', async () => {
    const { encodeObservation, decodeObservation } = await import(
        '../../../app/src/streaming/observation-codec.js'
    );
    const { validateObservation } = await import('../../../app/src/streaming/runtime.js');
    const row = {
        processorId: 'sensor',
        sourceId: 'sensor.input',
        sequence: 0,
        timeMs: 5,
        sourceHash: 'a'.repeat(64),
        sourceMime: 'text/plain',
        format: 'text',
        runId: 'run',
        output: 'bytes',
        artifact: {
            type: 'binary.blob',
            value: {
                name: 'data.bin',
                mime: 'application/octet-stream',
                blob: new Blob([Uint8Array.of(0, 255, 128, 42)]),
            },
        },
    };
    assert.throws(() => validateObservation(row), /Invalid acquisition artifact/);
    const encoded = await encodeObservation(row),
        restored = await decodeObservation(encoded);
    assert.equal(restored.artifact.type, row.artifact.type);
    assert.equal(restored.artifact.value.name, 'data.bin');
    assert.deepEqual(
        new Uint8Array(await restored.artifact.value.blob.arrayBuffer()),
        Uint8Array.of(0, 255, 128, 42),
    );
    const bytes = new Uint8Array(await encoded.arrayBuffer());
    bytes[bytes.length - 1] ^= 1;
    await assert.rejects(decodeObservation(new Blob([bytes])), /checksum/);
    await assert.rejects(
        decodeObservation(new Blob([JSON.stringify({ version: 1, row })])),
        /framing/,
    );
    let received;
    const seen = new Promise((resolve) => {
        received = resolve;
    });
    const definition = {
        id: 'sensor',
        name: 'Sensor',
        description: 'Binary',
        formats: ['text'],
        defaultIntervalMs: 1,
        open() {
            return {
                async process() {
                    return { runId: 'run', outputs: { bytes: row.artifact } };
                },
                dispose() {},
            };
        },
    };
    const pipeline = new LivePipeline(
        [{ definition, intervalMs: 1 }],
        received,
        assert.fail,
        async (rows) => {
            const decoded = await decodeObservation(await encodeObservation(rows[0]));
            assert.equal(decoded.artifact.value.blob.size, 4);
            return true;
        },
    );
    await pipeline.initialize();
    pipeline.offer({
        sourceId: 'sensor.input',
        sequence: 0,
        timeMs: 5,
        asset: { name: 'x.txt', mime: 'text/plain', blob: text('a') },
    });
    assert.equal((await seen).artifact.type, 'binary.blob');
    pipeline.stop();
});

test('combined media uses the same binary observation, checkpoint and draft journal as separate tracks', async () => {
    const { liveFeedbackScope, readLatestLiveFeedback } = await import(
        '../../../app/src/streaming/live-feedback.js'
    );
    const { createNodeRegistry } = await import('../../../app/src/flows/catalogue.js');
    const { workflowProcessor } = await import('../../../app/src/streaming/workflow.js');
    const { recordingTrackSample, associatedObservationTracks } = await import(
        '../../../app/src/streaming/track-sample.js'
    );
    const { readCaptureReport } = await import('../../../app/src/streaming/runtime.js');
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const { OBSERVATION_MIME } = await import('../../../app/src/streaming/observation-codec.js');
    const oldRecorder = globalThis.MediaRecorder,
        oldStream = globalThis.MediaStream;
    const recorders = [];
    globalThis.MediaStream = class {
        constructor(tracks) {
            this.tracks = tracks;
        }
        getTracks() {
            return this.tracks;
        }
    };
    globalThis.MediaRecorder = class extends EventTarget {
        constructor(stream) {
            super();
            this.tracks = stream.getTracks();
            this.mimeType = 'video/webm';
            this.state = 'inactive';
            recorders.push(this);
        }
        start() {
            this.state = 'recording';
            emitChunk(this, text('initial'));
        }
        stop() {
            this.state = 'inactive';
            emitChunk(this, text('final'));
            this.dispatchEvent(new Event('stop'));
        }
    };
    let pipeline;
    try {
        const registry = createNodeRegistry(),
            node = (id, type, settings = {}) => ({ id, type, version: 1, x: 0, y: 0, settings }),
            edge = (id, from, out, to, input) => ({ id, from, out, to, in: input });
        const graph = {
            schemaVersion: 1,
            id: 'combined-flow',
            name: 'Combined',
            nodes: [
                node('source', 'input.sample'),
                node('previous', 'input.previous-number', { slot: 'total', initial: 0 }),
                node('length', 'asset.byte-length'),
                node('sum', 'math.add'),
                node('bytes', 'asset.retain-bytes'),
            ],
            edges: [
                edge('raw', 'source', 'asset', 'bytes', 'asset'),
                edge('input', 'source', 'asset', 'length', 'asset'),
                edge('length', 'length', 'length', 'sum', 'a'),
                edge('previous', 'previous', 'number', 'sum', 'b'),
            ],
            feedbackRoutes: [{ slot: 'total', node: 'sum', port: 'sum' }],
        };
        const vision = workflowProcessor(graph, registry, ['image']),
            speech = {
                id: 'speech',
                name: 'Speech',
                description: 'Speech',
                formats: ['audio'],
                defaultIntervalMs: 1,
                open() {
                    return {
                        async process() {
                            return {
                                runId: 'audio-run',
                                outputs: { level: { type: 'number', value: 7 } },
                            };
                        },
                        dispose() {},
                    };
                },
            };
        const selections = [
            { definition: vision, sourceId: 'camera.frames', intervalMs: 1 },
            { definition: speech, sourceId: 'microphone.pcm', intervalMs: 1 },
        ];
        const store = memoryStore(),
            source = new MediaStream(
                ['video', 'audio'].map((kind) => ({ kind, label: kind, getSettings: () => ({}) })),
            );
        const errors = [],
            group = await createMediaJournal(
                store,
                source,
                selections,
                (e) => errors.push(e),
                () => true,
                true,
                'combined',
            );
        const rows = [];
        let resolve;
        const published = new Promise((r) => {
            resolve = r;
        });
        pipeline = new LivePipeline(
            selections,
            (row) => {
                rows.push(row);
                if (rows.length === 3) resolve();
            },
            (_id, e) => errors.push(String(e)),
            (batch, feedback) => group.observeBatch(batch, feedback),
        );
        pipeline.bindRecording(group.id);
        await pipeline.initialize();
        let now = 0;
        group.start(() => now);
        pipeline.offer({
            sourceId: 'camera.frames',
            sequence: 0,
            timeMs: 100,
            asset: {
                name: 'frame.jpg',
                mime: 'image/jpeg',
                blob: new Blob(['abc'], { type: 'image/jpeg' }),
            },
        });
        pipeline.offer({
            sourceId: 'microphone.pcm',
            sequence: 0,
            timeMs: 100,
            asset: {
                name: 'window.wav',
                mime: 'audio/wav',
                blob: new Blob(['audio'], { type: 'audio/wav' }),
            },
        });
        await Promise.race([
            published,
            new Promise((_, reject) => {
                const t = setTimeout(
                    () => reject(Error(`Observations not published: ${errors}`)),
                    1000,
                );
                t.unref();
            }),
        ]);
        pipeline.stop();
        now = 500;
        const draft = {
            version: 1,
            axis: 'live-session-ms',
            sourceHash: 'a'.repeat(64),
            primaryKind: 'video',
            recordingStartMs: 1000,
            recordingEndMs: 1500,
            items: [
                {
                    id: 'note',
                    assetHash: 'a'.repeat(64),
                    label: 'Draft',
                    geometry: { type: 'note' },
                    timeMs: 1100,
                },
            ],
        };
        const first = group.stop(undefined, undefined, draft);
        assert.equal(first, group.stop());
        const manifest = await first;
        assert.deepEqual(errors, []);
        assert.equal(manifest.state, 'complete');
        assert.equal(recorders.length, 1);
        assert.equal(recorders[0].tracks.length, 2);
        const media = manifest.tracks[0];
        assert.deepEqual(media.metadata.sourceIds, ['camera.frames', 'microphone.pcm']);
        assert.equal(media.chunks, 2);
        assert.equal(associatedObservationTracks(manifest, media).length, 2);
        const checkpoint = await readLatestLiveFeedback(store, manifest, vision.id);
        assert.equal(
            checkpoint.scope,
            await liveFeedbackScope(group.id, vision.id, { 'camera.frames': 'camera.frames' }, []),
        );
        assert.equal(checkpoint.timeMs, 100);
        const opened = await recordingTrackSample(store, manifest, media.id, 'capture.webm');
        assert.equal(await opened.blob.text(), 'initialfinal');
        assert.equal(opened.viewerDraft.items[0].timeMs, 100);
        const report = await readCaptureReport(
            opened.attachments.find((a) => a.name.endsWith('.observations.json')).blob,
            await hashBlob(opened.blob),
        );
        assert(
            report.observations.some(
                (r) => r.sourceId === 'microphone.pcm' && r.artifact.value === 7,
            ),
        );
        const attachment = opened.attachments.find((a) => a.mime === OBSERVATION_MIME);
        assert(attachment);
        assert(rows.some((r) => r.artifact?.type === 'binary.blob'));
    } finally {
        pipeline?.stop();
        globalThis.MediaRecorder = oldRecorder;
        globalThis.MediaStream = oldStream;
    }
});

test('combined capture journal retains exact scientific outputs and reopens committed media', async () => {
    const descriptors = Object.fromEntries(
        ['MediaRecorder', 'MediaStream'].map((key) => [
            key,
            Object.getOwnPropertyDescriptor(globalThis, key),
        ]),
    );
    let recorder,
        scopeCurrent = true;
    class Track extends EventTarget {
        kind = 'video';
        label = 'Display';
        readyState = 'live';
        getSettings() {
            return { displaySurface: 'monitor' };
        }
        stop() {
            this.readyState = 'ended';
        }
    }
    class Stream {
        constructor(tracks) {
            this.tracks = tracks;
        }
        getTracks() {
            return this.tracks;
        }
        getVideoTracks() {
            return this.tracks.filter((t) => t.kind === 'video');
        }
    }
    class Recorder extends EventTarget {
        state = 'inactive';
        mimeType = 'video/webm';
        constructor() {
            super();
            recorder = this;
        }
        start() {
            this.state = 'recording';
            emitChunk(this, text('initial'));
        }
        stop() {
            this.state = 'inactive';
            queueMicrotask(() => {
                emitChunk(this, text('final'));
                this.dispatchEvent(new Event('stop'));
            });
        }
    }
    const install = (key, value) =>
        Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    const source = new Stream([new Track()]),
        store = memoryStore();
    try {
        install('MediaRecorder', Recorder);
        install('MediaStream', Stream);
        const group = await createMediaJournal(
            store,
            source,
            [],
            assert.fail,
            () => scopeCurrent,
            false,
            'combined',
        );
        group.start();
        assert(Number.isFinite(group.startedAt));
        emitChunk(recorder, text('middle'));
        for (let i = 0; i < 100 && (await store.list())[0]?.tracks[0].chunks !== 2; i++)
            await new Promise((resolve) => setTimeout(resolve, 2));
        const [active] = await store.list();
        assert.equal(active.state, 'recording');
        assert.equal(active.tracks[0].chunks, 2);
        assert.deepEqual(active.tracks[0].metadata.sourceIds, ['camera.frames']);
        const { predictionObservations } = await import(
            '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/prediction-observations.js'
        );
        const { hashBlob } = await import('../../../app/src/data/assets.js');
        const timeMs = group.now();
        const frame = {
            blob: new Blob(['immutable frame'], { type: 'image/png' }),
            sequence: 7,
            sampledAtMs: timeMs,
            width: 2,
            height: 2,
        };
        const track = {
            id: 'primary',
            name: 'Primary',
            kind: 'saliency',
            key: 'primary',
            createdAt: new Date().toISOString(),
        };
        const result = { map: new Float32Array([0, 0.25, 0.5, 1]), width: 2, height: 2 };
        const a = await predictionObservations(
            'camera.frames',
            frame,
            track,
            { x: 0.5, y: 0.25, timestamp: timeMs, duration: 250 },
            result,
            'CPU',
        );
        const b = await predictionObservations(
            'camera.frames',
            frame,
            { ...track, id: 'observer', name: 'Observer' },
            { x: 0.1, y: 0.3, timestamp: timeMs },
            result,
            'CPU',
        );
        assert.equal(a.rows[0].sourceHash, await hashBlob(frame.blob));
        assert.equal(await group.observeBatch(a.rows, undefined, [a.producer], () => false), false);
        assert.deepEqual(
            await Promise.all([
                group.observeBatch(a.rows, undefined, [a.producer]),
                group.observeBatch(b.rows, undefined, [b.producer]),
            ]),
            [true, true],
        );
        const next = await predictionObservations(
            'camera.frames',
            { ...frame, sequence: 8 },
            track,
            { x: 0.6, y: 0.25, timestamp: timeMs },
            result,
            'CPU',
        );
        assert(await group.observeBatch(next.rows, undefined, [next.producer]));
        const finished = await group.stop();
        assert.equal(finished.state, 'complete');
        assert.equal(finished.tracks[0].chunks, 3);
        const { loadPlaybackMedia } = await import('../../../app/src/streaming/playback.js');
        const [media] = await loadPlaybackMedia(store, finished, ['media-0']);
        assert.equal(await media.blob.text(), 'initialmiddlefinal');
        const science = finished.tracks.filter((t) => t.kind === 'observations');
        assert.equal(science.length, 2);
        assert.deepEqual(science.map((t) => t.chunks).sort(), [2, 4]);
        assert(science.every((t) => t.metadata.mediaTrackId === 'media-0'));
        const rows = [];
        await exportTrack(
            store,
            finished,
            science.find((t) => t.metadata.processorId === a.producer.processorId).id,
            async (blob) => rows.push(await decodeObservation(blob)),
        );
        assert.deepEqual(rows[1].artifact.value.density.data, result.map);
        assert.equal(rows[0].annotations[0].geometry.type, 'fixation');
        assert.equal(rows[0].provenance.inputRole, 'sampled-visual-reference');
        const { recordingTrackSample } = await import('../../../app/src/streaming/track-sample.js');
        const { readCaptureReport, reviewCapture } = await import(
            '../../../app/src/streaming/runtime.js'
        );
        const opened = await recordingTrackSample(store, finished, 'media-0', 'capture.webm');
        const report = await readCaptureReport(
            opened.attachments.find((a) => a.name.endsWith('.observations.json')).blob,
            await hashBlob(opened.blob),
        );
        assert.equal(report.binaryTracks.length, 2);
        assert.equal(opened.viewerPresentation.artifactLayers.length, 2);
        const annotations = reviewCapture(report, report.recording.hash);
        assert.equal(annotations.length, 6);
        assert.equal(new Set(annotations.map((a) => a.streamId)).size, 2);
        assert(annotations.every((a) => a.captureInput.hash === rows[0].sourceHash));
        scopeCurrent = false;
        assert.equal(await group.observeBatch(a.rows, undefined, [a.producer]), false);
        assert.equal((await store.list()).length, 1);
    } finally {
        for (const [key, descriptor] of Object.entries(descriptors)) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete globalThis[key];
        }
    }
});

test('new journal tracks and initial chunks commit together and failure cannot expose an empty track', async () => {
    const store = memoryStore(),
        errors = [];
    const journal = await RecordingJournal.open(store, defs, (e) => errors.push(e));
    const dynamic = { id: 'late-output', name: 'Late output', kind: 'packets', mime: 'text/plain' };
    assert(
        await journal.persist(
            [{ trackId: dynamic.id, blob: text('first'), startMs: 20, endMs: 20 }],
            [dynamic],
        ),
    );
    const bad = { ...dynamic, id: 'failed-output' };
    assert.equal(
        await journal.persist(
            [
                { trackId: bad.id, blob: text('not committed'), startMs: 10, endMs: 10 },
                { trackId: dynamic.id, blob: text('out of order'), startMs: 19, endMs: 19 },
            ],
            [bad],
        ),
        false,
    );
    const final = await journal.finish();
    assert.equal(final.state, 'interrupted');
    assert.equal(errors.length, 1);
    assert(!final.tracks.some((t) => t.id === bad.id));
    assert.equal(final.tracks.find((t) => t.id === dynamic.id).chunks, 1);
    assert.equal(await store.read(final.id, bad.id, 0), undefined);
});

test('preview scientific outputs persist without invented media and keep source-specific stream identity', async () => {
    const { savePreviewObservations, observationStreamKey } = await import(
        '../../../app/src/streaming/preview-observations.js'
    );
    const { observationsAt } = await import('../../../app/src/streaming/playback.js');
    const store = memoryStore();
    const observation = {
        processorId: 'test.processor',
        sourceId: 'camera.one',
        sequence: 3,
        timeMs: 120,
        sourceHash: 'a'.repeat(64),
        sourceMime: 'image/png',
        format: 'image',
        runId: 'run',
        output: 'density',
        artifact: {
            type: 'tensor.map',
            value: {
                density: { dtype: 'float32', shape: [2], data: new Float32Array([0.25, 0.75]) },
            },
        },
    };
    const other = { ...observation, sourceId: 'camera.two', timeMs: 230 };
    assert.notEqual(observationStreamKey(observation), observationStreamKey(other));
    const manifest = await savePreviewObservations(store, [other, observation]);
    assert.equal(manifest.state, 'complete');
    assert.equal(manifest.finalMetadata.mediaRetained, false);
    assert.equal(manifest.tracks.length, 2);
    assert(manifest.tracks.every((t) => t.kind === 'observations' && !t.metadata.mediaTrackId));
    const track = manifest.tracks.find((t) => t.metadata.sourceId === 'camera.one');
    const first = await observationsAt(store, manifest, track.id, 120);
    assert.deepEqual(first.rows[0].artifact.value.density.data, new Float32Array([0.25, 0.75]));
    assert.equal(first.rows[0].sourceHash, observation.sourceHash);
    const { exportObservationJsonl } = await import(
        '../../../app/src/streaming/observation-export.js'
    );
    const exported = (await (await exportObservationJsonl(store, manifest, track.id)).text())
        .trim()
        .split('\n')
        .map(JSON.parse);
    assert.equal(exported[0].timeMs, 120);
    assert.deepEqual(exported[0].artifact, { type: 'tensor.map', binaryOmitted: true });
    assert.deepEqual(await observationsAt(store, manifest, track.id, 119), {
        rows: [],
        truncated: false,
    });
    await assert.rejects(savePreviewObservations(store, [observation, observation]), /one latest/);
    await assert.rejects(
        savePreviewObservations(store, [observation], () => false),
        /changed/,
    );
    assert.equal((await store.list()).length, 1);
});

test('preview scope changes during persistence leave an interrupted recoverable journal', async () => {
    const { savePreviewObservations } = await import(
        '../../../app/src/streaming/preview-observations.js'
    );
    const store = memoryStore();
    let current = true;
    const append = store.appendBatch.bind(store);
    store.appendBatch = async (...args) => {
        await append(...args);
        current = false;
    };
    const observation = {
        processorId: 'test.processor',
        sourceId: 'sensor.reading',
        sequence: 0,
        timeMs: 10,
        sourceHash: 'a'.repeat(64),
        sourceMime: 'text/plain',
        format: 'text',
        runId: 'run',
        output: 'value',
        artifact: { type: 'number', value: 3 },
    };
    await assert.rejects(
        savePreviewObservations(store, [observation], () => current),
        /changed/,
    );
    const [manifest] = await store.list();
    assert.equal(manifest.state, 'interrupted');
    assert.equal(manifest.tracks[0].chunks, 1);
    assert.equal(manifest.finalMetadata.mediaRetained, false);
});

test('multiple independently connected media sources remain separate in combined recording mode', async () => {
    const oldRecorder = globalThis.MediaRecorder,
        oldStream = globalThis.MediaStream;
    const recorders = [];
    globalThis.MediaStream = class {
        constructor(tracks) {
            this.tracks = tracks;
        }
        getTracks() {
            return this.tracks;
        }
    };
    globalThis.MediaRecorder = class extends EventTarget {
        constructor(stream) {
            super();
            this.tracks = stream.getTracks();
            this.mimeType = this.tracks.some((t) => t.kind === 'video')
                ? 'video/webm'
                : 'audio/webm';
            this.state = 'inactive';
            recorders.push(this);
        }
        start() {
            this.state = 'recording';
            emitChunk(this, text('start'));
        }
        stop() {
            this.state = 'inactive';
            queueMicrotask(() => {
                emitChunk(this, text('end'));
                this.dispatchEvent(new Event('stop'));
            });
        }
    };
    const make = (...kinds) =>
        new MediaStream(
            kinds.map((kind) => ({
                kind,
                label: kind,
                readyState: 'live',
                getSettings: () => ({}),
            })),
        );
    try {
        const primary = make('video', 'audio'),
            secondary = make('video'),
            display = make('video');
        const group = await createMediaJournal(
            memoryStore(),
            primary,
            [],
            assert.fail,
            () => true,
            false,
            'combined',
            { video: 'camera.frames', audio: 'microphone.pcm' },
            [
                {
                    name: 'Second camera',
                    stream: secondary,
                    sourceIdForKind: { video: 'capture.second.camera.frames' },
                },
                {
                    name: 'Screen',
                    stream: display,
                    sourceIdForKind: { video: 'capture.screen.camera.frames' },
                },
            ],
        );
        group.start();
        const manifest = await group.stop();
        assert.equal(manifest.state, 'complete');
        assert.deepEqual(
            recorders.map((r) => r.tracks.length),
            [2, 1, 1],
        );
        assert.deepEqual(
            manifest.tracks.map((t) => t.metadata.sourceIds),
            [
                ['camera.frames', 'microphone.pcm'],
                ['capture.second.camera.frames'],
                ['capture.screen.camera.frames'],
            ],
        );
        assert.deepEqual(
            manifest.tracks.map((t) => t.metadata.capturePrimary),
            [true, undefined, undefined],
        );
        assert.deepEqual(
            manifest.tracks.map((t) => t.chunks),
            [2, 2, 2],
        );
    } finally {
        globalThis.MediaRecorder = oldRecorder;
        globalThis.MediaStream = oldStream;
    }
});

test('native packet-only session records original sensor bytes without a local media stream', async () => {
    const store = memoryStore();
    const source = {
        id: 'capture.remote.packets.text',
        name: 'Remote sensor',
        format: 'text',
        recordPackets: true,
    };
    const group = await createMediaJournal(
        store,
        { getTracks: () => [] },
        [],
        assert.fail,
        () => true,
        false,
        'separate',
        {},
        [],
        [source],
    );
    group.start(() => 0);
    group.retainPacket({
        sourceId: source.id,
        sequence: 0,
        timeMs: 5,
        asset: {
            name: 'fields.json',
            mime: 'application/json',
            blob: text('{"value":2}'),
            attachments: [
                {
                    name: 'serialized.bin',
                    mime: 'application/octet-stream',
                    blob: new Blob([Uint8Array.of(1, 2, 3)]),
                },
            ],
        },
        metadata: { sourceTimeNs: '1234567890123456789' },
    });
    const manifest = await group.stop();
    assert.equal(manifest.state, 'complete');
    assert.equal(manifest.tracks.length, 1);
    assert.equal(manifest.tracks[0].metadata.role, 'source-packets');
    const { decodeStreamPacket } = await import('../../../app/src/streaming/packet-codec.js');
    await exportTrack(store, manifest, manifest.tracks[0].id, async (blob) => {
        const decoded = await decodeStreamPacket(blob);
        assert.equal(decoded.metadata.sourceTimeNs, '1234567890123456789');
        assert.deepEqual(
            new Uint8Array(await decoded.asset.attachments[0].blob.arrayBuffer()),
            Uint8Array.of(1, 2, 3),
        );
    });
});

test('simulation media retains independent video and audio mappings and editable annotation ownership through a session archive', async () => {
    const { recordingTrackMember } = await import('../../../app/src/streaming/track-sample.js');
    const { composeSourceCollection, sourceCollection, annotationBelongsToSample } = await import(
        '../../../app/src/session/source-collection.js'
    );
    const { createViewerSession, viewerSessionSample } = await import(
        '../../../app/src/session/viewer-session.js'
    );
    const { packSession, unpackSession } = await import('../../../app/src/session/archive.js');
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const { readCaptureTiming } = await import('../../../app/src/media/capture-timing.js');
    const { SessionClock } = await import('../../../app/src/viewers/session-clock.js');
    const store = memoryStore();
    const journal = await RecordingJournal.open(
        store,
        [
            { id: 'video', name: 'Scene video', kind: 'media', mime: 'video/webm' },
            { id: 'audio-1', name: 'Audio channel 1', kind: 'media', mime: 'audio/webm' },
            { id: 'audio-2', name: 'Audio channel 2', kind: 'media', mime: 'audio/webm' },
        ],
        assert.fail,
    );
    assert(await journal.enqueue('video', new Blob(['video']), 100, 4100));
    assert(await journal.enqueue('audio-1', new Blob(['left']), 120, 4120));
    assert(await journal.enqueue('audio-2', new Blob(['right']), 130, 4130));
    const manifest = await journal.finish();
    const media = await Promise.all(
        manifest.tracks.map((t) => recordingTrackMember(store, manifest, t.id)),
    );
    const episode = {
        name: 'simulation-1.episode.json.gz',
        mime: 'application/gzip',
        blob: new Blob(['episode'], { type: 'application/gzip' }),
    };
    const primaryHash = await hashBlob(episode.blob);
    const videoHash = await hashBlob(media[0].sample.blob);
    const root = await composeSourceCollection([
        {
            sample: {
                ...episode,
                viewerDraft: {
                    version: 1,
                    items: [
                        {
                            id: 'step',
                            label: 'Step',
                            assetHash: primaryHash,
                            ordinal: 2,
                            geometry: { type: 'note' },
                        },
                    ],
                },
            },
        },
        ...media,
    ]);
    const collection = sourceCollection(root);
    assert.equal(collection.sources.length, 4);
    assert.equal(collection.sources[0].ref.timeMapping, undefined);
    assert.deepEqual(
        collection.sources.slice(1).map((s) => s.ref.timeMapping),
        [100, 120, 130].map((start) => ({
            sessionStartMs: start,
            sourceStartMs: 0,
            sourceEndMs: 4000,
        })),
    );
    assert.equal(await readCaptureTiming(collection.sources[1].sample), 4);
    const videoAnnotation = {
        id: 'box',
        label: 'Recorded video',
        assetHash: videoHash,
        sourceInstanceId: collection.sources[1].ref.instanceId,
        timeMs: 400,
        endTimeMs: 800,
        geometry: {
            type: 'box',
            points: [
                [0.1, 0.1],
                [0.3, 0.3],
            ],
        },
    };
    const saved = await createViewerSession(
        root,
        [...root.viewerDraft.items, videoAnnotation],
        'Scene recording',
    );
    const reopened = await viewerSessionSample(await unpackSession(await packSession(saved)));
    const sources = sourceCollection(reopened).sources;
    assert.equal(reopened.viewerDraft.items.length, 2);
    assert(
        annotationBelongsToSample(
            reopened.viewerDraft.items.find((a) => a.id === 'box'),
            sources[1].sample,
        ),
    );
    assert(
        !annotationBelongsToSample(
            reopened.viewerDraft.items.find((a) => a.id === 'box'),
            sources[0].sample,
        ),
    );
    const clock = new SessionClock(() => 0);
    clock.ordinal(339, 500);
    clock.reset();
    clock.configurePlayback(4130);
    clock.seekPlayback(100);
    assert.equal(clock.snapshot.mode, 'media');
    assert.equal(clock.snapshot.positionMs, 100);
    assert.equal(clock.snapshot.durationMs, 4130);
});

test('scene encoding options are passed to independent recorder instances and persisted with track metadata', async () => {
    const oldRecorder = globalThis.MediaRecorder,
        oldStream = globalThis.MediaStream;
    const options = [];
    globalThis.MediaStream = class {
        constructor(tracks) {
            this.tracks = tracks;
        }
        getTracks() {
            return this.tracks;
        }
    };
    globalThis.MediaRecorder = class extends EventTarget {
        static isTypeSupported() {
            return true;
        }
        constructor(_stream, encoding) {
            super();
            this.state = 'inactive';
            this.mimeType = encoding.mimeType;
            options.push(encoding);
        }
        start() {
            this.state = 'recording';
            emitChunk(this, text('media'));
        }
        stop() {
            this.state = 'inactive';
            queueMicrotask(() => this.dispatchEvent(new Event('stop')));
        }
    };
    try {
        const track = (kind) => ({ kind, label: kind, getSettings: () => ({}) });
        const videoEncoding = { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 12_000_000 };
        const audioEncoding = { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 128_000 };
        const group = await createMediaJournal(
            memoryStore(),
            new MediaStream([track('video')]),
            [],
            assert.fail,
            () => true,
            false,
            'combined',
            { video: 'scene.video' },
            [
                {
                    stream: new MediaStream([track('audio')]),
                    name: 'Channel 1',
                    sourceIdForKind: { audio: 'scene.audio:1' },
                    encoding: audioEncoding,
                },
            ],
            [],
            videoEncoding,
        );
        group.start();
        const manifest = await group.stop();
        assert.deepEqual(options, [videoEncoding, audioEncoding]);
        assert.deepEqual(
            manifest.tracks.map((item) => item.metadata.encoding),
            options,
        );
    } finally {
        globalThis.MediaRecorder = oldRecorder;
        globalThis.MediaStream = oldStream;
    }
});

test('real-time journal accepts complete batches without waiting for slow disk; drains in order on stop', async () => {
    const store = memoryStore(),
        append = store.appendBatch.bind(store),
        writes = [];
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    store.appendBatch = async (id, batch, tracks) => {
        writes.push(batch.map((row) => [row.trackId, row.sequence]));
        await gate;
        return append(id, batch, tracks);
    };
    const journal = await RecordingJournal.open(store, defs, assert.fail);
    for (let i = 0; i < 20; i++)
        assert(
            journal.buffer([
                { trackId: 'video', blob: text(`frame${i}`), startMs: i * 20, endMs: i * 20 },
                { trackId: 'sound', blob: text(`state${i}`), startMs: i * 20, endMs: i * 20 },
            ]),
        );
    const finished = journal.finish();
    assert.equal(store.chunks.size, 0, 'storage deliberately blocked, but all 20 batches accepted');
    release();
    const manifest = await finished;
    assert.equal(manifest.state, 'complete');
    assert.deepEqual(
        manifest.tracks.map((t) => t.chunks),
        [20, 20],
    );
    assert.equal(writes.length, 2, '32-chunk batch then final partial batch');
    for (const batch of writes) assert.equal(batch.length % 2, 0, 'each step stored together');
    for (let i = 0; i < 20; i++) {
        assert.equal(await (await store.read(manifest.id, 'video', i)).blob.text(), `frame${i}`);
        assert.equal(await (await store.read(manifest.id, 'sound', i)).blob.text(), `state${i}`);
    }
});

test('real-time recording explicitly interrupts on backpressure while preserving accepted rows', async () => {
    const store = memoryStore(),
        errors = [];
    const journal = await RecordingJournal.open(store, defs, (e) => errors.push(e));
    for (let i = 0; i < 256; i++)
        assert(journal.buffer([{ trackId: 'video', blob: text('x'), startMs: i, endMs: i }]));
    assert.equal(
        journal.buffer([{ trackId: 'video', blob: text('overflow'), startMs: 256, endMs: 256 }]),
        false,
    );
    const manifest = await journal.finish();
    assert.equal(manifest.state, 'interrupted');
    assert.equal(manifest.tracks[0].chunks, 256);
    assert.match(manifest.issue, /queue exceeded/);
    assert.equal(errors.length, 1);
});

test('opt-in realtime sampling retains packet-time observations without slowing accepted steps and detaches a failed recording', async () => {
    let pipeline,
        published = 0,
        accepted = 0,
        waiter,
        persisted = [];
    const def = {
        id: 'realtime-sim',
        name: 'Realtime sim',
        description: 'fixture',
        formats: ['text'],
        defaultIntervalMs: 1,
        bufferedRecording: true,
        recordingIntervalMs: 50,
        open() {
            return {
                async process() {
                    return {
                        runId: 'run',
                        outputs: { value: { type: 'number', value: 1 } },
                        commit() {
                            accepted++;
                        },
                    };
                },
                dispose() {},
            };
        },
    };
    pipeline = new LivePipeline(
        [{ definition: def, intervalMs: 1 }],
        () => {
            published++;
            waiter?.();
        },
        (_id, error) => assert.fail(String(error)),
        async (rows) => {
            const time = rows[0].timeMs;
            persisted.push(time);
            if (time === 120) {
                assert(pipeline.detachBufferedRecording());
                return false;
            }
            return true;
        },
    );
    await pipeline.initialize();
    pipeline.bindRecording('test');
    try {
        for (let i = 0; i < 12; i++) {
            const done = new Promise((resolve) => {
                waiter = resolve;
            });
            pipeline.offer({
                sourceId: 'controls',
                sequence: i,
                timeMs: i * 20,
                asset: { name: 'input.txt', mime: 'text/plain', blob: text('input') },
            });
            await done;
            await new Promise((resolve) => setImmediate(resolve));
        }
        assert.equal(accepted, 12);
        assert.equal(published, 12);
        assert.deepEqual(persisted, [0, 60, 120]);
        assert(pipeline.recordingDetached);
        assert(!pipeline.signal.aborted);
        assert.equal(pipeline.configuration()[0].recordingIntervalMs, 50);
    } finally {
        pipeline.stop();
    }
});

test('grouped storage ownership increments duplicate keys once per logical chunk', async () => {
    const { retainContentOwners } = await import('../../../app/src/storage/content-resources.js');
    const data = new Map([['a', { key: 'a', blob: text('a'), owners: 2 }]]),
        gets = [];
    const store = {
        get(key) {
            gets.push(key);
            const request = {};
            queueMicrotask(() => {
                request.result = data.get(key);
                request.onsuccess();
            });
            return request;
        },
        put(value) {
            data.set(value.key, value);
        },
    };
    await new Promise((resolve, reject) =>
        retainContentOwners(
            store,
            [
                new Map([['a', text('a')]]),
                new Map([
                    ['a', text('a')],
                    ['b', text('b')],
                ]),
                new Map([['b', text('b')]]),
            ],
            resolve,
            reject,
        ),
    );
    assert.deepEqual(gets, ['a', 'b']);
    assert.equal(data.get('a').owners, 4);
    assert.equal(data.get('b').owners, 2);
});

test('optional realtime samples leave headroom for raw packets and report omissions without ending capture', async () => {
    const store = memoryStore(),
        journal = await RecordingJournal.open(store, defs, assert.fail);
    const append = store.appendBatch.bind(store);
    let release;
    const wait = new Promise((r) => {
        release = r;
    });
    store.appendBatch = async (...args) => {
        await wait;
        return append(...args);
    };
    for (let i = 0; i < 180; i++)
        assert(
            journal.bufferRealtimeSample([
                { trackId: 'video', blob: text('optional'), startMs: i, endMs: i },
            ]),
        );
    assert.deepEqual(journal.realtimeOmissions, { batches: 52, rows: 52 });
    for (let i = 0; i < 64; i++)
        assert(journal.buffer([{ trackId: 'sound', blob: text('raw'), startMs: i, endMs: i }]));
    const done = journal.finish();
    release();
    const manifest = await done;
    assert.equal(manifest.state, 'complete');
    assert.deepEqual(manifest.finalMetadata.realtimeObservationOmissions, {
        batches: 52,
        rows: 52,
    });
    assert.deepEqual(
        manifest.tracks.map((t) => t.chunks),
        [128, 64],
    );
});

test('realtime raw packet batching exports all original frames and a failed video recorder does not end data capture', async () => {
    const { readPacketArchive } = await import('../../../app/src/streaming/packet-codec.js');
    const oldRecorder = globalThis.MediaRecorder,
        oldStream = globalThis.MediaStream;
    let recorder;
    globalThis.MediaStream = class {
        constructor(tracks) {
            this.tracks = tracks;
        }
        getTracks() {
            return this.tracks;
        }
    };
    globalThis.MediaRecorder = class extends EventTarget {
        constructor() {
            super();
            recorder = this;
            this.mimeType = 'video/webm';
            this.state = 'inactive';
        }
        start() {
            this.state = 'recording';
            emitChunk(this, text('video'));
        }
        stop() {
            this.state = 'inactive';
            queueMicrotask(() => this.dispatchEvent(new Event('stop')));
        }
    };
    try {
        const store = memoryStore(),
            warnings = [],
            errors = [];
        const selection = {
            definition: { id: 'sim', name: 'Sim', bufferedRecording: true },
            sourceId: 'controls.keyboard',
            intervalMs: 20,
        };
        const packetSource = {
            id: 'controls.keyboard',
            name: 'Keyboard',
            format: 'text',
            recordPackets: true,
        };
        const group = await createMediaJournal(
            store,
            new MediaStream([{ kind: 'video', label: 'Scene', getSettings: () => ({}) }]),
            [selection],
            (e) => errors.push(e),
            () => true,
            false,
            'combined',
            { video: 'scene.video' },
            [],
            [packetSource],
            undefined,
            (m) => warnings.push(m),
        );
        group.start();
        for (let i = 0; i < 300; i++) {
            group.retainPacket({
                sourceId: 'controls.keyboard',
                sequence: i,
                timeMs: i * 11,
                asset: {
                    name: 'keyboard.json',
                    mime: 'application/json',
                    blob: text(JSON.stringify({ i })),
                },
            });
            if (i === 100) {
                const failure = new Event('error');
                Object.defineProperty(failure, 'error', { value: Error('encoder fixture failed') });
                recorder.dispatchEvent(failure);
                await new Promise((r) => setImmediate(r));
            }
        }
        assert.equal(errors.length, 0);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /continue/);
        const manifest = await group.stop();
        assert.equal(manifest.state, 'interrupted');
        assert.match(manifest.issue, /encoder fixture failed/);
        const track = manifest.tracks.find((t) => t.metadata?.role === 'source-packets');
        assert(track.metadata.framedBatches);
        assert(track.chunks <= 10);
        const fragments = [];
        await exportTrack(store, manifest, track.id, (b) => fragments.push(b));
        const packets = await readPacketArchive(
            new Blob(fragments, { type: track.mime }),
            new AbortController().signal,
        );
        assert.equal(packets.length, 300);
        assert.deepEqual(
            packets.map((p) => p.sequence),
            Array.from({ length: 300 }, (_, i) => i),
        );
        assert.equal(await packets.at(-1).asset.blob.text(), '{"i":299}');
    } finally {
        globalThis.MediaRecorder = oldRecorder;
        globalThis.MediaStream = oldStream;
    }
});

test('a terminal retained runtime failure is reported once instead of being overwritten by invalidation retries', async () => {
    const { RetainedLiveTransitionError } = await import('../../../app/src/streaming/runtime.js');
    let calls = 0;
    const errors = [];
    const definition = {
        id: 'retained',
        name: 'Retained',
        formats: ['text'],
        defaultIntervalMs: 1,
        open: () => ({
            async process() {
                calls++;
                throw new RetainedLiveTransitionError(Error('original startup failure'));
            },
            dispose() {},
        }),
    };
    const pipeline = new LivePipeline([{ definition, intervalMs: 1 }], assert.fail, (_id, error) =>
        errors.push(error),
    );
    await pipeline.initialize();
    for (let i = 0; i < 8; i++) {
        pipeline.offer({
            sourceId: 'source',
            sequence: i,
            timeMs: i * 20,
            asset: { name: 'input.txt', mime: 'text/plain', blob: text('x') },
        });
        await new Promise((r) => setImmediate(r));
    }
    pipeline.stop();
    assert.equal(calls, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /original startup failure/);
});

test('a returned recording keeps packet timing, raw samples and settings and rejects incomplete data', async () => {
    const store = memoryStore();
    const journal = await RecordingJournal.open(
        store,
        [
            ...defs,
            {
                id: 'events',
                name: 'Controls',
                kind: 'packets',
                mime: 'application/x-lyrelabs-stream',
            },
        ],
        assert.fail,
    );
    journal.enqueue('sound', text('speech'), 0, 150);
    journal.enqueue('events', text('first'), 30, 30);
    journal.enqueue('events', text('second'), 120, 120);
    const original = await journal.finish(undefined, { changes: [{ frame: 820 }] });
    const blob = await packRecording(store, original);
    const target = memoryStore();
    const saved = await importRecording(target, blob, 'session', 'Experiment', 'digest');
    assert.deepEqual(saved.tracks, original.tracks);
    assert.deepEqual(saved.finalMetadata.changes, original.finalMetadata.changes);
    const event = await target.read(saved.id, 'events', 1);
    assert.equal(event.startMs, 120);
    assert.equal(await event.blob.text(), 'second');
    await assert.rejects(
        importRecording(target, blob.slice(0, -1), 'other', 'Experiment', 'digest'),
    );
    assert.equal((await target.list()).length, 1);
    (await store.read(original.id, 'events', 1)).blob = text('corrupt');
    await assert.rejects(packRecording(store, original), /corrupt chunk/);
});
