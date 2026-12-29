// tests/integration/flows/workflow-protocols.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { builtinCatalogue } from '../../../app/src/catalogue/builtins.js';
import {
    classificationEvaluation,
    numericEvaluation,
} from '../../../app/src/evaluation/generic.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { formatWorkflowCode, parseWorkflowCode } from '../../../app/src/flows/code.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { protocolPlan, recordTrial, trialInputs } from '../../../app/src/protocols/trials.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';
import { experimentalCollections, manualProtocol } from '../../../app/src/recipes/experiments.js';

const registry = createNodeRegistry();

test('declarative TypeScript round-trips every built-in collection and preserves escaped content', () => {
    for (const collection of builtinCatalogue.resources
        .filter((r) => r.kind === 'workflow')
        .map((r) => builtinWorkflow(r.id))) {
        assert.deepEqual(parseWorkflowCode(formatWorkflowCode(collection), registry), collection);
    }
    const collection = structuredClone(manualProtocol);
    collection.flows[0].nodes[1].settings.prompt = 'node({"x":1})\n世界 \\"';
    assert.deepEqual(parseWorkflowCode(formatWorkflowCode(collection), registry), collection);
    const edited = formatWorkflowCode(collection).replace('"repetitions":2', '"repetitions":3');
    assert.equal(protocolPlan(parseWorkflowCode(edited, registry).flows[0]).trials.length, 6);
    const large = builtinWorkflow('sequence-composition');
    large.flows[0].nodes[0].settings.text = 'A'.repeat(500000);
    assert.deepEqual(parseWorkflowCode(formatWorkflowCode(large), registry), large);
});

test('code imports reject executable expressions, arbitrary imports and invalid graph settings', () => {
    const code = formatWorkflowCode(manualProtocol);
    for (const invalid of [
        `${code}fetch("https://example.org");`,
        code.replace('"seed":42', '"seed":Date.now()'),
        code.replace('./code.js', './unknown.js'),
        code.replace('"seed":42', '"seed":42,"seed":1'),
        code.replace('"repetitions":2', '"repetitions":0'),
        code.replace('protocol.response', 'unknown.node'),
        `export default ${'['.repeat(100)}0${']'.repeat(100)};`,
    ]) {
        assert.throws(() => parseWorkflowCode(invalid, registry));
    }
});

test('protocol executes deterministic balanced trials with independent responses and run identities', async () => {
    const flow = structuredClone(manualProtocol.flows[0]);
    const plan = protocolPlan(flow);
    assert.deepEqual(plan, protocolPlan(flow));
    assert.equal(plan.trials.length, 4);
    assert.deepEqual(plan.trials.map((t) => t.condition).sort(), ['A', 'A', 'B', 'B']);
    assert.throws(() => trialInputs(plan, 0, {}), /Invalid response/);
    await assert.rejects(executeFlow(flow, registry), /protocol runner/);
    const records = [];
    for (let i = 0; i < plan.trials.length; i++) {
        const inputs = trialInputs(plan, i, { response: `answer ${i}` });
        const run = await executeFlow(flow, registry, undefined, { inputs });
        assert.equal(run.outputs.get('schedule').index.value, i + 1);
        assert.equal(run.outputs.get('response').text.value, `answer ${i}`);
        records.push(recordTrial(plan.trials[i], run, inputs));
    }
    assert.equal(new Set(records.map((record) => record.runId)).size, 4);
    assert.equal(new Set(records.map((record) => record.flowHash)).size, 1);
    assert.equal(records[2].outputs.find((o) => o.node === 'response').value, 'answer 2');
    assert.equal(records[2].responses.response, 'answer 2');
    assert.throws(
        () =>
            trialInputs(
                {
                    ...plan,
                    prompts: [...plan.prompts, { id: 'second', prompt: 'Second', required: true }],
                },
                0,
                { response: 'x'.repeat(10000), second: 'x'.repeat(10000) },
            ),
        /report limit/,
    );
    flow.nodes[0].settings.randomize = false;
    assert.deepEqual(
        protocolPlan(flow).trials.map((t) => t.condition),
        ['A', 'A', 'B', 'B'],
    );
    flow.nodes.push({ ...flow.nodes[0], id: 'duplicate' });
    assert.throws(() => protocolPlan(flow), /exactly one/);
    assert.throws(() => trialInputs(plan, 4, {}), /does not exist/);
});

test('aborted trials are rejected and binary or oversized output values are explicitly omitted', async () => {
    const flow = manualProtocol.flows[0],
        plan = protocolPlan(flow);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        executeFlow(flow, registry, controller.signal, {
            inputs: trialInputs(plan, 0, { response: 'x' }),
        }),
        { name: 'AbortError' },
    );
    const record = recordTrial(plan.trials[0], {
        id: 'id',
        flowHash: 'hash',
        completedAt: 'date',
        outputs: new Map([
            [
                'node',
                {
                    long: { type: 'text', value: 'x'.repeat(10001) },
                    asset: { type: 'asset', value: new Blob(['data']) },
                    scalar: { type: 'number', value: 2 },
                },
            ],
        ]),
    });
    assert.equal(record.outputs[0].omitted, true);
    assert.equal(record.outputs[1].omitted, true);
    assert.equal(record.outputs[2].value, 2);
    assert.equal(Object.hasOwn(record.outputs[1], 'value'), false);
});

test('numeric and classification metrics use aligned arrays and defined zero-division behavior', async () => {
    assert.deepEqual(numericEvaluation('[1,2,3]', '[1,3,1]'), {
        count: 3,
        mae: 1,
        rmse: Math.sqrt(5 / 3),
    });
    const result = classificationEvaluation('["a","b","a"]', '["a","b","b"]');
    assert.equal(result.accuracy, 2 / 3);
    assert.equal(result.macroF1, 2 / 3);
    assert.equal(classificationEvaluation('["a"]', '["b"]').macroF1, 0);
    for (const invalid of ['[]', '[null]', '["1"]', '[1,2]', '[1e308]'])
        assert.throws(() => numericEvaluation(invalid, '[-1e308]'));
    assert.throws(() => classificationEvaluation('["a"]', '[1]'));
    for (const collection of experimentalCollections.slice(1)) {
        const run = await executeFlow(collection.flows[0], registry);
        const output = run.outputs.get('metric');
        assert.ok('accuracy' in output ? output.accuracy.value === 2 / 3 : output.mae.value === 1);
    }
});
