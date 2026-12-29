// tests/integration/sessions/session-artifacts.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { setOutputRoute } from '../../../app/src/flows/graph.js';
import { runSessionFlow } from '../../../app/src/flows/session-context.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createSourceCollection,
    sourceCollection,
} from '../../../app/src/session/source-collection.js';
import {
    createViewerSession,
    validateViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { captureSessionArtifact } from '../../../app/src/viewers/retain-artifact.js';
import { SampleTabStore, sampleTabKey } from '../../../app/src/viewers/sample-tabs.js';
import {
    readSessionArtifact,
    validateSessionArtifactLayer,
    visibleArtifactSamples,
} from '../../../app/src/viewers/session-artifacts.js';
import {
    artifactLayerKey,
    presentationLayerVisible,
    validateSessionPresentation,
} from '../../../app/src/viewers/session-presentation.js';

const file = (name, content = 'same', mime = 'image/png') => ({
    name,
    mime,
    blob: new Blob([content], { type: mime }),
});
const node = (id, type, settings = {}) => ({ id, type, version: 1, x: 0, y: 0, settings });
const graph = (bound = false) => ({
    schemaVersion: 1,
    id: 'measurement',
    name: 'Measure bytes',
    nodes: [
        node(
            'source',
            bound ? 'input.bound-asset' : 'input.sample',
            bound ? { slot: 'target', format: 'any' } : {},
        ),
        node('measure', 'asset.byte-length'),
    ],
    edges: [{ id: 'edge', from: 'source', out: 'asset', to: 'measure', in: 'asset' }],
});
const signal = () => new AbortController().signal;
function setup(sample) {
    const tabs = new SampleTabStore(),
        key = sampleTabKey(sample);
    tabs.open(key, sample, []);
    return { tabs, key, entry: tabs.get(key) };
}
async function measure(sample, frame) {
    const registry = createNodeRegistry(),
        run = await executeFlow(graph(), registry, signal(), {
            inputs: { sample: { type: 'asset', value: frame?.input ?? sample } },
        });
    return captureSessionArtifact(run, registry, sample, 'measure', 'length', frame);
}

test('scientific output lifecycle is a portable session transaction independent of the run inspector', async () => {
    const sample = file('a.png'),
        layer = await measure(sample),
        { tabs, key, entry } = setup(sample);
    assert.equal(layer.artifact.value, 4);
    assert.equal(layer.source, 'standalone');
    await tabs.retainArtifact(key, layer);
    const visibilityKey = artifactLayerKey(layer);
    tabs.editPresentation(key, { type: 'layer', key: visibilityKey, visible: false });
    tabs.editPresentation(key, { type: 'rename-artifact-layer', id: layer.id, name: 'Bytes' });
    const newId = crypto.randomUUID();
    tabs.editPresentation(key, { type: 'duplicate-artifact-layer', id: layer.id, newId });
    assert.deepEqual(
        entry.presentation.artifactLayers.map((l) => l.name),
        ['Bytes', 'Bytes (copy)'],
    );
    tabs.editPresentation(key, { type: 'remove-artifact-layer', id: layer.id });
    assert.equal(entry.presentation.artifactLayers.length, 1);
    tabs.step(key, 'undo');
    assert.equal(presentationLayerVisible(entry.presentation, visibilityKey), false);
    const saved = await createViewerSession(sample, [], 'Layers', undefined, entry.presentation);
    assert.equal(saved.viewer.version, 8);
    const reopened = await viewerSessionSample(await unpackSession(await packSession(saved)));
    assert.deepEqual(reopened.viewerPresentation, entry.presentation);
    await assert.rejects(
        validateViewerSession({ ...saved, viewer: { ...saved.viewer, version: 6 } }),
        /manifest/,
    );
    tabs.step(key, 'redo');
    assert.equal(entry.presentation.artifactLayers.length, 1);
});

test('layer capture rejects unrelated runs, altered frame checksums and stale or forged ownership', async () => {
    const sample = file('a.png'),
        other = file('b.png'),
        registry = createNodeRegistry();
    const run = await executeFlow(graph(), registry, signal(), {
        inputs: { sample: { type: 'asset', value: sample } },
    });
    await assert.rejects(
        captureSessionArtifact(run, registry, other, 'measure', 'length'),
        /not bound/,
    );
    const layer = await captureSessionArtifact(run, registry, sample, 'measure', 'length'),
        { tabs, key, entry } = setup(sample);
    await assert.rejects(
        tabs.retainArtifact(key, { ...layer, sourceHash: '0'.repeat(64) }),
        /source is unavailable or changed/,
    );
    await assert.rejects(
        tabs.retainArtifact(key, layer, () => false),
        /Session changed/,
    );
    assert.equal(entry.presentation.artifactLayers, undefined);
    const video = file('video.webm', 'source', 'video/webm'),
        input = file('frame.png', 'snapshot'),
        frame = {
            source: video,
            input,
            timeMs: 1200,
            width: 20,
            height: 10,
            sourceHash: await hashBlob(video.blob),
            frameHash: await hashBlob(input.blob),
        };
    const measured = await measure(video, frame);
    assert.equal(measured.frameInput.timeMs, 1200);
    assert.equal(measured.frameInput.sourceHash, frame.sourceHash);
    await assert.rejects(measure(video, { ...frame, frameHash: '0'.repeat(64) }), /checksum/);
    assert.throws(
        () =>
            validateSessionArtifactLayer({ ...measured, artifact: { type: 'number', value: NaN } }),
        /Invalid session scientific layer/,
    );
});

test('explicit routed layers keep identical-content ownership through removal and undo', async () => {
    const registry = createNodeRegistry(),
        root = await createSourceCollection([file('a.png'), file('b.png')]),
        [a, b] = sourceCollection(root).sources;
    const routed = setOutputRoute(graph(true), registry, 'measure', 'length', 'target');
    const run = await runSessionFlow(
        routed,
        registry,
        { sample: root },
        new Map([['target', b.ref.instanceId]]),
        signal(),
    );
    const layer = await captureSessionArtifact(run, registry, root, 'measure', 'length');
    assert.equal(layer.source, b.ref.instanceId);
    assert.equal(layer.flowInput.inputs[0].instanceId, b.ref.instanceId);
    const { tabs, key, entry } = setup(root);
    await tabs.retainArtifact(key, layer);
    await assert.rejects(
        tabs.retainArtifact(key, { ...layer, source: a.ref.instanceId }),
        /provenance/,
    );
    await tabs.edit(key, { type: 'remove', id: b.ref.instanceId });
    assert.equal(entry.presentation.artifactLayers, undefined);
    tabs.step(key, 'undo');
    assert.equal(entry.presentation.artifactLayers[0].source, b.ref.instanceId);
    const saved = await createViewerSession(
        entry.sample,
        [],
        'Routed',
        undefined,
        entry.presentation,
    );
    const restored = await viewerSessionSample(await unpackSession(await packSession(saved)));
    assert.deepEqual(restored.viewerPresentation, entry.presentation);
    const unrouted = await runSessionFlow(
        graph(true),
        registry,
        { sample: root },
        new Map([['target', b.ref.instanceId]]),
        signal(),
    );
    await assert.rejects(
        captureSessionArtifact(unrouted, registry, root, 'measure', 'length'),
        /explicit routed source/,
    );
});

test('standalone layers and visibility promote with source ownership and preserve original provenance', async () => {
    const sample = file('a.png'),
        layer = await measure(sample),
        { tabs, key, entry } = setup(sample);
    await tabs.retainArtifact(key, layer);
    tabs.editPresentation(key, { type: 'layer', key: artifactLayerKey(layer), visible: false });
    await tabs.edit(key, { type: 'add', files: [file('b.png')] });
    const promoted = entry.presentation.artifactLayers[0];
    assert.equal(promoted.source, sourceCollection(entry.sample).sources[0].ref.instanceId);
    assert.equal(promoted.sourceHash, layer.sourceHash);
    assert.equal(presentationLayerVisible(entry.presentation, artifactLayerKey(promoted)), false);
    assert.throws(
        () =>
            validateSessionPresentation({
                ...entry.presentation,
                artifactLayers: [promoted, promoted],
            }),
        /Duplicate/,
    );
    tabs.step(key, 'undo');
    assert.equal(entry.presentation.artifactLayers[0].source, 'standalone');
});

test('registered point cloud metrics and generic structured presentation persist without a spatial storage branch', async () => {
    const sample = file('cloud.xyz', '1 2 3\n-4 5 6', 'application/octet-stream');
    const registry = createNodeRegistry(),
        definition = graph();
    definition.nodes[1] = node('measure', 'spatial.cloud-summary');
    const run = await executeFlow(definition, registry, signal(), {
        inputs: { sample: { type: 'asset', value: sample } },
    });
    const layer = await captureSessionArtifact(run, registry, sample, 'measure', 'summary');
    assert.equal(layer.artifact.type, 'json.object');
    assert.equal(layer.artifact.value.count, 2);
    assert.deepEqual(layer.artifact.value.centroid, [-1.5, 3.5, 4.5]);
    const { tabs, key, entry } = setup(sample);
    await tabs.retainArtifact(key, layer);
    const saved = await createViewerSession(sample, [], 'Spatial', undefined, entry.presentation);
    const reopened = await viewerSessionSample(await unpackSession(await packSession(saved)));
    assert.deepEqual(reopened.viewerPresentation.artifactLayers[0].artifact, layer.artifact);
});

test('temporal exact outputs use one undoable batch, portable source-local playback and shared group visibility', async () => {
    const { identifyBinaryArtifact } = await import('../../../app/src/data/artifact-codec.js');
    const { installedDataRegistry } = await import('../../../app/src/data/catalogue.js');
    const source = file('capture.webm', 'video', 'video/webm'),
        sourceHash = await hashBlob(source.blob),
        data = installedDataRegistry(),
        group = crypto.randomUUID();
    const output = async (timeMs, value) => ({
        id: crypto.randomUUID(),
        name: 'Measurements',
        source: 'standalone',
        sourceHash,
        sourceMime: source.mime,
        runId: 'run',
        flowHash: sourceHash,
        node: 'node',
        port: 'tensor',
        createdAt: new Date().toISOString(),
        temporalTrack: group,
        artifact: { type: 'tensor.map', value: null },
        ...(await identifyBinaryArtifact(
            {
                type: 'tensor.map',
                value: { x: { dtype: 'float32', shape: [1], data: Float32Array.of(value) } },
            },
            data,
        )),
        frameInput: { hash: sourceHash, sourceHash, timeMs, width: 20, height: 10 },
    });
    const a = await output(250, 0.125),
        b = await output(750, -3.5),
        { tabs, key, entry } = setup(source);
    await assert.rejects(
        tabs.retainArtifacts(key, [a, { ...b, sourceHash: '0'.repeat(64) }]),
        /Invalid scientific layer frame|Incompatible/,
    );
    assert.equal(entry.presentation.artifactLayers, undefined);
    await assert.rejects(
        tabs.retainArtifacts(key, [a, b], () => false),
        /Session changed/,
    );
    await tabs.retainArtifacts(key, [a, b]);
    assert.equal(entry.presentation.artifactLayers.length, 2);
    tabs.step(key, 'undo');
    assert.equal(entry.presentation.artifactLayers, undefined);
    tabs.step(key, 'redo');
    assert.equal(artifactLayerKey(a), artifactLayerKey(b));
    const at = (t) =>
        visibleArtifactSamples(entry.presentation.artifactLayers, (source) =>
            source === 'standalone' ? { timeMs: t } : undefined,
        );
    assert.equal(at(0).length, 0);
    assert.equal(at(500)[0].id, a.id);
    assert.equal(at(1000)[0].id, b.id);
    assert.equal(at(500)[0].id, a.id);
    assert.deepEqual((await readSessionArtifact(at(1000)[0])).value.x.data, Float32Array.of(-3.5));
    const saved = await createViewerSession(source, [], 'Temporal', undefined, entry.presentation),
        restored = await viewerSessionSample(await unpackSession(await packSession(saved)));
    assert.deepEqual(restored.viewerPresentation, entry.presentation);
    tabs.editPresentation(key, {
        type: 'rename-artifact-track',
        track: group,
        name: 'Renamed measurements',
    });
    assert(
        entry.presentation.artifactLayers.every((layer) => layer.name === 'Renamed measurements'),
    );
    tabs.editPresentation(key, { type: 'remove-artifact-track', track: group });
    assert.equal(entry.presentation.artifactLayers, undefined);
    tabs.step(key, 'undo');
    assert.equal(entry.presentation.artifactLayers.length, 2);
    const groupKey = artifactLayerKey(a);
    tabs.editPresentation(key, { type: 'layer', key: groupKey, visible: false });
    tabs.editPresentation(key, { type: 'remove-artifact-layer', id: a.id });
    assert.equal(presentationLayerVisible(entry.presentation, groupKey), false);
    tabs.editPresentation(key, {
        type: 'duplicate-artifact-layer',
        id: b.id,
        newId: crypto.randomUUID(),
    });
    assert.equal(entry.presentation.artifactLayers[1].temporalTrack, undefined);
    tabs.editPresentation(key, { type: 'set-artifact-track', id: b.id });
    assert.equal(presentationLayerVisible(entry.presentation, groupKey), undefined);
});

test('temporal samples respect pages, source instances and incompatible groups', async () => {
    const video = file('a.webm', 'video', 'video/webm'),
        sourceHash = await hashBlob(video.blob),
        frame = {
            source: video,
            input: file('frame.png'),
            timeMs: 500,
            width: 20,
            height: 10,
            sourceHash,
            frameHash: await hashBlob(file('frame.png').blob),
        };
    const layer = await measure(video, frame),
        group = crypto.randomUUID();
    const first = { ...layer, temporalTrack: group, frameInput: { ...layer.frameInput, page: 1 } },
        second = {
            ...first,
            id: crypto.randomUUID(),
            frameInput: { ...first.frameInput, timeMs: 1000, page: 2 },
        };
    assert.deepEqual(
        visibleArtifactSamples([first, second], () => ({ timeMs: 1200, page: 1 })),
        [first],
    );
    assert.deepEqual(
        visibleArtifactSamples([first, second], () => ({ timeMs: 600, page: 2 })),
        [],
    );
    assert.deepEqual(
        visibleArtifactSamples([first, second], () => undefined),
        [],
    );
    assert.throws(
        () =>
            validateSessionPresentation({
                ...setup(video).entry.presentation,
                artifactLayers: [first, { ...second, source: 'other' }],
            }),
        /Incompatible temporal/,
    );
    const untimed = await measure(file('a.png'));
    assert.throws(
        () => validateSessionArtifactLayer({ ...untimed, temporalTrack: group }),
        /Invalid temporal/,
    );
});
