// tests/examples/flows/live-branches.test.mjs
import assert from 'node:assert/strict';
import { openAsBlob, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { decodeYolox, yoloxMapping, yoloxTensor } from '../../../app/src/domains/vision/yolox.js';
import { isTensorMap } from '../../../app/src/execution/tensors.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import {
    indexProjectTemplates,
    loadProjectCatalogues,
    parseProjectCatalogue,
} from '../../../app/src/projects/template-catalogue.js';
import { LivePipeline, previewSelections } from '../../../app/src/streaming/runtime.js';
import { independentPreviewFlows, workflowProcessor } from '../../../app/src/streaming/workflow.js';

const wait = async (p) => {
    for (let i = 0; i < 300; i++) {
        if (p()) return;
        await new Promise((r) => setTimeout(r, 5));
    }
    assert.fail('Timed out waiting for result');
};
const node = (id, type, settings = {}) => ({ id, type, settings, version: 1, x: 0, y: 0 });
function fixture() {
    const registry = createNodeRegistry();
    let release,
        entered = false;
    const gate = new Promise((r) => {
        release = r;
    });
    for (const kind of ['fast', 'slow'])
        registry.register({
            id: `test.${kind}`,
            name: kind,
            category: 'Test',
            version: 1,
            defaults: {},
            validateSettings: () => true,
            inputs: [{ id: 'image', type: 'asset' }],
            outputs: [{ id: 'value', type: 'number' }],
            async execute() {
                if (kind === 'slow') {
                    entered = true;
                    await gate;
                }
                return { value: { type: 'number', value: 1 } };
            },
        });
    const flow = {
        schemaVersion: 1,
        id: 'branches',
        name: 'Branches',
        nodes: [
            node('a', 'input.bound-frame', {
                slot: 'camera',
                'live-independent': true,
                'live-interval-ms': 50,
            }),
            node('b', 'input.bound-frame', {
                slot: 'camera',
                'live-independent': true,
                'live-interval-ms': 200,
            }),
            node('fast', 'test.fast'),
            node('slow', 'test.slow'),
        ],
        edges: [
            { id: 'a-fast', from: 'a', out: 'asset', to: 'fast', in: 'image' },
            { id: 'b-slow', from: 'b', out: 'asset', to: 'slow', in: 'image' },
        ],
        outputRoutes: [
            { node: 'fast', port: 'value', slot: 'camera' },
            { node: 'slow', port: 'value', slot: 'camera' },
        ],
    };
    const definition = workflowProcessor(flow, registry, ['image']);
    return {
        flow,
        registry,
        definition,
        release,
        entered: () => entered,
        selection: {
            definition,
            intervalMs: definition.defaultIntervalMs,
            bindings: { camera: 'camera.frames' },
        },
    };
}
for (const recording of [false, true])
    test(`Independent branch scheduling retains Flow identity (${recording ? 'recording' : 'preview'})`, async () => {
        const f = fixture(),
            rows = [],
            errors = [],
            persisted = [];
        const pipeline = new LivePipeline(
            [f.selection],
            (r) => rows.push(r),
            (_id, e) => errors.push(e),
            recording
                ? async (r) => {
                      persisted.push(...r);
                      return true;
                  }
                : undefined,
        );
        const packet = (i) => ({
            sourceId: 'camera.frames',
            sequence: i,
            timeMs: 100 + 50 * i,
            asset: {
                name: 'frame.jpg',
                mime: 'image/jpeg',
                blob: new Blob([`frame${i}`], { type: 'image/jpeg' }),
            },
        });
        try {
            assert.deepEqual(
                previewSelections([f.selection]).map((s) => s.intervalMs),
                [50, 200],
            );
            await pipeline.initialize();
            pipeline.offer(packet(0));
            await wait(f.entered);
            if (recording) assert.equal(rows.length, 0);
            else {
                await wait(() => rows.length === 1);
                for (let i = 1; i < 4; i++) {
                    pipeline.offer(packet(i));
                    await wait(() => rows.length === i + 1);
                }
                assert(
                    rows.every(
                        (r) => r.output === 'fast.value' && r.processorId === f.definition.id,
                    ),
                );
            }
            f.release();
            await wait(() => rows.some((r) => r.output === 'slow.value'));
            assert.deepEqual(errors, []);
            if (recording) {
                assert.equal(rows.length, 2);
                assert.equal(persisted.length, 2);
            }
        } finally {
            f.release();
            pipeline.stop();
        }
    });
test('Independent preview is explicit, preserves existing Flow IDs, and excludes joined or unopted components', async () => {
    const f = fixture();
    assert.equal(independentPreviewFlows(f.flow, f.registry).length, 2);
    f.flow.nodes[1].settings['live-independent'] = false;
    assert.equal(independentPreviewFlows(f.flow, f.registry).length, 0);
    f.release();
    const files = await readArchive(
        await openAsBlob('examples/projects/face-body-starter/face-body-starter.zip'),
    );
    const [p] = JSON.parse(await files.get('projects.json').text());
    const lab = await readLaboratoryArchive(files, p.id);
    const registry = createNodeRegistry();
    const flow = lab.workflow.flows[0],
        parts = independentPreviewFlows(flow, registry);
    assert.equal(parts.length, 2);
    assert.deepEqual(
        parts.map(
            (p) =>
                p.nodes.filter((n) => n.type === 'input.bound-frame')[0].settings[
                    'live-interval-ms'
                ],
        ),
        [50, 100],
    );
    assert.equal(
        parts.flatMap((p) => p.nodes).filter((n) => n.type === 'vision.mediapipe-face').length,
        1,
    );
    assert.equal(parts.flatMap((p) => p.nodes).filter((n) => n.type === 'model.onnx').length, 1);
});
test('Catalogue search covers every page and combines execution, field and token filters', () => {
    const catalogue = parseProjectCatalogue(
        JSON.parse(readFileSync('examples/projects/index.json', 'utf8')),
        'https://example.org/projects/index.json',
    );
    const search = indexProjectTemplates(catalogue);
    assert.equal(search('').length, catalogue.length);
    assert.ok(catalogue.length >= 61);
    const last = catalogue.at(-1);
    assert(search(last.id).some((e) => e.id === last.id));
    assert(search('  LIVE   TRANSCRIPTION ').some((e) => e.id === 'live-speech-transcription'));
    const both = catalogue.find((e) => e.execution === 'both');
    assert(search(both.id, '', 'browser').includes(both));
    assert(search(both.id, '', 'chelys').includes(both));
    assert(search('', 'Robotics').every((e) => e.category === 'Robotics'));
});
test('Catalogue byte limit is enforced before oversized responses are parsed', async () => {
    const result = await loadProjectCatalogues(
        ['https://example.org/catalogue'],
        new AbortController().signal,
        async () => new Response(' '.repeat(2_000_001)),
    );
    assert.equal(result.entries.length, 0);
    assert.match(result.errors[0], /size limit/);
});
test('Configurable YOLOX dimensions preserve 416 compatibility and accept 640 inputs as typed tensors', () => {
    const tensor = yoloxTensor(new Uint8ClampedArray(640 * 640 * 4), 640);
    assert.deepEqual(tensor.shape, [1, 3, 640, 640]);
    assert(isTensorMap({ images: tensor }));
    assert.deepEqual(
        decodeYolox(
            { dtype: 'float32', shape: [1, 8400, 85], data: new Float32Array(8400 * 85) },
            yoloxMapping(640, 480, 640),
        ),
        [],
    );
    assert.throws(
        () =>
            decodeYolox(
                { dtype: 'float32', shape: [1, 3549, 85], data: new Float32Array(3549 * 85) },
                yoloxMapping(640, 480, 640),
            ),
        /Invalid YOLOX/,
    );
});
test('LiveCapture has no deadline-to-failure conversion for slow inference', () => {
    const source = readFileSync('src/components/viewer/LiveCapture.tsx', 'utf8');
    assert(!source.includes('outputDeadlinePassed'));
    assert(!source.includes('No output received'));
});
