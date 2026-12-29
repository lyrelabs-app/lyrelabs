// tests/integration/models/shared-published-library.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { modelStarter } from '../../../app/src/models/starters.js';
import { publishedModels } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/registry.js';
import {
    isSharedAttentionModelId,
    nativePublishedEntry,
    savePublishedAttentionModel,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/shared-models.js';
import {
    modelChoices,
    modelRows,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/model-state.js';

test('native attention consumers project exact common published models with the same graph handle', async () => {
    for (const published of publishedModels) {
        const definition = modelStarter(published.id),
            graph = new Blob(['fixture only']);
        const entry = nativePublishedEntry({ definition, graph });
        assert.equal(entry.graph, graph);
        assert.equal(entry.sha256, published.sha256);
        assert.deepEqual(entry.spec, published.spec);
        assert.ok(isSharedAttentionModelId(entry.id));
        assert.ok(
            modelChoices([entry]).some(
                (choice) => choice.value === entry.id && choice.label.includes('Shared library'),
            ),
        );
        assert.match(modelRows([entry], [])[0].description, /Shared library/);
        assert.equal(
            nativePublishedEntry({ definition: { ...definition, version: 2 }, graph }),
            undefined,
        );
        assert.equal(
            nativePublishedEntry({
                definition: { ...definition, graphHash: '0'.repeat(64) },
                graph,
            }),
            undefined,
        );
        assert.equal(nativePublishedEntry({ definition }), undefined);
        await assert.rejects(
            savePublishedAttentionModel(entry, 'user:wrong-account'),
            /account changed/,
        );
        await assert.rejects(savePublishedAttentionModel(entry, 'demo'), /checksum mismatch/);
    }
    assert.equal(
        nativePublishedEntry({
            definition: modelStarter('yolox-nano'),
            graph: new Blob(['fixture']),
        }),
        undefined,
    );
});
