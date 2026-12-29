// tests/integration/workspace/linked-scientific-publication.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { identifyBinaryArtifact } from '../../../app/src/data/artifact-codec.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { installedDataRegistry } from '../../../app/src/data/catalogue.js';
import { datasetContentAssets, parseDataset } from '../../../app/src/datasets/manifest.js';
import { readPublishedPresentation } from '../../../app/src/datasets/record-scientific.js';
import { unusedDatasetAssets } from '../../../app/src/datasets/store.js';
import {
    applyAnnotation,
    createAnnotationSession,
    mergeLinkedPresentation,
    rebaseAnnotation,
} from '../../../app/src/session/annotation.js';
import { stageAnnotationScientificResources } from '../../../app/src/session/annotation-publication.js';
import { readSessionArtifact } from '../../../app/src/viewers/session-artifacts.js';
import {
    editPresentation,
    emptyPresentation,
} from '../../../app/src/viewers/session-presentation.js';

async function fixture() {
    const blob = new Blob(['source'], { type: 'text/plain' }),
        hash = await hashBlob(blob),
        asset = { name: 'source.txt', mime: blob.type, size: blob.size, hash };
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
        assets: [asset, { ...asset, name: 'second.txt' }],
        fields: { label: 'human' },
    };
    const binary = await identifyBinaryArtifact(
        {
            type: 'tensor.map',
            value: { x: { dtype: 'float32', shape: [3], data: Float32Array.of(0.125, -8, 1 / 3) } },
        },
        installedDataRegistry(),
    );
    const layer = {
        id: 'layer',
        name: 'Tensor',
        source: 'standalone',
        sourceHash: hash,
        sourceMime: blob.type,
        runId: 'run',
        flowHash: 'a'.repeat(64),
        node: 'model',
        port: 'output',
        createdAt: new Date().toISOString(),
        artifact: { type: 'tensor.map', value: null },
        ...binary,
    };
    const presentation = editPresentation(emptyPresentation(), {
        type: 'add-artifact-layers',
        layers: [layer],
    });
    const fresh = createAnnotationSession(config, record, null).annotation;
    return { dataset: { config, records: [record] }, fresh, hash, layer, presentation };
}
test('linked scientific publication stores exact content once, outside annotations and media identity', async () => {
    const { dataset, fresh, hash, layer, presentation } = await fixture();
    const draft = mergeLinkedPresentation(
        mergeLinkedPresentation(fresh, hash, emptyPresentation(), presentation, 0),
        hash,
        emptyPresentation(),
        presentation,
        1,
    );
    const stored = new Map();
    let writes = 0;
    await stageAnnotationScientificResources(draft, async (blob, asset) => {
        writes++;
        assert.equal(await hashBlob(blob), asset.hash);
        stored.set(asset.hash, blob);
        return asset;
    });
    assert.equal(writes, 1);
    const next = parseDataset(JSON.parse(JSON.stringify(applyAnnotation(dataset, draft, null)))),
        record = next.records[0];
    assert.deepEqual(record.assets, dataset.records[0].assets);
    assert.deepEqual(record.fields, { label: 'human' });
    assert.deepEqual(Object.keys(record.scientificLayers), ['0', '1']);
    assert.equal(record.scientificLayers['0'][0].payload, undefined);
    assert.equal(datasetContentAssets(next).size, 2);
    assert.deepEqual(unusedDatasetAssets(next, [dataset]), [layer.binary.hash]);
    for (const assetIndex of [0, 1]) {
        const reopened = await readPublishedPresentation(record, { hash, assetIndex }, (asset) =>
            stored.get(asset.hash),
        );
        assert.deepEqual(
            (await readSessionArtifact(reopened.artifactLayers[0])).value,
            (await readSessionArtifact(layer)).value,
        );
        assert.equal(reopened.artifactLayers[0].runId, 'run');
    }
    await assert.rejects(
        readPublishedPresentation(
            record,
            { hash, assetIndex: 0 },
            () => new Blob([new Uint8Array(layer.payload.size)]),
        ),
        /checksum/,
    );
    const rebased = rebaseAnnotation(draft, record),
        removed = mergeLinkedPresentation(rebased, hash, presentation, emptyPresentation(), 0);
    const remaining = applyAnnotation(next, removed, null);
    assert.deepEqual(Object.keys(remaining.records[0].scientificLayers), ['1']);
    assert.deepEqual(unusedDatasetAssets(next, [remaining]), []);
});
test('publication merges independent source edits and rejects conflicting updates and corrupted payloads', async () => {
    const { dataset, fresh, hash, layer, presentation } = await fixture();
    const one = mergeLinkedPresentation(fresh, hash, emptyPresentation(), presentation, 0),
        two = mergeLinkedPresentation(fresh, hash, emptyPresentation(), presentation, 1);
    const first = applyAnnotation(dataset, one, null),
        both = applyAnnotation(first, two, null);
    assert.deepEqual(Object.keys(both.records[0].scientificLayers), ['0', '1']);
    const different = editPresentation(emptyPresentation(), {
        type: 'add-artifact-layers',
        layers: [{ ...layer, id: 'different' }],
    });
    assert.throws(
        () =>
            applyAnnotation(
                first,
                mergeLinkedPresentation(fresh, hash, emptyPresentation(), different, 0),
                null,
            ),
        /changed on another device/,
    );
    const forged = structuredClone(one);
    forged.viewerPresentations[`0:${hash}`].artifactLayers[0].payload = new Blob([
        new Uint8Array(layer.payload.size),
    ]);
    let writes = 0;
    await assert.rejects(
        stageAnnotationScientificResources(forged, async () => {
            writes++;
        }),
        /checksum/,
    );
    assert.equal(writes, 0);
    await assert.rejects(
        stageAnnotationScientificResources(one, async (_, asset) => ({
            ...asset,
            hash: '0'.repeat(64),
        })),
        /storage identity/,
    );
    const invalid = structuredClone(first);
    invalid.records[0].scientificLayers['0'][0].sourceHash = '0'.repeat(64);
    assert.throws(() => parseDataset(invalid), /source is unavailable/);
});
