// tests/integration/platform/recipe-execution-convergence.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bundledNodeRegistrars } from '../../../app/src/catalogue/generated/bundled-nodes.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { createViewerRegistry } from '../../../app/src/viewers/catalogue.js';

test('recipe-owned executable nodes register once with exact declared identities', () => {
    const registry = createNodeRegistry();
    const declared = bundledNodeRegistrars.flatMap((r) => r.declared);
    assert.equal(declared.length, new Set(declared).size);
    const definitions = registry.list();
    assert.equal(new Set(definitions.map((n) => `${n.id}@${n.version}`)).size, definitions.length);
    assert.deepEqual([...new Set(definitions.map((n) => n.id))].sort(), declared.sort());
    assert(
        bundledNodeRegistrars
            .find((r) => r.recipeId === 'lyrelabs.vision-evaluation')
            .declared.includes('evaluation.detection'),
    );
    assert(
        bundledNodeRegistrars
            .find((r) => r.recipeId === 'task.sequence')
            .declared.includes('genomics.length'),
    );
    assert(
        bundledNodeRegistrars.findIndex((r) => r.recipeId === 'lyrelabs.flow-core') <
            bundledNodeRegistrars.findIndex((r) => r.recipeId === 'lyrelabs.execution-nodes'),
    );
});

test('generated scientific reader registry discovers domain readers without central viewer imports', () => {
    const registry = createViewerRegistry();
    assert.equal(new Set(registry.list().map((r) => r.id)).size, registry.list().length);
    for (const id of ['tabular', 'signals', 'trajectory', 'fasta', 'fits', 'plotly'])
        assert(registry.list().some((r) => r.id === id));
    const sample = { name: 'sequence.fasta', mime: 'text/plain', blob: new Blob(['>test\nACGT']) };
    assert(registry.forSample(sample).some((r) => /fasta/.test(r.id)));
});
