// tests/integration/flows/flows.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import {
    addNode,
    connect,
    newFlow,
    parseFlow,
    removeNode,
    validateGraph,
} from '../../../app/src/flows/graph.js';
import {
    builtinWorkflow,
    parseRecipe,
    sequenceRecipe,
} from '../../../app/src/recipes/catalogue.js';

const registry = createNodeRegistry();
const example = () => structuredClone(sequenceRecipe.flows[0]);

test('a non-image recipe executes two independent analyses on one typed sequence', async () => {
    const flow = example();
    flow.nodes[0].settings.text = 'ac gt\nGGNN';
    const run = await executeFlow(flow, registry);
    assert.equal(run.flowId, flow.id);
    assert.equal(run.outputs.get('normalize').sequence.value, 'ACGTGGNN');
    assert.equal(run.outputs.get('length').length.value, 8);
    assert.equal(run.outputs.get('gc').fraction.value, 4 / 6);
    assert.equal(flow.nodes[0].settings.text, 'ac gt\nGGNN');
});

test('recipe versions and flow copies are isolated and JSON round-trip preserves graphs', () => {
    const a = builtinWorkflow(sequenceRecipe.id);
    assert.deepEqual(a, sequenceRecipe);
    a.flows[0].nodes[0].settings.text = 'MUTATED';
    assert.deepEqual(builtinWorkflow(sequenceRecipe.id), sequenceRecipe);
    assert.throws(() => builtinWorkflow('missing'), /Unknown bundled workflow/);
    assert.throws(
        () =>
            parseRecipe(
                JSON.stringify({ ...sequenceRecipe, flows: [example(), example()] }),
                registry,
            ),
        /Duplicate flow IDs/,
    );
    assert.deepEqual(parseFlow(JSON.stringify(example()), registry), example());
});

test('drafts can be edited without executing disconnected required inputs', async () => {
    let draft = addNode(newFlow(), registry, 'input.text', 1, 0, 0);
    draft = addNode(draft, registry, 'genomics.normalize', 1, 200, 0);
    assert.deepEqual(parseFlow(JSON.stringify(draft), registry), draft);
    assert.equal(validateGraph(draft, registry).missingInputs.length, 1);
    await assert.rejects(executeFlow(draft, registry), /Missing required inputs/);
    const [source, target] = draft.nodes;
    const next = connect(draft, registry, {
        from: source.id,
        out: 'text',
        to: target.id,
        in: 'text',
    });
    assert.equal(draft.edges.length, 0);
    assert.equal(validateGraph(next, registry).missingInputs.length, 0);
    assert.throws(
        () => connect(next, registry, { from: source.id, out: 'text', to: target.id, in: 'text' }),
        /Input already connected/,
    );
    assert.equal(removeNode(next, source.id).edges.length, 0);
});

test('imports reject malformed, unknown and incompatible nodes and duplicate identifiers', () => {
    for (const change of [
        (f) => {
            f.nodes[0].version = 99;
        },
        (f) => {
            f.nodes[0].settings = { code: 'alert(1)' };
        },
        (f) => {
            f.nodes[0].x = Infinity;
        },
        (f) => {
            f.edges[0].out = 'missing';
        },
        (f) => {
            f.edges[0].to = 'missing';
        },
        (f) => {
            f.edges[1].id = f.edges[0].id;
        },
        (f) => {
            f.nodes.push(f.nodes[0]);
        },
    ]) {
        const flow = example();
        change(flow);
        assert.throws(() => parseFlow(JSON.stringify(flow), registry));
    }
    const flow = example();
    assert.throws(
        () =>
            connect(flow, registry, { from: 'source', out: 'text', to: 'length', in: 'sequence' }),
        /Incompatible ports/,
    );
});

test('cycles are rejected even with matching ports', () => {
    const nodes = createNodeRegistry();
    nodes.register({
        id: 'text.identity',
        version: 1,
        name: 'Identity',
        category: 'Test',
        inputs: [{ id: 'text', type: 'text' }],
        outputs: [{ id: 'text', type: 'text' }],
        defaults: {},
        validateSettings: () => true,
        execute: (inputs) => inputs,
    });
    let draft = addNode(newFlow(), nodes, 'text.identity', 1, 0, 0);
    draft = addNode(draft, nodes, 'text.identity', 1, 200, 0);
    const [a, b] = draft.nodes;
    draft = connect(draft, nodes, { from: a.id, out: 'text', to: b.id, in: 'text' });
    assert.throws(
        () => connect(draft, nodes, { from: b.id, out: 'text', to: a.id, in: 'text' }),
        /cycle/,
    );
});

test('execution rejects invalid scientific input and invalid node results', async () => {
    const flow = example();
    flow.nodes[0].settings.text = 'NNN';
    await assert.rejects(executeFlow(flow, registry), /GC fraction is undefined/);
    flow.nodes[0].settings.text = 'ACGT?';
    await assert.rejects(executeFlow(flow, registry), /Expected a nonempty DNA sequence/);
    const nodes = createNodeRegistry();
    nodes.register({
        id: 'bad.output',
        version: 1,
        name: 'Bad output',
        category: 'Test',
        inputs: [],
        outputs: [{ id: 'number', type: 'number' }],
        defaults: {},
        validateSettings: () => true,
        execute: () => ({ number: { type: 'number', value: NaN } }),
    });
    await assert.rejects(
        executeFlow(addNode(newFlow(), nodes, 'bad.output', 1, 0, 0), nodes),
        /Invalid artifact for number/,
    );
});

test('cancellation stops before dependent nodes execute', async () => {
    const nodes = createNodeRegistry();
    const controller = new AbortController();
    nodes.register({
        id: 'cancel.source',
        version: 1,
        name: 'Cancel',
        category: 'Test',
        inputs: [],
        outputs: [{ id: 'text', type: 'text' }],
        defaults: {},
        validateSettings: () => true,
        execute: async () => {
            controller.abort();
            return { text: { type: 'text', value: 'ACGT' } };
        },
    });
    let flow = addNode(newFlow(), nodes, 'cancel.source', 1, 0, 0);
    flow = addNode(flow, nodes, 'genomics.normalize', 1, 200, 0);
    flow = connect(flow, nodes, {
        from: flow.nodes[0].id,
        out: 'text',
        to: flow.nodes[1].id,
        in: 'text',
    });
    await assert.rejects(executeFlow(flow, nodes, controller.signal), { name: 'AbortError' });
});

test('local recipe drafts are scoped by account and project and invalid data is never written', async () => {
    const { draftKey, loadDraft, newRecipe, saveDraft } = await import(
        '../../../app/src/recipes/draft.js'
    );
    const values = new Map();
    const storage = {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
    };
    const a = draftKey({ userId: 'a', projectId: 'one' });
    const b = draftKey({ userId: 'a', projectId: 'two' });
    const c = draftKey({ userId: 'b', projectId: 'one' });
    assert.equal(new Set([a, b, c, draftKey()]).size, 4);
    assert.equal(loadDraft(storage, a, registry), null);
    saveDraft(storage, a, sequenceRecipe, registry);
    assert.deepEqual(loadDraft(storage, a, registry), sequenceRecipe);
    assert.equal(loadDraft(storage, b, registry), null);
    assert.equal(loadDraft(storage, c, registry), null);
    const invalid = newRecipe();
    invalid.name = '';
    assert.throws(() => saveDraft(storage, a, invalid, registry), /Invalid laboratory recipe/);
    assert.deepEqual(loadDraft(storage, a, registry), sequenceRecipe);
    values.set(b, 'corrupted');
    assert.throws(() => loadDraft(storage, b, registry));
    assert.equal(values.get(b), 'corrupted');
});

test('node settings and position edits are validated and preserve the original graph', async () => {
    const { disconnect, moveNode, updateSettings } = await import(
        '../../../app/src/flows/graph.js'
    );
    const flow = example();
    const moved = moveNode(flow, 'source', 25, 40);
    assert.equal(moved.nodes[0].x, 25);
    assert.equal(flow.nodes[0].x, 20);
    assert.throws(() => moveNode(flow, 'source', Infinity, 0), /Invalid node position/);
    const changed = updateSettings(flow, registry, 'source', { text: 'ACGT' });
    assert.equal(changed.nodes[0].settings.text, 'ACGT');
    assert.equal(flow.nodes[0].settings.text, 'ACGTGGNN');
    assert.throws(
        () => updateSettings(flow, registry, 'source', { text: 4 }),
        /Invalid node settings/,
    );
    const disconnected = disconnect(flow, 'source-normalize');
    assert.equal(disconnected.edges.length, 2);
    assert.equal(validateGraph(disconnected, registry).missingInputs.length, 1);
});
