// tests/integration/workspace/imported-model-library.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { flowInputs } from '../../../app/src/flows/inputs.js';
import { eligibleSourceFlow } from '../../../app/src/flows/source-run.js';
import { verifySavedGraph } from '../../../app/src/models/binding.js';
import { compatibleModel, modelKey, parseModel } from '../../../app/src/models/definition.js';
import { runSavedModel } from '../../../app/src/models/run.js';
import { defaultSpec } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/model-spec.js';
import {
    importedEntry,
    importedModel,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/imported-model.js';
import {
    prepareModel,
    verifyModel,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/model-library.js';
import {
    nativeModelEntry,
    saveAttentionModel,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/shared-models.js';
import { defaultLayoutSpec } from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/layout-input.js';
import { savedModelProcessor } from '../../../app/src/streaming/saved-model.js';
import { modelInputMode } from '../../../app/src/viewers/frame-input.js';

const registry = createNodeRegistry();
const visual = { ...defaultSpec, name: 'Custom', width: 8, height: 8, resize: 'stretch' };
const next = { ...visual, kind: 'next-fixation', historyInput: 'history', historyLength: 3 };
const temporal = {
    ...next,
    clipFrames: 2,
    clipFps: 10,
    audioInput: 'audio',
    audioSamples: 128,
    audioRate: 8000,
};
const graph = new Blob(['custom weights']);
const sample = { name: 'sample.png', mime: 'image/png', blob: new Blob(['image']) };
const video = { name: 'sample.webm', mime: 'video/webm', blob: new Blob(['video']) };

test('custom static, fixation, scanpath and layout imports are valid common model definitions with lossless native projection', async () => {
    for (const spec of [visual, next, { ...visual, kind: 'scanpath' }, defaultLayoutSpec]) {
        const { entry } = await prepareModel(graph, spec);
        const saved = importedModel(entry);
        assert.equal(saved.graph, graph);
        assert.deepEqual(parseModel(JSON.stringify(saved.definition), registry), saved.definition);
        assert.ok(eligibleSourceFlow(saved.definition.flow, registry));
        assert.equal(modelInputMode(saved.definition, sample), 'asset');
        const projected = nativeModelEntry(saved);
        assert.equal(projected.id, `recipe-model:${modelKey(saved.definition)}`);
        assert.deepEqual(projected.spec, spec);
        assert.equal(projected.createdAt, entry.createdAt);
        assert.equal(projected.graph, graph);
        assert.equal(await verifySavedGraph(saved), graph);
        assert.deepEqual(await verifyModel(projected), await graph.arrayBuffer());
        const changed = structuredClone(saved.definition);
        changed.flow.name = 'Changed graph';
        assert.equal(importedEntry({ ...saved, definition: changed }), undefined);
        const tampered = { ...saved, graph: new Blob(['tampered data!']) };
        await assert.rejects(verifySavedGraph(tampered), /checksum/);
    }
});

test('temporal imports retain an explicit host input and cannot run as static or live sample jobs', async () => {
    const { entry } = await prepareModel(graph, temporal),
        saved = importedModel(entry);
    assert.deepEqual(saved.definition.formats, []);
    assert.deepEqual(flowInputs(saved.definition.flow, registry), ['visual-frame']);
    assert.ok(!eligibleSourceFlow(saved.definition.flow, registry));
    assert.deepEqual(nativeModelEntry(saved).spec, temporal);
    assert.ok(!compatibleModel(saved.definition, sample));
    assert.equal(modelInputMode(saved.definition, video, { source: video }), undefined);
    assert.throws(
        () =>
            savedModelProcessor(saved, registry, () => {
                throw Error('Must not allocate runtime');
            }),
        /specialized execution host/,
    );
    await assert.rejects(
        runSavedModel(saved, sample, registry, {}, new AbortController().signal),
        /incompatible/,
    );
    assert.equal(await verifySavedGraph(saved), graph);
    assert.throws(
        () => parseModel(JSON.stringify({ ...saved.definition, formats: ['image'] }), registry),
        /input contract/,
    );
    const staticModel = importedModel((await prepareModel(graph, visual)).entry);
    assert.throws(
        () => parseModel(JSON.stringify({ ...staticModel.definition, formats: [] }), registry),
        /input contract/,
    );
});

test('shared import refuses a changed account and verifies bytes before touching storage', async () => {
    const { entry } = await prepareModel(graph, visual);
    await assert.rejects(saveAttentionModel(entry, 'user:wrong'), /account changed/);
    await assert.rejects(
        saveAttentionModel({ ...entry, sha256: '0'.repeat(64) }, 'demo'),
        /checksum mismatch/,
    );
});
