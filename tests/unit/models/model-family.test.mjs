// tests/unit/models/model-family.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeMask } from '../../../app/src/annotations/mask.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import { workflowCollections } from '../../../app/src/flows/library.js';
import { matchesModelFlow } from '../../../app/src/models/binding.js';
import {
    discoveryTasks,
    modelFamilies,
    starterWorkflow,
} from '../../../app/src/models/catalogue-presentation.js';
import { modelStarters } from '../../../app/src/models/starters.js';

const registry = createNodeRegistry();
const tasks = { enabled: ['affect'], custom: [], additions: {} };
test('model families retain separate pinned variant identities', () => {
    const families = modelFamilies(modelStarters);
    assert.equal(families.find((f) => f.id === 'ueyes-msinet').variants.length, 4);
    assert.equal(families.find((f) => f.id === 'yolox').variants.length, 3);
    assert.equal(families.find((f) => f.id === 'mobilenet-v2').variants.length, 2);
    for (const m of modelStarters.filter((m) => m.download)) {
        const flow = starterWorkflow(m).flows[0];
        assert.deepEqual(validateGraph(flow, registry).missingInputs, [], m.name);
        const graph = flow.nodes.find((n) => n.type === 'model.onnx');
        if (graph) {
            assert.equal(graph.settings['graph-sha256'], m.download.sha256);
            assert(matchesModelFlow({ definition: m.create() }, flow, graph.settings.slot));
        }
    }
});
test('related-field discovery expands browse scope without changing project configuration', () => {
    const copy = JSON.stringify(tasks),
        scoped = discoveryTasks(tasks, 'related');
    assert.equal(JSON.stringify(tasks), copy);
    assert(workflowCollections(scoped).some((c) => c.name.toLowerCase().includes('landmark')));
    assert(workflowCollections(scoped).length > workflowCollections(tasks).length);
});
test('class mask chooses argmax across channels and rejects unknown class', async () => {
    const node = registry.get('viewer.decode-class-mask', 1),
        signal = new AbortController().signal;
    const inputs = {
        asset: {
            type: 'asset',
            value: {
                name: 'a.png',
                mime: 'image/png',
                blob: new Blob(['image'], { type: 'image/png' }),
            },
        },
        tensors: {
            type: 'tensor.map',
            value: {
                out: {
                    dtype: 'float32',
                    shape: [1, 3, 2, 2],
                    data: [3, 0, 0, 3, 0, 3, 0, 0, 0, 0, 3, 0],
                },
            },
        },
    };
    const out = await node.execute(
        inputs,
        { name: 'out', 'class-id': 1, label: 'Class' },
        signal,
        {},
    );
    assert.deepEqual([...decodeMask(out.annotations.value.annotations[0].geometry)], [0, 1, 0, 0]);
    await assert.rejects(
        node.execute(inputs, { name: 'out', 'class-id': 3, label: 'Class' }, signal, {}),
        /Class index/,
    );
});
