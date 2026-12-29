// tests/examples/viewers/spatial-studies.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { VIEWER_FIELD, validateGeometry } from '../../../app/src/annotations/document.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import {
    evaluateCompletion,
    parseCompletionPolicy,
} from '../../../app/src/datasets/completion-policy.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import { projectTree } from '../../../app/src/projects/project-files.js';
import {
    decodeGaussians,
    gaussianDepthOrder,
    maxGaussianSplats,
} from '../../../app/src/recipes/packages/lyrelabs.mesh-viewport/gaussian-data.js';
import { automaticViewport } from '../../../app/src/viewers/viewport.js';
import { applyViewportEdit } from '../../../app/src/viewers/viewport-editing.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

async function example(id) {
    const files = await readArchive(
        new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text());
    const root = `projects/${project.id}/lyrelabs/`;
    const [data] = await projectDatasets(files, root);
    const meta = data.records[0].assets[0];
    const source = { ...meta, blob: projectAsset(files, root, meta.hash) };
    const lab = await readLaboratoryArchive(files, project.id);
    const [history] = await readProjectFileArchive(files, `${root}file-projects/`);
    const tree = projectTree(
        history.snapshots.find((s) => s.revision === history.head.revision),
    ).files;
    return { data, source, lab, tree };
}
function fixture() {
    const raw = new ArrayBuffer(96),
        view = new DataView(raw);
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            view.setFloat32(i * 32 + j * 4, [3, -1, 1][i] + j, true);
            view.setFloat32(i * 32 + 12 + j * 4, 0.1 + j * 0.02, true);
        }
        new Uint8Array(raw).set([255, 0, 128, 220, 255, 128, 128, 128], i * 32 + 24);
    }
    return raw;
}
test('32-byte Gaussian decoding preserves color, finite ellipsoid scale and normalized quaternion', () => {
    const raw = fixture(),
        data = decodeGaussians(raw);
    assert.deepEqual([...data.centers], [3, 4, 5, -1, 0, 1, 1, 2, 3]);
    assert.deepEqual([...data.colors.slice(0, 4)], [255, 0, 128, 220]);
    assert.deepEqual([...data.rotations.slice(0, 4)], [0, 0, 0, 1]);
    assert.throws(() => decodeGaussians(new ArrayBuffer(31)), /Invalid or oversized/);
    assert.throws(
        () => decodeGaussians(new ArrayBuffer((maxGaussianSplats + 1) * 32)),
        /oversized/,
    );
    new DataView(raw).setFloat32(12, 0, true);
    assert.throws(() => decodeGaussians(raw), /position or scale/);
    const bad = fixture();
    new Uint8Array(bad).fill(128, 28, 32);
    assert.throws(() => decodeGaussians(bad), /rotation/);
});
test('Gaussian order is far-to-near, reverses with camera direction and reuses caller buffers', () => {
    const { centers } = decodeGaussians(fixture());
    const order = new Uint32Array(3),
        depth = new Float64Array(3);
    gaussianDepthOrder(centers, [0, 0, 1], order, depth);
    assert.deepEqual([...order], [1, 2, 0]);
    gaussianDepthOrder(centers, [0, 0, -1], order, depth);
    assert.deepEqual([...order], [0, 2, 1]);
    gaussianDepthOrder(centers, [0, 0, 0], order, depth);
    assert.deepEqual([...order], [0, 1, 2]);
    assert.throws(() => gaussianDepthOrder(centers, [NaN, 0, 0], order, depth), /Invalid/);
});
test('measured stereo Gaussian project retains source evidence and uses native mesh viewport', async () => {
    const { data, source, tree } = await example('gaussian-stereo-starter');
    const gaussians = decodeGaussians(await source.blob.arrayBuffer());
    assert.equal(gaussians.centers.length / 3, 85868);
    assert.equal(data.records[0].fields.splats, 85868);
    assert.equal(automaticViewport(source).id, 'spatial.mesh');
    assert.equal(await hashBlob(source.blob), source.hash);
    assert.equal(await hashBlob(tree.get('motorcycle.splat')), source.hash);
    for (const name of ['motorcycle_left.png', 'motorcycle_disp.npz'])
        assert.equal(
            await hashBlob(tree.get(name)),
            await hashBlob(
                new Blob([await readFile(`examples/sources/scientific/stereo/${name}`)]),
            ),
        );
    assert.match(await tree.get('README.md').text(), /not trained/);
});
test('articulated example is a valid content-addressed GLB with embedded material maps and 3 real joint clips', async () => {
    const { source, data, tree, lab } = await example('articulated-mesh-starter');
    assert.equal(automaticViewport(source).id, 'spatial.mesh');
    const buffer = await source.blob.arrayBuffer(),
        view = new DataView(buffer);
    assert.equal(view.getUint32(0, true), 0x46546c67);
    assert.equal(view.getUint32(4, true), 2);
    assert.equal(view.getUint32(8, true), buffer.byteLength);
    const length = view.getUint32(12, true),
        gltf = JSON.parse(new TextDecoder().decode(buffer.slice(20, 20 + length)));
    const binStart = 28 + length;
    assert.equal(view.getUint32(24 + length, true), 0x004e4942);
    assert.equal(gltf.nodes.filter((n) => n.mesh !== undefined).length, 84);
    assert.equal(gltf.materials.length, 7);
    assert.equal(gltf.images.length, 21);
    assert.deepEqual(
        gltf.animations.map((a) => a.name),
        ['Arm inspection cycle', 'Sensor scan', 'Wheel rotation'],
    );
    for (const image of gltf.images) {
        const bv = gltf.bufferViews[image.bufferView];
        assert.deepEqual(
            [...new Uint8Array(buffer, binStart + bv.byteOffset, 8)],
            [137, 80, 78, 71, 13, 10, 26, 10],
        );
        assert(bv.byteOffset + bv.byteLength <= gltf.buffers[0].byteLength);
    }
    for (const material of gltf.materials) {
        assert.ok(material.pbrMetallicRoughness.baseColorTexture);
        assert.ok(material.pbrMetallicRoughness.metallicRoughnessTexture);
        assert.ok(material.normalTexture);
        assert.ok(material.occlusionTexture);
    }
    for (const animation of gltf.animations)
        for (const channel of animation.channels) {
            assert.equal(channel.target.path, 'rotation');
            assert(gltf.nodes[channel.target.node].children.length);
            const sampler = animation.samplers[channel.sampler];
            assert.equal(gltf.accessors[sampler.input].count, gltf.accessors[sampler.output].count);
        }
    assert.equal(await hashBlob(tree.get('survey-rover.glb')), source.hash);
    assert.deepEqual(lab.viewerProfile.tools, ['spatial-point', 'note']);
    assert.equal(data.config.settings.completionPolicy.profiles[0].criteria.length, 3);
});
test('one public Stroop entry preserves the retired regression fixture and both new examples', async () => {
    const catalogue = JSON.parse(await readFile('examples/projects/index.json', 'utf8')).templates;
    assert.equal(catalogue.filter((e) => e.id.includes('stroop')).length, 1);
    assert(
        catalogue.some(
            (e) => e.id === 'psychopy-stroop-data-starter' && e.name.includes('PsychoPy'),
        ),
    );
    assert(catalogue.some((e) => e.id === 'gaussian-stereo-starter'));
    assert(catalogue.some((e) => e.id === 'articulated-mesh-starter'));
    assert.ok((await readFile('tests/fixtures/legacy-stroop-experiment.zip')).length > 0);
});
test('mesh-local geometry fits existing source-scoped annotation contract', async () => {
    const { source, data } = await example('articulated-mesh-starter');
    const geometry = {
        type: 'spatial-point',
        frame: 'mesh-local:0/1/2',
        units: 'model units',
        vertices: [[0.3, 0.2, -0.4]],
    };
    validateGeometry(geometry);
    const descriptor = automaticViewport(source);
    assert(descriptor.acceptsAnnotation({ geometry }));
    assert(!descriptor.acceptsAnnotation({ geometry: { ...geometry, frame: 'unrelated' } }));
    const edited = applyViewportEdit(source, source, source.hash, [], {
        type: 'add',
        draft: { geometry, label: 'Camera surface', entity: geometry.frame },
    });
    assert.equal(edited[0].assetHash, source.hash);
    const record = data.records[0],
        policy = parseCompletionPolicy(data.config.settings.completionPolicy);
    assert.equal(evaluateCompletion(record, policy).complete, 0);
    const reviewed = {
        ...record,
        fields: { ...record.fields, [VIEWER_FIELD]: { version: 1, items: edited } },
    };
    assert.equal(evaluateCompletion(reviewed, policy).complete, 1);
    assert.equal(
        evaluateCompletion(
            {
                ...reviewed,
                fields: { ...reviewed.fields, materialsReviewed: true, motionReviewed: true },
            },
            policy,
        ).complete,
        3,
    );
});
