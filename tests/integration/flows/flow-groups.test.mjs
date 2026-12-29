// tests/integration/flows/flow-groups.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { formatWorkflowCode, parseWorkflowCode } from '../../../app/src/flows/code.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { newFlow, parseFlow } from '../../../app/src/flows/graph.js';
import { flowGroup, flowGroups, matchesFlowGroup } from '../../../app/src/flows/groups.js';
import { workflowKey } from '../../../app/src/flows/library.js';
import { builtinWorkflow, parseRecipe } from '../../../app/src/recipes/catalogue.js';

const registry = createNodeRegistry();

test('flow group metadata survives JSON and TypeScript collection round trips', () => {
    const collection = builtinWorkflow('sequence-composition');
    const flows = flowGroups.map(({ id }) => newFlow(`Example ${id}`, id));
    const recipe = { ...collection, flows };
    assert.deepEqual(parseRecipe(JSON.stringify(recipe), registry), recipe);
    assert.deepEqual(parseWorkflowCode(formatWorkflowCode(recipe), registry), recipe);
    for (const flow of flows) {
        assert(matchesFlowGroup(flow, 'all'));
        for (const group of flowGroups) {
            assert.equal(matchesFlowGroup(flow, group.id), flow.group === group.id);
        }
    }
    const ungrouped = newFlow();
    assert.equal(flowGroup(parseFlow(JSON.stringify(ungrouped), registry)), 'general');
    assert.throws(
        () => parseFlow(JSON.stringify({ ...ungrouped, group: 'unknown' }), registry),
        /Invalid flow group/,
    );
});

test('bundled groups describe the intended use without changing binding identity or execution', async () => {
    const examples = {
        'sequence-composition': 'general',
        'visual-saliency': 'explore',
        'numeric-evaluation': 'evaluation',
        'chelys-image-transform': 'dataset',
        'manual-protocol': 'experiment',
    };
    for (const [id, group] of Object.entries(examples)) {
        const collection = parseRecipe(JSON.stringify(builtinWorkflow(id)), registry);
        assert(collection.flows.every((flow) => flowGroup(flow) === group));
    }
    const collection = builtinWorkflow('sequence-composition');
    const original = collection.flows[0];
    const moved = parseFlow(JSON.stringify({ ...original, group: 'evaluation' }), registry);
    assert.equal(workflowKey(collection, original.id), workflowKey(collection, moved.id));
    assert.deepEqual(moved.nodes, original.nodes);
    assert.deepEqual(moved.edges, original.edges);
    const first = await executeFlow(original, registry);
    const second = await executeFlow(moved, registry);
    assert.deepEqual(first.outputs, second.outputs);
});
