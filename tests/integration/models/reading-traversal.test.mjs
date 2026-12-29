// tests/integration/models/reading-traversal.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { documentTextAttachment } from '../../../app/src/document/text-artifact.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { StatefulFlow } from '../../../app/src/flows/stateful.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';
import { predictionLayers } from '../../../app/src/viewers/predictions.js';

const source = {
    name: 'text.png',
    mime: 'image/png',
    blob: new Blob(['page'], { type: 'image/png' }),
};
const regions = [
    { id: 'a', text: 'First', x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
    { id: 'b', text: 'Second', x: 0.2, y: 0.3, w: 0.3, h: 0.1 },
];
const signal = () => new AbortController().signal;

test('recipe-owned heuristic reading steps work with generic feedback, geometry and source change', async () => {
    const flow = builtinWorkflow('document-embedded-text').flows.find(
        (f) => f.id === 'document-embedded-reading-order-step',
    );
    const registry = createNodeRegistry(),
        state = new StatefulFlow(flow, registry);
    const sample = {
        ...source,
        attachments: [await documentTextAttachment(source, regions, 'provided')],
    };
    const context = { inputs: { sample: { type: 'asset', value: sample } } };
    const first = await state.prepare(context, signal());
    const out = first.run.outputs.get('reading');
    assert.equal(out.decision.value, 0);
    const annotations = out.annotations.value.annotations;
    assert.equal(annotations[0].entity, 'a');
    assert.equal(annotations[1].label, 'First');
    assert.deepEqual(
        annotations.map((a) => a.geometry.type),
        ['point', 'box'],
    );
    assert.equal(
        predictionLayers(first.run, flow.name, sample, await hashBlob(source.blob)).flatMap(
            (l) => l.annotations,
        ).length,
        2,
    );
    first.discard();
    const retry = await state.prepare(context, signal());
    assert.equal(retry.run.outputs.get('reading').annotations.value.annotations[0].entity, 'a');
    retry.commit();
    const next = await state.prepare(context, signal());
    assert.equal(next.run.outputs.get('reading').annotations.value.annotations[0].entity, 'b');
    assert.equal(next.run.outputs.get('reading').decision.value, 1);
    next.commit();
    const restarted = await state.prepare(context, signal());
    assert.equal(restarted.run.outputs.get('reading').annotations.value.annotations[0].entity, 'a');
    restarted.commit();
    const changed = {
        ...source,
        attachments: [await documentTextAttachment(source, [regions[1]], 'provided')],
    };
    const replacement = await state.prepare(
        { inputs: { sample: { type: 'asset', value: changed } } },
        signal(),
    );
    assert.equal(
        replacement.run.outputs.get('reading').annotations.value.annotations[0].entity,
        'b',
    );
    assert.equal(replacement.run.outputs.get('reading').decision.value, 1);
    replacement.commit();
    state.dispose();
});
