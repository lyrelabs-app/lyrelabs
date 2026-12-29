// tests/examples/sessions/live-project-assets.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { openDatasetPackage } from '../../../app/src/datasets/package.js';
import { clearRemoteDatasetMounts, mountDataset } from '../../../app/src/datasets/store.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { setProjectScope } from '../../../app/src/projects/scope.js';
import {
    prepareProjectLiveAsset,
    projectAssetParameterFields,
    projectAssetSource,
} from '../../../app/src/streaming/project-assets.js';

createNodeRegistry();
test('lazy face/body descriptors resolve selected bytes and companion attachments before rendering or packet emission', async () => {
    const archive = await readArchive(
        new Blob([await readFile('examples/projects/face-body-starter/face-body-starter.zip')]),
    );
    const [project] = JSON.parse(await archive.get('projects.json').text());
    const datasetId = 'face-body-resources';
    const base = `projects/${project.id}/lyrelabs/datasets/${datasetId}/`;
    const bytes = [];
    const opened = await openDatasetPackage(async (path) => {
        const blob = archive.get(`${base}${path}`);
        if (!blob) throw Error(`Missing fixture part: ${path}`);
        return blob;
    });
    const signal = new AbortController().signal;
    setProjectScope(project.id);
    try {
        mountDataset(
            {
                describe: () => ({ config: opened.config, count: opened.records.count }),
                async openLazy(check) {
                    check();
                    return opened.engine;
                },
                async getAsset(hash) {
                    bytes.push(hash);
                    return archive.get(`${base}assets/${hash}`);
                },
                async putAsset() {
                    throw Error('Read-only test fixture');
                },
            },
            'fixture',
        );
        const descriptor = async (recordId) => {
            const { value: row } = await opened.records.lookup(recordId, signal);
            const asset = row.assets[0];
            return {
                id: `asset.${recordId}`,
                automatic: false,
                asset: { ...asset, blob: new Blob() },
                linked: { datasetId, recordId, projectId: project.id, index: 0, hash: asset.hash },
            };
        };
        const head = await descriptor('head');
        const body = await descriptor('body');
        assert.equal(bytes.length, 0, 'Discovery must not read binary resources');
        await assert.rejects(async () => JSON.parse(await head.asset.blob.text()), SyntaxError);
        const preparedHead = await prepareProjectLiveAsset(head, signal);
        assert.equal(await hashBlob(preparedHead.asset.blob), head.linked.hash);
        assert.equal(preparedHead.linked, undefined);
        assert.equal(preparedHead.automatic, false);
        assert.equal(bytes.length, 1, 'Preparing the head must not read the body');
        assert.equal(typeof JSON.parse(await preparedHead.asset.blob.text()).modelUrl, 'string');
        const preparedBody = await prepareProjectLiveAsset(body, signal);
        const manifest = JSON.parse(await preparedBody.asset.blob.text());
        for (const attachment of [manifest.glb, manifest.kinematics]) {
            const file = preparedBody.asset.attachments.find(
                (asset) => asset.name === attachment.path,
            );
            assert(file, `Missing ${attachment.path}`);
            assert.equal(await hashBlob(file.blob), attachment.sha256);
        }
        const fields = await projectAssetParameterFields(body, signal);
        assert.equal(fields.length, 204);
        assert.equal(fields[0].key, 'pose.0');
        const packets = [];
        const stop = await projectAssetSource(preparedBody).start(
            { now: () => 0, emit: (packet) => packets.push(packet) },
            signal,
        );
        stop();
        assert.equal(packets[0].asset, preparedBody.asset);
        const cancelled = new AbortController();
        cancelled.abort();
        const before = bytes.length;
        await assert.rejects(prepareProjectLiveAsset(head, cancelled.signal), /abort/i);
        assert.equal(bytes.length, before);
        await assert.rejects(
            prepareProjectLiveAsset(
                { ...head, linked: { ...head.linked, hash: '0'.repeat(64) } },
                signal,
            ),
            /changed/,
        );
        assert.equal(bytes.length, before);
        setProjectScope(null);
        await assert.rejects(prepareProjectLiveAsset(head, signal), /project or account changed/i);
    } finally {
        clearRemoteDatasetMounts();
        setProjectScope(null);
    }
});
