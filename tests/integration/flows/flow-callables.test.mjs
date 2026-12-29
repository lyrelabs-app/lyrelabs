// tests/integration/flows/flow-callables.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TASK_MANIFEST } from '../../../app/src/execution/tasks/descriptor.js';
import { TaskRunManager } from '../../../app/src/execution/tasks/manager.js';
import { ToolchainRegistry } from '../../../app/src/execution/tasks/registry.js';
import {
    exportCallableCollection,
    importCallableCollection,
} from '../../../app/src/flows/call-archive.js';
import {
    createCallableInterface,
    publishCallableSnapshot,
} from '../../../app/src/flows/call-authoring.js';
import { sameCallableBindings } from '../../../app/src/flows/call-bindings.js';
import {
    normalizeCallContract,
    PROJECT_BLOCK_MANIFEST,
    readProjectBlocks,
    resolvePinnedCall,
} from '../../../app/src/flows/callables.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { formatWorkflowCode, parseWorkflowCode } from '../../../app/src/flows/code.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import {
    addNode,
    connect,
    newFlow,
    parseFlow,
    updateFlowCall,
    validateGraph,
} from '../../../app/src/flows/graph.js';
import { snapshotProjectFiles } from '../../../app/src/projects/project-files.js';

const registry = createNodeRegistry();
const scope = { userId: 'alice', projectId: '00000000-0000-4000-8000-000000000001' };
const descriptor = {
    id: 'calculate',
    toolchain: { id: 'fixture', version: 1 },
    operation: 'run',
    entrypoint: 'main.js',
    targets: ['browser'],
    outputs: [{ id: 'mean', type: 'number' }],
    settings: [{ id: 'factor', type: 'number', default: 2 }],
};
const contract = normalizeCallContract(descriptor),
    block = { id: 'calculate-block', version: 1, name: 'Calculate block' };
const snapshot = async (code = 'source', nodes = [{ ...block, task: 'calculate', contract }]) =>
    snapshotProjectFiles({
        directories: [],
        files: new Map([
            [TASK_MANIFEST, new Blob([JSON.stringify({ schemaVersion: 1, tasks: [descriptor] })])],
            [PROJECT_BLOCK_MANIFEST, new Blob([JSON.stringify({ schemaVersion: 1, nodes })])],
            ['main.js', new Blob([code])],
        ]),
    });
async function fixture(
    execute = async ({ settings }) => ({ mean: { type: 'number', value: settings.factor * 3 } }),
) {
    const source = await snapshot();
    const projects = new Map([['code', source]]);
    let approved = true,
        current = true,
        requests = 0;
    const rows = new Map();
    const toolchains = new ToolchainRegistry();
    toolchains.register({
        id: 'fixture',
        version: 1,
        name: 'Fixture',
        capabilities: [{ target: 'browser', operations: ['run'] }],
        execute,
    });
    const read = async (p, r) => {
        if (!current) throw Error('Workspace changed');
        const s = projects.get(p);
        return s?.revision === r ? s : undefined;
    };
    const manager = new TaskRunManager({
        current: () => current,
        read: (_, p, r) => read(p, r),
        journal: () => ({
            async begin(row) {
                rows.set(row.id, row);
            },
            async finish(id, outcome) {
                return Object.assign(rows.get(id) ?? {}, outcome);
            },
        }),
        lock: async () => async () => {},
        registry: toolchains,
        data: registry.data,
    });
    const host = {
        readFileProject: read,
        invokeTask: async (request, signal) => {
            const handle = manager.start(scope, request, async () => {
                requests++;
                return approved;
            });
            const cancel = () => manager.cancel(scope, handle.id);
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted) cancel();
            try {
                return await handle.completion;
            } finally {
                signal.removeEventListener('abort', cancel);
            }
        },
    };
    const inner = addNode(newFlow('Threshold'), registry, 'math.threshold', 1, 0, 0);
    const api = createCallableInterface(inner, registry);
    api.contract.settings.push({ id: 'threshold', type: 'number', default: 5 });
    api.settings.threshold = { node: inner.nodes[0].id, setting: 'threshold' };
    const saved = await publishCallableSnapshot(inner, api, registry);
    projects.set('threshold', saved);
    let middle = addNode(newFlow('Nested'), registry, 'flow.subflow', 1, 0, 0);
    middle = updateFlowCall(middle, registry, middle.nodes[0].id, {
        schemaVersion: 1,
        kind: 'subflow',
        project: 'threshold',
        revision: saved.revision,
        entry: inner.id,
        contract: api.contract,
    });
    const midApi = createCallableInterface(middle, registry),
        mid = await publishCallableSnapshot(middle, midApi, registry);
    projects.set('nested', mid);
    let root = addNode(newFlow('Outer'), registry, 'flow.task', 1, 0, 0);
    root = updateFlowCall(root, registry, root.nodes[0].id, {
        schemaVersion: 1,
        kind: 'task',
        project: 'code',
        revision: source.revision,
        entry: 'calculate',
        contract,
        block,
        target: { kind: 'browser' },
    });
    root = addNode(root, registry, 'flow.subflow', 1, 200, 0);
    root = updateFlowCall(root, registry, root.nodes[1].id, {
        schemaVersion: 1,
        kind: 'subflow',
        project: 'nested',
        revision: mid.revision,
        entry: middle.id,
        contract: midApi.contract,
    });
    root = connect(root, registry, {
        from: root.nodes[0].id,
        out: 'mean',
        to: root.nodes[1].id,
        in: 'number',
    });
    const run = (flow = root, signal) =>
        executeFlow(flow, registry, signal, { inputs: {}, models: host });
    const collection = {
        schemaVersion: 1,
        id: 'cp03-demo',
        version: 1,
        name: 'Demo',
        description: 'CP03',
        flows: [root],
    };
    return {
        root,
        source,
        projects,
        rows,
        run,
        collection,
        read,
        requests: () => requests,
        deny: () => {
            approved = false;
        },
        leave: () => {
            current = false;
        },
    };
}
test('real manager with fixture toolchain, nested Flow, parent provenance and exact archive closure', async () => {
    const f = await fixture();
    assert.equal(f.requests(), 0);
    const run = await f.run();
    assert.equal(run.outputs.get(f.root.nodes[0].id).mean.value, 6);
    assert.equal(run.outputs.get(f.root.nodes[1].id).decision.value, 2);
    assert.equal([...f.rows.values()][0].parent.rootRun, run.id);
    const archive = await exportCallableCollection(f.collection, registry, f.read);
    const imported = await importCallableCollection(archive, registry);
    assert.equal(imported.histories.length, 3);
    assert.deepEqual(
        parseWorkflowCode(formatWorkflowCode(f.collection), registry),
        imported.recipe,
    );
    f.projects.delete('code');
    await assert.rejects(f.run(), /missing/);
    await assert.rejects(
        exportCallableCollection(f.collection, registry, f.read),
        /Missing dependency/,
    );
});
test('contract mismatch, duplicate manifest, invalid edges, denial and scope changes fail closed', async () => {
    const f = await fixture();
    const bad = structuredClone(f.root);
    bad.nodes[0].call.block.name = 'changed';
    await assert.rejects(f.run(bad), /manifest mismatch/);
    const changed = structuredClone(f.root.nodes[0].call);
    changed.contract.outputs[0].id = 'other';
    const updated = updateFlowCall(f.root, registry, f.root.nodes[0].id, changed);
    assert.equal(updated.edges.length, 1);
    assert.ok(validateGraph(updated, registry).errors.length);
    assert.throws(() => parseFlow(JSON.stringify(updated), registry), /Incompatible ports/);
    const duplicate = { ...block, task: 'calculate', contract };
    await assert.rejects(
        readProjectBlocks(await snapshot('source', [duplicate, duplicate])),
        /Duplicate/,
    );
    f.deny();
    await assert.rejects(f.run(), /not authorized/);
    f.leave();
    await assert.rejects(f.run(), /changed/);
});
test('task failure and wrong typed output stop the outer graph', async () => {
    const f = await fixture(async () => {
        throw Error('intentional backend failure');
    });
    await assert.rejects(f.run(), /intentional backend failure/);
    const bad = await fixture(async () => ({ mean: { type: 'number', value: 'wrong' } }));
    await assert.rejects(bad.run(), /Invalid artifact/);
});
test('parent cancellation propagates to managed task', async () => {
    let started;
    const entered = new Promise((resolve) => {
        started = resolve;
    });
    const f = await fixture(async ({ signal }) => {
        started();
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
    });
    const controller = new AbortController();
    const run = f.run(f.root, controller.signal);
    await entered;
    controller.abort();
    await assert.rejects(run, /abort|cancel/i);
    assert.equal([...f.rows.values()][0].status, 'cancelled');
});

test('nested pinned model and service requirements feed ordinary binding selectors and execution', async () => {
    const { callableBindings } = await import('../../../app/src/flows/call-bindings.js');
    const {
        boundExecution,
        resolveFlowBindings,
        flowBindingsReady,
        flowResourceRequirements,
        modelSlots,
    } = await import('../../../app/src/execution/flow-bindings.js');
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const { updateSettings } = await import('../../../app/src/flows/graph.js');
    const graph = new Blob(['fixture weights']);
    const hash = await hashBlob(graph);
    let inner = addNode(newFlow('Scientific subflow'), registry, 'model.onnx', 1, 0, 0);
    inner = addNode(inner, registry, 'model.chelys-media', 1, 150, 0);
    inner = updateSettings(inner, registry, inner.nodes[1].id, {
        ...inner.nodes[1].settings,
        provider: 'scientific',
    });
    const api = createCallableInterface(inner, registry);
    api.contract.settings.push({ id: 'slot', type: 'string', default: 'model' });
    api.settings.slot = { node: inner.nodes[0].id, setting: 'slot' };
    const first = await publishCallableSnapshot(inner, api, registry);
    const ref = {
        schemaVersion: 1,
        kind: 'subflow',
        project: 'scientific',
        revision: first.revision,
        entry: inner.id,
        contract: api.contract,
        bindings: callableBindings(inner, registry),
    };
    let middle = addNode(newFlow('Intermediate'), registry, 'flow.subflow', 1, 0, 0);
    middle = updateFlowCall(middle, registry, middle.nodes[0].id, ref);
    const midApi = createCallableInterface(middle, registry);
    const mid = await publishCallableSnapshot(middle, midApi, registry);
    let root = addNode(newFlow('Root'), registry, 'flow.subflow', 1, 0, 0);
    const rootCall = {
        schemaVersion: 1,
        kind: 'subflow',
        project: 'intermediate',
        revision: mid.revision,
        entry: middle.id,
        contract: midApi.contract,
        bindings: callableBindings(middle, registry),
    };
    root = updateFlowCall(root, registry, root.nodes[0].id, rootCall);
    assert.deepEqual(modelSlots(root, 'model.onnx'), ['model']);
    assert.deepEqual(flowResourceRequirements(root), [
        { slot: 'service', protocol: 'media-execution/1', providers: ['scientific'] },
    ]);
    const service = {
        id: 'native',
        name: 'Fixture service',
        protocol: 'media-execution/1',
        providers: ['scientific'],
    };
    assert.equal(flowBindingsReady(root, new Map(), new Map(), [service]), false);
    const bound = resolveFlowBindings(root, new Map([['model', graph]]), new Map(), [service]);
    assert.equal(bound.remote.get('service'), service);
    let modelRuns = 0,
        serviceRuns = 0;
    const asset = {
        blob: new Blob(['fixture'], { type: 'text/plain' }),
        mime: 'text/plain',
        name: 'result.txt',
    };
    const models = boundExecution(bound, {
        async browser(slot, file, tensors) {
            assert.equal(slot, 'model');
            assert.equal(file, graph);
            modelRuns++;
            return { tensors, backend: 'wasm', sha256: hash };
        },
        async chelys(selected, request) {
            assert.equal(selected, service);
            assert.equal(request.provider, 'scientific');
            serviceRuns++;
            return {
                assets: [asset],
                fields: {},
                recipeHash: hash,
                descriptors: [
                    {
                        name: asset.name,
                        mime: asset.mime,
                        size: asset.blob.size,
                        hash: await hashBlob(asset.blob),
                    },
                ],
            };
        },
    });
    const snapshots = new Map([
        ['scientific', first],
        ['intermediate', mid],
    ]);
    models.readFileProject = async (project, revision) => {
        const saved = snapshots.get(project);
        return saved?.revision === revision ? saved : undefined;
    };
    const input = { type: 'tensor.map', value: { x: { dtype: 'float32', shape: [1], data: [2] } } };
    const outer = { ...root, callable: createCallableInterface(root, registry) };
    const run = await executeFlow(outer, registry, undefined, {
        inputs: {},
        models,
        callArguments: { inputs: { tensors: input }, settings: {} },
    });
    assert.deepEqual(run.outputs.get(root.nodes[0].id).tensors, input);
    assert.equal(modelRuns, 1);
    assert.equal(serviceRuns, 1);
    assert.deepEqual(run.runtimeBindings, {
        graphs: [{ slot: 'model', hash }],
        services: [{ slot: 'service', id: 'native', protocol: 'media-execution/1' }],
    });
    const tampered = structuredClone(outer);
    tampered.nodes[0].call.bindings.services = [];
    await assert.rejects(
        executeFlow(tampered, registry, undefined, {
            inputs: {},
            models,
            callArguments: { inputs: { tensors: input }, settings: {} },
        }),
        /resource bindings mismatch/,
    );
    assert.equal(modelRuns, 1);
    assert.equal(serviceRuns, 1);
    const changed = structuredClone(middle);
    changed.nodes[0].settings.slot = 'unbound';
    const changedOuter = { ...changed, callable: createCallableInterface(changed, registry) };
    await assert.rejects(
        executeFlow(changedOuter, registry, undefined, {
            inputs: {},
            models,
            callArguments: { inputs: { tensors: input }, settings: {} },
        }),
        /cannot change pinned resource bindings/,
    );
    assert.equal(modelRuns, 1);
    assert.equal(serviceRuns, 1);
    const conflict = addNode(structuredClone(root), registry, 'model.chelys-media', 1, 150, 0);
    conflict.nodes[1].settings.slot = 'service';
    const forged = structuredClone(rootCall);
    forged.bindings.services[0].protocol = 'another/1';
    conflict.nodes[0].call = forged;
    assert.throws(() => flowResourceRequirements(conflict), /Conflicting service protocols/);
    const collection = {
        schemaVersion: 1,
        id: 'scientific-bindings',
        version: 1,
        name: 'Scientific bindings',
        description: 'Nested resource slots',
        flows: [outer],
    };
    const zip = await exportCallableCollection(collection, registry, models.readFileProject);
    const roundtrip = await importCallableCollection(zip, registry);
    assert.deepEqual(roundtrip.recipe.flows[0].nodes[0].call.bindings, rootCall.bindings);
    assert.equal(roundtrip.histories.length, 2);
});

test('callable binding comparison treats absent and empty requirements consistently', () => {
    const empty = { graphs: [], services: [] };
    const bound = { graphs: [{ slot: 'model' }], services: [] };
    assert.equal(sameCallableBindings(undefined, undefined), true);
    assert.equal(sameCallableBindings(undefined, empty), true);
    assert.equal(sameCallableBindings(empty, undefined), true);
    assert.equal(sameCallableBindings(bound, undefined), false);
    assert.equal(sameCallableBindings(undefined, bound), false);
});

test('repinning a compatible saved head preserves the graph and other call revisions', async () => {
    const f = await fixture();
    const node = f.root.nodes[0];
    const saved = await snapshot('edited source');
    const next = { ...node.call, revision: saved.revision };
    await resolvePinnedCall(next, saved, registry);
    const updated = updateFlowCall(f.root, registry, node.id, next);
    assert.equal(updated.nodes[0].call.revision, saved.revision);
    assert.equal(f.root.nodes[0].call.revision, f.source.revision);
    assert.deepEqual(updated.nodes[0].settings, node.settings);
    assert.deepEqual(updated.nodes[1], f.root.nodes[1]);
    assert.deepEqual(updated.edges, f.root.edges);
    assert.deepEqual(validateGraph(updated, registry).errors, []);
    await assert.rejects(resolvePinnedCall(next, f.source, registry), /revision mismatch/);
    const incompatible = await snapshot('edited source', [
        { ...block, name: 'Renamed block', task: 'calculate', contract },
    ]);
    await assert.rejects(
        resolvePinnedCall({ ...next, revision: incompatible.revision }, incompatible, registry),
        /manifest mismatch/,
    );
    f.projects.set('code', saved);
    const run = await f.run(updated);
    assert.equal(run.outputs.get(node.id).mean.value, 6);
    assert.equal([...f.rows.values()][0].source.revision, saved.revision);
});

function temporalCallFlow(f) {
    const flow = addNode(newFlow('Temporal calls'), registry, 'flow.routine', 1, 0, 0);
    flow.nodes[0].settings = {
        calls: JSON.stringify({ calculate: f.root.nodes[0].call, threshold: f.root.nodes[1].call }),
        program: JSON.stringify({
            version: 1,
            root: {
                id: 'root',
                kind: 'for-each',
                rows: [
                    { factor: 2, number: 6 },
                    { factor: 3, number: 1 },
                ],
                repetitions: 1,
                order: 'sequential',
                body: {
                    id: 'sequence',
                    kind: 'sequence',
                    children: [
                        {
                            id: 'task',
                            kind: 'action',
                            action: {
                                name: 'invoke.calculate',
                                bindings: { 'setting.factor': 'factor' },
                            },
                        },
                        {
                            id: 'subflow',
                            kind: 'action',
                            action: {
                                name: 'invoke.threshold',
                                bindings: { 'input.number': 'number' },
                            },
                        },
                    ],
                },
            },
        }),
    };
    return flow;
}
test('temporal calls use the real managed task path and pinned nested subflow, retain scalar receipts and portable dependency closure', async () => {
    const f = await fixture();
    const flow = temporalCallFlow(f);
    const run = await f.run(flow);
    const trace = run.outputs.get(flow.nodes[0].id).trace.value;
    const { isTemporalTrace } = await import('../../../app/src/flows/temporal-artifact.js');
    assert.ok(isTemporalTrace(trace));
    const outputs = trace.trace.filter((e) => e.callOutputs);
    assert.deepEqual(
        outputs.map((e) => [e.block, e.callOutputs.mean ?? e.callOutputs.decision]),
        [
            ['task', 6],
            ['subflow', 2],
            ['task', 9],
            ['subflow', 0],
        ],
    );
    assert.equal(f.requests(), 2);
    assert.ok(
        [...f.rows.values()].every(
            (r) => r.parent.rootRun === run.id && r.parent.node.endsWith(':task'),
        ),
    );
    const collection = { ...f.collection, flows: [flow] };
    const archive = await exportCallableCollection(collection, registry, f.read);
    const imported = await importCallableCollection(archive, registry);
    assert.equal(imported.histories.length, 3);
    assert.deepEqual(imported.recipe, collection);
    assert.deepEqual(parseWorkflowCode(formatWorkflowCode(collection), registry), collection);
});
test('temporal callable validation rejects unknown, bad arguments and missing pins before side effects; denial/cancellation propagate', async () => {
    const f = await fixture();
    const flow = temporalCallFlow(f);
    const bad = structuredClone(flow);
    const p = JSON.parse(bad.nodes[0].settings.program);
    p.root.rows[1].factor = 'bad';
    bad.nodes[0].settings.program = JSON.stringify(p);
    await assert.rejects(f.run(bad), /Invalid settings/);
    assert.equal(f.requests(), 0);
    const absent = structuredClone(flow);
    const calls = JSON.parse(absent.nodes[0].settings.calls);
    delete calls.threshold;
    absent.nodes[0].settings.calls = JSON.stringify(calls);
    await assert.rejects(f.run(absent), /Invalid settings/);
    assert.equal(f.requests(), 0);
    f.projects.delete('nested');
    await assert.rejects(f.run(flow), /revision is missing/);
    assert.equal(f.requests(), 0);
    const denied = await fixture();
    denied.deny();
    await assert.rejects(denied.run(temporalCallFlow(denied)), /not authorized/);
    let started;
    const entered = new Promise((resolve) => {
        started = resolve;
    });
    const cancelled = await fixture(async ({ signal }) => {
        started();
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
    });
    const controller = new AbortController();
    const run = cancelled.run(temporalCallFlow(cancelled), controller.signal);
    await entered;
    controller.abort();
    await assert.rejects(run, /abort|cancel/i);
});

test('scalar callable outputs feed later calls and typed branch conditions without copying results into the authored Flow', async () => {
    const f = await fixture();
    const flow = temporalCallFlow(f),
        settings = flow.nodes[0].settings;
    const p = JSON.parse(settings.program),
        children = p.root.body.children;
    children[1].action = {
        name: 'invoke.threshold',
        outputBindings: { 'input.number': { alias: 'calculate', port: 'mean' } },
    };
    children.push({
        id: 'branch',
        kind: 'condition',
        test: 'output.compare',
        comparison: { source: { alias: 'calculate', port: 'mean' }, operator: 'gt', value: 7 },
        yes: {
            id: 'large',
            kind: 'action',
            action: {
                name: 'emit',
                outputBindings: { value: { alias: 'threshold', port: 'decision' } },
            },
        },
        no: {
            id: 'small',
            kind: 'action',
            action: {
                name: 'emit',
                outputBindings: { value: { alias: 'calculate', port: 'mean' } },
            },
        },
    });
    settings.program = JSON.stringify(p);
    const run = await f.run(flow),
        trace = run.outputs.get(flow.nodes[0].id).trace.value;
    assert.deepEqual(
        trace.trace
            .filter((e) => e.action === 'invoke.threshold')
            .map((e) => e.args['input.number']),
        [6, 9],
    );
    assert.deepEqual(
        trace.trace.filter((e) => e.block === 'branch').map((e) => e.result),
        [false, true],
    );
    assert.deepEqual(
        trace.trace.filter((e) => e.action === 'emit').map((e) => [e.block, e.args.value]),
        [
            ['small', 6],
            ['large', 2],
        ],
    );
    const { isTemporalTrace } = await import('../../../app/src/flows/temporal-artifact.js');
    assert.ok(isTemporalTrace(trace));
    const collection = { ...f.collection, flows: [flow] };
    const archive = await exportCallableCollection(collection, registry, f.read);
    assert.deepEqual((await importCallableCollection(archive, registry)).recipe, collection);
    assert.deepEqual(parseWorkflowCode(formatWorkflowCode(collection), registry), collection);
});
test('scalar output preflight rejects forward, branch-dependent, cross-trial, ambiguous parallel and incompatible result bindings before task execution', async () => {
    const f = await fixture();
    const base = temporalCallFlow(f);
    const make = (mutate) => {
        const flow = structuredClone(base),
            p = JSON.parse(flow.nodes[0].settings.program);
        const children = p.root.body.children;
        children[1].action = {
            name: 'invoke.threshold',
            outputBindings: { 'input.number': { alias: 'calculate', port: 'mean' } },
        };
        mutate(p, children);
        flow.nodes[0].settings.program = JSON.stringify(p);
        return flow;
    };
    const bad = [
        make((_p, c) => c.reverse()),
        make((_p, c) => {
            c[0] = { id: 'maybe', kind: 'condition', test: 'response.received', yes: c[0] };
        }),
        make((p, c) => {
            p.root.body = { id: 'parallel', kind: 'parallel', children: c };
        }),
        make((p, c) => {
            p.root = { id: 'outer', kind: 'sequence', children: [{ ...p.root, body: c[0] }, c[1]] };
        }),
        make((_p, c) => {
            c[1].action.outputBindings['input.number'].port = 'missing';
        }),
        make((_p, c) => {
            c.push({
                id: 'branch',
                kind: 'condition',
                test: 'output.compare',
                comparison: {
                    source: { alias: 'calculate', port: 'mean' },
                    operator: 'eq',
                    value: '6',
                },
                yes: { id: 'mark', kind: 'action', action: { name: 'emit' } },
            });
        }),
    ];
    for (const flow of bad) await assert.rejects(f.run(flow), /Invalid settings/);
    assert.equal(f.requests(), 0);
});

test('a result alias consumed after a repeat cannot also be written in a parallel branch', async () => {
    const f = await fixture(),
        flow = temporalCallFlow(f),
        p = JSON.parse(flow.nodes[0].settings.program);
    const [first, second] = p.root.body.children;
    second.action = {
        name: 'invoke.threshold',
        outputBindings: { 'input.number': { alias: 'calculate', port: 'mean' } },
    };
    p.root.body.children = [
        first,
        {
            id: 'repeat',
            kind: 'repeat',
            count: 2,
            body: {
                id: 'repeated',
                kind: 'sequence',
                children: [
                    second,
                    {
                        id: 'parallel',
                        kind: 'parallel',
                        children: [{ ...first, id: 'other-call' }],
                    },
                ],
            },
        },
    ];
    flow.nodes[0].settings.program = JSON.stringify(p);
    await assert.rejects(f.run(flow), /Invalid settings/);
    assert.equal(f.requests(), 0);
});

test('connected temporal blocks retain ordinary pinned task/subflow calls, typed results and portable dependency closure', async () => {
    const { connectedTemporalFlow, connectedTemporalPrograms, replaceConnectedTemporalProgram } =
        await import('../../../app/src/flows/temporal-graph.js');
    const { editTemporalStructure } = await import('../../../app/src/flows/temporal-program.js');
    const f = await fixture(),
        old = temporalCallFlow(f),
        settings = old.nodes[0].settings;
    const program = JSON.parse(settings.program);
    program.root.body.children[1].action = {
        name: 'invoke.threshold',
        outputBindings: { 'input.number': { alias: 'calculate', port: 'mean' } },
    };
    let flow = connectedTemporalFlow({ ...old, nodes: [], edges: [] }, program, settings.calls);
    const root = connectedTemporalPrograms(flow)[0];
    assert.equal(root.root.settings.calls, settings.calls);
    assert(flow.nodes.every((n) => n.version === 2));
    flow = replaceConnectedTemporalProgram(
        flow,
        root.root.id,
        editTemporalStructure(root.program, root.root.id, { kind: 'wrap-sequence' }),
    );
    const next = connectedTemporalPrograms(flow)[0].root;
    assert.equal(next.settings.calls, settings.calls);
    assert(flow.nodes.filter((n) => n.settings.calls).length === 1);
    const run = await f.run(flow),
        trace = run.outputs.get(next.id).trace.value;
    assert.deepEqual(
        trace.trace
            .filter((e) => e.action === 'invoke.threshold')
            .map((e) => e.args['input.number']),
        [6, 9],
    );
    const collection = { ...f.collection, flows: [flow] };
    const archive = await exportCallableCollection(collection, registry, f.read);
    const imported = await importCallableCollection(archive, registry);
    assert.equal(imported.histories.length, 3);
    assert.deepEqual(imported.recipe, collection);
    assert.deepEqual(parseWorkflowCode(formatWorkflowCode(collection), registry), collection);
    const invalid = structuredClone(flow);
    invalid.nodes.find((n) => n.settings.run).settings.calls = '{}';
    await assert.rejects(f.run(invalid), /Unknown temporal callable/);
});
