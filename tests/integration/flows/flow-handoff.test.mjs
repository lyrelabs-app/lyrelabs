// tests/integration/flows/flow-handoff.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sampleScope } from '../../../app/src/flows/sample.js';
import {
    inspectWorkflow,
    takeWorkflowInspection,
} from '../../../app/src/workspace/state/flow-handoff.js';
import { workspaceSelection } from '../../../app/src/workspace/state/workspace-selection.js';

const entry = {
    key: '["example",1,"flow"]',
    recipe: { id: 'example', version: 1, name: 'Example' },
    flow: {
        schemaVersion: 1,
        id: 'flow',
        name: 'Test Flow',
        nodes: [{ id: 'source', type: 'input.sample', version: 1, x: 0, y: 0, settings: {} }],
        edges: [],
    },
};

test('Explore hands off the exact graph to Flows without editing a saved draft', () => {
    const original = structuredClone(entry);
    inspectWorkflow(entry);
    assert.equal(workspaceSelection.snapshot.page, 'flows');
    entry.flow.name = 'Modified after navigation';
    assert.deepEqual(takeWorkflowInspection(sampleScope()), original);
    assert.equal(takeWorkflowInspection(sampleScope()), undefined);
});

test('one-shot Flow navigation rejects a changed account or project scope', () => {
    inspectWorkflow(entry);
    assert.equal(takeWorkflowInspection({ ...sampleScope(), userId: 'other-account' }), undefined);
    assert.equal(takeWorkflowInspection(sampleScope()), undefined);
});

test('Flow inspection ignores stale navigation requests after a newer selection', () => {
    inspectWorkflow(entry);
    const second = { ...entry, key: 'another', flow: { ...entry.flow, id: 'second' } };
    inspectWorkflow(second);
    assert.equal(takeWorkflowInspection(sampleScope()).flow.id, 'second');
});
