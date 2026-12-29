// tests/integration/platform/resource-convergence.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { identifyBinaryArtifact } from '../../../app/src/data/artifact-codec.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { installedDataRegistry } from '../../../app/src/data/catalogue.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { RecorderSession } from '../../../app/src/media/recorder.js';
import {
    createAnnotationSession,
    mergeLinkedPresentation,
} from '../../../app/src/session/annotation.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    prepareSessionResources,
    restoreSessionResources,
    sessionStorageMetadata,
} from '../../../app/src/session/resource-snapshot.js';
import {
    createViewerSession,
    validateViewerSession,
} from '../../../app/src/session/viewer-session.js';
import { captureSessionArtifact } from '../../../app/src/viewers/retain-artifact.js';
import { readSessionArtifact } from '../../../app/src/viewers/session-artifacts.js';
import {
    editPresentation,
    emptyPresentation,
} from '../../../app/src/viewers/session-presentation.js';

const file = {
    name: 'source.txt',
    mime: 'text/plain',
    blob: new Blob(['measure me'], { type: 'text/plain' }),
};
const node = (id, type) => ({ id, type, version: 1, x: 0, y: 0, settings: {} });
async function scientific() {
    const registry = createNodeRegistry(),
        flow = {
            schemaVersion: 1,
            id: 'binary-test',
            name: 'Binary test',
            nodes: [node('source', 'input.sample'), node('retain', 'asset.retain-bytes')],
            edges: [{ id: 'edge', from: 'source', out: 'asset', to: 'retain', in: 'asset' }],
        };
    const run = await executeFlow(flow, registry, new AbortController().signal, {
        inputs: { sample: { type: 'asset', value: file } },
    });
    const layer = await captureSessionArtifact(run, registry, file, 'retain', 'file');
    const presentation = editPresentation(emptyPresentation(), {
        type: 'add-artifact-layers',
        layers: [layer],
    });
    return { layer, presentation };
}
test('explicit binary output uses one checked codec, portable entry and duplicated layer reference', async () => {
    const { layer, presentation } = await scientific();
    assert.equal(layer.artifact.value, null);
    assert.equal(await (await readSessionArtifact(layer)).value.blob.text(), 'measure me');
    const duplicated = editPresentation(presentation, {
        type: 'duplicate-artifact-layer',
        id: layer.id,
        newId: crypto.randomUUID(),
    });
    const row = await createViewerSession(file, [], 'Binary', undefined, duplicated);
    assert.equal(row.viewer.version, 8);
    const packed = await packSession(row),
        out = await unpackSession(packed, row.id),
        layers = out.viewer.presentation.artifactLayers;
    assert.equal(layers[0].payload, layers[1].payload);
    assert.equal(await (await readSessionArtifact(layers[1])).value.blob.text(), 'measure me');
    await assert.rejects(
        validateViewerSession({ ...row, viewer: { ...row.viewer, version: 7 } }),
        /manifest/,
    );
    const forged = structuredClone(row);
    forged.viewer.presentation.artifactLayers[0].payload = new Blob([
        new Uint8Array(layer.payload.size),
    ]);
    await assert.rejects(packSession(forged), /checksum/);
    const missing = structuredClone(row);
    delete missing.viewer.presentation.artifactLayers[0].payload;
    await assert.rejects(packSession(missing), /binary scientific resource/);
});
test('typed tensor bytes retain dtype and exact values, with descriptor and version validation', async () => {
    const data = installedDataRegistry(),
        value = { x: { dtype: 'float32', shape: [3], data: Float32Array.of(0.125, -8, 1 / 3) } };
    const binary = await identifyBinaryArtifact({ type: 'tensor.map', value }, data);
    const { layer } = await scientific();
    const tensor = { ...layer, artifact: { type: 'tensor.map', value: null }, ...binary };
    assert.deepEqual({ ...(await readSessionArtifact(tensor)).value }, value);
    await assert.rejects(
        readSessionArtifact({ ...tensor, binary: { ...binary.binary, version: 999 } }),
        /Unsupported binary/,
    );
});
test('linked annotation scientific bytes survive archive and are not published as dataset fields', async () => {
    const { presentation } = await scientific(),
        hash = await hashBlob(file.blob);
    const config = {
        version: 1,
        id: 'dataset',
        name: 'Dataset',
        targetCount: 1,
        quotas: [{ modality: 'text', source: 'local', count: 1 }],
    };
    const record = {
        id: 'record',
        modality: 'text',
        source: 'local',
        assets: [{ name: file.name, hash, mime: file.mime, size: file.blob.size }],
        fields: {},
    };
    const row = createAnnotationSession(config, record, null);
    row.annotation = mergeLinkedPresentation(
        row.annotation,
        hash,
        emptyPresentation(),
        presentation,
    );
    const reopened = await unpackSession(await packSession(row), row.id);
    const restored = reopened.annotation.viewerPresentations[hash].artifactLayers[0];
    assert.equal(await (await readSessionArtifact(restored)).value.blob.text(), 'measure me');
    assert.deepEqual(reopened.annotation.base.fields, {});
});
test('storage snapshots detach verified sources and scientific payloads without mutating supplied rows', async () => {
    const { presentation } = await scientific(),
        row = await createViewerSession(file, [], 'Binary', undefined, presentation);
    const { row: stored, content } = await prepareSessionResources(row);
    assert.equal(content.size, 2);
    assert.equal(stored.media, undefined);
    assert.equal(
        sessionStorageMetadata(stored).viewer.presentation.artifactLayers[0].payload,
        undefined,
    );
    assert(row.media instanceof Blob);
    const restored = await restoreSessionResources(stored, content);
    assert.equal(await restored.media.text(), 'measure me');
    assert.equal(
        await (
            await readSessionArtifact(restored.viewer.presentation.artifactLayers[0])
        ).value.blob.text(),
        'measure me',
    );
    await assert.rejects(restoreSessionResources(stored, new Map()), /Missing session resource/);
});
class FakeRecorder extends EventTarget {
    state = 'inactive';
    mimeType = 'video/webm';
    stops = 0;
    start() {
        this.state = 'recording';
    }
    stop() {
        this.stops++;
        this.state = 'inactive';
    }
    chunk(blob) {
        const event = new Event('dataavailable');
        Object.defineProperty(event, 'data', { value: blob });
        this.dispatchEvent(event);
    }
    end() {
        this.state = 'inactive';
        this.dispatchEvent(new Event('stop'));
    }
}
test('shared recorder delivers final chunks and shares stop promise', async () => {
    const old = globalThis.MediaRecorder;
    globalThis.MediaRecorder = FakeRecorder;
    try {
        const chunks = [],
            r = new RecorderSession({}, (blob) => chunks.push(blob));
        r.start();
        r.recorder.chunk(new Blob(['one']));
        const a = r.stop(),
            b = r.stop();
        assert.equal(a, b);
        assert.equal(r.recorder.stops, 1);
        r.recorder.chunk(new Blob(['two']));
        r.recorder.end();
        await a;
        assert.equal(await new Blob(chunks).text(), 'onetwo');
    } finally {
        globalThis.MediaRecorder = old;
    }
});
test('shared recorder propagates sink errors, recorder errors and absent final events', async () => {
    const old = globalThis.MediaRecorder;
    globalThis.MediaRecorder = FakeRecorder;
    try {
        const failed = new RecorderSession({}, () => {
            throw Error('sink failure');
        });
        failed.start();
        failed.recorder.chunk(new Blob(['data']));
        await assert.rejects(failed.finished, /sink failure/);
        const timeout = new RecorderSession({}, () => {}, 5);
        timeout.start();
        await assert.rejects(timeout.stop(), /timed out/);
        const error = new RecorderSession({}, () => {});
        error.start();
        error.recorder.dispatchEvent(new Event('error'));
        await assert.rejects(error.finished, /failed/);
    } finally {
        globalThis.MediaRecorder = old;
    }
});

test('native media uses content resources and inline storage snapshots are rejected', async () => {
    const row = {
        id: 'native',
        name: 'Native',
        kind: 'video',
        createdAt: new Date().toISOString(),
        media: new Blob(['native content'], { type: 'video/webm' }),
    };
    const prepared = await prepareSessionResources(row);
    assert.equal(prepared.content.size, 1);
    assert.equal(prepared.row.media, undefined);
    assert.equal(
        await (await restoreSessionResources(prepared.row, prepared.content)).media.text(),
        'native content',
    );
    await assert.rejects(
        restoreSessionResources(row, new Map()),
        /Invalid session resource snapshot/,
    );
});

test('shared recorder waits for pending stop events even if MediaRecorder is already inactive', async () => {
    const old = globalThis.MediaRecorder;
    globalThis.MediaRecorder = FakeRecorder;
    try {
        const chunks = [],
            r = new RecorderSession({}, (blob) => chunks.push(blob));
        r.start();
        r.recorder.chunk(new Blob(['one']));
        r.recorder.state = 'inactive';
        let completed = false;
        const pending = r.stop().then(() => {
            completed = true;
        });
        await Promise.resolve();
        assert.equal(completed, false);
        assert.equal(r.recorder.stops, 0);
        r.recorder.chunk(new Blob(['late']));
        r.recorder.end();
        await pending;
        assert.equal(await new Blob(chunks).text(), 'onelate');
    } finally {
        globalThis.MediaRecorder = old;
    }
});

test('matching linked draft updates verify binary checksums and refuse stale workspace writes', async () => {
    const { annotationWorkspace, openAnnotationSession, replaceOpenAnnotationSession } =
        await import('../../../app/src/session/annotation-workspace.js');
    const { presentation } = await scientific(),
        hash = await hashBlob(file.blob);
    const config = {
        version: 1,
        id: 'dataset',
        name: 'Dataset',
        targetCount: 1,
        quotas: [{ modality: 'text', source: 'local', count: 1 }],
    };
    const record = {
        id: 'record',
        modality: 'text',
        source: 'local',
        assets: [{ name: file.name, hash, mime: file.mime, size: file.blob.size }],
        fields: {},
    };
    const row = createAnnotationSession(config, record, null);
    try {
        await openAnnotationSession(row);
        const opened = annotationWorkspace.snapshot.opened;
        const next = {
            ...row,
            annotation: mergeLinkedPresentation(
                row.annotation,
                hash,
                emptyPresentation(),
                presentation,
            ),
        };
        const forged = structuredClone(next);
        const forgedLayer = forged.annotation.viewerPresentations[hash].artifactLayers[0];
        forgedLayer.payload = new Blob([new Uint8Array(forgedLayer.payload.size)]);
        await assert.rejects(replaceOpenAnnotationSession(opened, forged), /checksum/);
        assert.equal(annotationWorkspace.snapshot.opened, opened);
        let checks = 0;
        await assert.rejects(
            replaceOpenAnnotationSession(opened, next, () => ++checks === 1),
            /workspace changed/,
        );
        assert.equal(annotationWorkspace.snapshot.opened, opened);
        assert.equal(await replaceOpenAnnotationSession(opened, next), true);
        assert.equal(annotationWorkspace.snapshot.opened.dirty, true);
        assert.equal(
            await (
                await readSessionArtifact(
                    annotationWorkspace.snapshot.opened.row.annotation.viewerPresentations[hash]
                        .artifactLayers[0],
                )
            ).value.blob.text(),
            'measure me',
        );
        await assert.rejects(replaceOpenAnnotationSession(opened, next), /workspace changed/);
    } finally {
        annotationWorkspace.update({ opened: null, busy: false });
    }
});

test('interactive blob recording reserves final muxing headroom and keeps final chunks', async () => {
    const { RecordedBlob } = await import('../../../app/src/media/recorded-blob.js');
    const old = globalThis.MediaRecorder;
    globalThis.MediaRecorder = FakeRecorder;
    try {
        let near = 0;
        const r = new RecordedBlob({}, 100, {}, () => near++);
        r.session.start();
        r.session.recorder.chunk(new Blob([new Uint8Array(60)]));
        r.session.recorder.chunk(new Blob([new Uint8Array(20)]));
        assert.equal(near, 1);
        const finish = r.finish();
        r.session.recorder.chunk(new Blob([new Uint8Array(10)]));
        r.session.recorder.end();
        assert.equal(near, 1);
        assert.equal((await finish).size, 90);
        assert.equal(r.bytesWritten, 90);
        const oversized = new RecordedBlob({}, 100, {});
        oversized.session.start();
        oversized.session.recorder.chunk(new Blob([new Uint8Array(101)]));
        await assert.rejects(oversized.finish(), /size limit/);
    } finally {
        globalThis.MediaRecorder = old;
    }
});
