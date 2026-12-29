// tests/examples/platform/resource-preparation.test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { parseResourceManifest } from '../../../app/src/data/resource-manifest.js';
import {
    flowBindingsReady,
    flowResourceRequirements,
    prepareFlowBindings,
    resolveFlowServices,
} from '../../../app/src/execution/flow-bindings.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';
import { downloadResource } from '../../../app/src/storage/download-resource.js';
import { parseExplorerPreferences } from '../../../app/src/viewers/preferences.js';
import { projectDatasets } from '../../helpers/schema-fixtures.mjs';

const signal = () => new AbortController().signal;
const hash = (algorithm, text) => createHash(algorithm).update(text).digest('hex');
const url = 'https://example.invalid/model.onnx';
test('downloads check sizes and both checksum formats', async () => {
    const data = 'abc',
        fetcher = async () => new Response(data);
    const source = { url, sha256: hash('sha256', data), gitBlobSha: hash('sha1', 'blob 3\0abc') };
    assert.equal(
        await (await downloadResource(source, 3, signal(), undefined, fetcher)).text(),
        data,
    );
    await assert.rejects(
        downloadResource({ ...source, sha256: '0'.repeat(64) }, 3, signal(), undefined, fetcher),
        /SHA-256/,
    );
    await assert.rejects(downloadResource(source, 2, signal(), undefined, fetcher), /size limit/);
    await assert.rejects(
        downloadResource({ url: 'http://example.invalid' }, 3, signal(), undefined, fetcher),
        /Invalid/,
    );
});
test('portable asset manifests reject traversal and duplicate names', () => {
    const primary = { name: 'model.urdf', mime: 'text/xml', url };
    const manifest = { schemaVersion: 1, primary, attachments: [] };
    assert.deepEqual(parseResourceManifest(JSON.stringify(manifest)), manifest);
    assert.throws(
        () => parseResourceManifest(JSON.stringify({ ...manifest, attachments: [primary] })),
        /Duplicate/,
    );
    assert.throws(
        () =>
            parseResourceManifest(
                JSON.stringify({ ...manifest, primary: { ...primary, name: '../model.urdf' } }),
            ),
        /Invalid/,
    );
});
test('Run downloads a missing model but respects an explicit file', async (t) => {
    const flow = {
        nodes: [
            {
                type: 'model.onnx',
                version: 1,
                id: 'model',
                settings: {
                    slot: 'weights',
                    'graph-url': url,
                    'graph-sha256': hash('sha256', 'abc'),
                },
            },
        ],
    };
    const files = new Map(),
        ids = new Map();
    const fetcher = globalThis.fetch;
    let count = 0;
    globalThis.fetch = async () => {
        count++;
        return new Response('abc');
    };
    t.after(() => {
        globalThis.fetch = fetcher;
    });
    assert.equal(flowBindingsReady(flow, files, ids, []), true);
    const result = await prepareFlowBindings(flow, files, ids, [], signal());
    assert.equal(await result.graphs.get('weights').text(), 'abc');
    const local = new Blob(['local']);
    assert.equal(
        (
            await prepareFlowBindings(flow, new Map([['weights', local]]), ids, [], signal())
        ).graphs.get('weights'),
        local,
    );
    assert.equal(count, 1);
});
test('service discovery resolves an unambiguous match, not an arbitrary one', () => {
    const flow = builtinWorkflow('document-ocr-chelys').flows[0];
    const { slot, protocol, providers } = flowResourceRequirements(flow)[0];
    const a = { id: 'a', name: 'A', protocol, providers },
        b = { ...a, id: 'b' };
    assert.equal(resolveFlowServices(flow, new Map(), [a]).get(slot)?.id, 'a');
    assert.throws(() => resolveFlowServices(flow, new Map(), [a, b]), /Select/);
    assert.equal(resolveFlowServices(flow, new Map([[slot, 'b']]), [a, b]).get(slot)?.id, 'b');
});
test('both templates contain portable view bindings and dependency declarations', async () => {
    for (const name of ['face-body-starter', 'athlete-starter']) {
        const files = await readArchive(
            new Blob([await readFile(`examples/projects/${name}/${name}.zip`)]),
        );
        const [p] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
        const base = `projects/${p.id}/lyrelabs/`;
        const lab = await readLaboratoryArchive(files, p.id);
        const prefs = parseExplorerPreferences(
            JSON.parse(await files.get(`${base}explorer.json`).text()),
        );
        assert.equal(prefs.liveViews.length, name === 'face-body-starter' ? 4 : 3);
        assert.equal(prefs.liveProcessors.length, 1);
        const assets = (await projectDatasets(files, base)).flatMap((d) =>
            d.records.flatMap((r) => r.assets),
        );
        if (name === 'face-body-starter') {
            const onnx = lab.workflow.flows[0].nodes.find((n) => n.type === 'model.onnx');
            assert.match(onnx.settings['graph-sha256'], /^[a-f0-9]{64}$/);
            assert.match(onnx.settings['graph-url'], /^https:/);
        } else {
            const { readProjectFileArchive } = await import(
                '../../../app/src/projects/project-file-archive.js'
            );
            const { projectTree } = await import('../../../app/src/projects/project-files.js');
            const histories = await readProjectFileArchive(files, `${base}file-projects/`);
            assert.equal(assets.length, 0);
            const allegro = histories.find((h) => h.head.id === 'allegro-model');
            const manifest = parseResourceManifest(
                await projectTree(allegro.snapshots[0])
                    .files.get('Allegro-right.resource.json')
                    .text(),
            );
            assert.equal(manifest.attachments.length, 12);
            assert.ok(manifest.attachments.every((a) => a.gitBlobSha));
        }
    }
});
