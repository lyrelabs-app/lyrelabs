// tests/integration/models/affect-catalogue.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { isGraphFigure } from '../../../app/src/domains/graphs/figure.js';
import { AffectAccumulator } from '../../../app/src/domains/vision/affect.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import { parseModel } from '../../../app/src/models/definition.js';
import { modelStarters, projectModelStarters } from '../../../app/src/models/starters.js';

test('affect starter is downloadable and discoverable within its task', () => {
    const registry = createNodeRegistry();
    const starter = modelStarters.find((s) => s.id === 'hsemotion-affect');
    assert.ok(starter?.download);
    assert.ok(
        projectModelStarters({ enabled: ['affect'], custom: [], additions: {} }).some(
            (s) => s.id === starter.id,
        ),
    );
    const definition = parseModel(JSON.stringify(starter.create()), registry);
    assert.equal(definition.graphHash, starter.download.sha256);
    assert.equal(
        definition.flow.nodes.find((n) => n.type === 'model.onnx').settings.backend,
        'auto',
    );
    assert.deepEqual(validateGraph(definition.flow, registry).missingInputs, []);
    const file = JSON.parse(readFileSync('models/affect/starters/hsemotion-affect.json', 'utf8'));
    assert.equal(file.graphHash, definition.graphHash);
    for (const id of ['vision.face-crop', 'vision.decode-affect', 'vision.affect-plots'])
        assert.ok(registry.get(id, 1));
});
test('all affect plot outputs satisfy the existing GraphFigure contract', () => {
    const state = new AffectAccumulator();
    for (const estimate of [
        { present: false },
        { present: true, probabilities: [0, 0, 0, 0, 1, 0, 0, 0], valence: 0.3, arousal: 0.4 },
    ]) {
        const plots = state.update(estimate, 0, 1000, 600);
        for (const figure of Object.values(plots)) assert.ok(isGraphFigure(figure));
    }
});
