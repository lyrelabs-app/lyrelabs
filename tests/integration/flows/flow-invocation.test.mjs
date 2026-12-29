// tests/integration/flows/flow-invocation.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    authorizedFlowInvoker,
    flowInvocationKey,
    flowInvocationSnippet,
    InvocationBranch,
    pinFlowInvocationGrants,
} from '../../../app/src/execution/tasks/flow-invocation.js';
import { TaskRunManager } from '../../../app/src/execution/tasks/manager.js';
import { ToolchainRegistry } from '../../../app/src/execution/tasks/registry.js';
import { callableDependencyClosure } from '../../../app/src/flows/call-archive.js';
import {
    createCallableInterface,
    publishCallableSnapshot,
} from '../../../app/src/flows/call-authoring.js';
import { invokeSavedFlow, normalizeCallContract } from '../../../app/src/flows/callables.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { addNode, newFlow, updateFlowCall } from '../../../app/src/flows/graph.js';
import { snapshotProjectFiles } from '../../../app/src/projects/project-files.js';

const registry = createNodeRegistry();
const scope = { userId: 'alice', projectId: '00000000-0000-4000-8000-000000000001' };
const number = (value) => ({ type: 'number', value });
const signal = () => new AbortController().signal;
async function fixture(execute, approve = () => true) {
    const child = addNode(newFlow('Threshold'), registry, 'math.threshold', 1, 0, 0);
    const saved = await publishCallableSnapshot(
        child,
        createCallableInterface(child, registry),
        registry,
    );
    const ref = { project: 'child', revision: saved.revision, entry: child.id };
    const descriptor = {
        id: 'invoke',
        toolchain: { id: 'fixture', version: 1 },
        operation: 'run',
        entrypoint: 'main.js',
        targets: ['browser'],
        outputs: [{ id: 'decision', type: 'number' }],
        flowCalls: [ref],
    };
    const source = await snapshotProjectFiles({
        directories: [],
        files: new Map([
            [
                '.lyrelabs/tasks.json',
                new Blob([JSON.stringify({ schemaVersion: 1, tasks: [descriptor] })]),
            ],
            ['main.js', new Blob(['source'])],
        ]),
    });
    const projects = new Map([
        ['child', saved],
        ['code', source],
    ]);
    let current = true;
    const read = async (p, r) => {
        const s = projects.get(p);
        return s?.revision === r ? s : undefined;
    };
    const rows = new Map(),
        approvals = [];
    const toolchains = new ToolchainRegistry();
    toolchains.register({
        id: 'fixture',
        version: 1,
        name: 'Fixture',
        capabilities: [{ target: 'browser', operations: ['run'], flowInvocation: true }],
        execute:
            execute ??
            ((context) =>
                context.runFlow(context.flowGrants[0], { number: number(10) }, {}, context.signal)),
    });
    const manager = new TaskRunManager({
        current: () => current,
        read: (_, p, r) => read(p, r),
        journal: () => ({
            async begin(row) {
                rows.set(row.id, row);
            },
            async checkpoint() {},
            async finish(id, outcome) {
                return Object.assign(rows.get(id), outcome);
            },
        }),
        lock: async () => async () => {},
        registry: toolchains,
        data: registry.data,
    });
    const request = {
        source: { project: 'code', revision: source.revision, task: 'invoke' },
        target: { kind: 'browser' },
        inputs: {},
        settings: {},
    };
    const host = {
        readFileProject: read,
        invokeTask: async (request, abort, branch) => {
            const handle = start(request, branch);
            const cancel = () => manager.cancel(scope, handle.id);
            abort.addEventListener('abort', cancel, { once: true });
            if (abort.aborted) cancel();
            try {
                return await handle.completion;
            } finally {
                abort.removeEventListener('abort', cancel);
            }
        },
    };
    const start = (req = request, branch) =>
        manager.start(
            scope,
            req,
            async (details) => {
                approvals.push(details);
                return approve(details);
            },
            {
                branch,
                runFlow: (ref, inputs, settings, abort, context) =>
                    invokeSavedFlow(ref, inputs, settings, abort, host, registry, context),
            },
        );
    let outer = addNode(newFlow('Outer'), registry, 'flow.task', 1, 0, 0);
    outer = updateFlowCall(outer, registry, outer.nodes[0].id, {
        schemaVersion: 1,
        kind: 'task',
        project: 'code',
        revision: source.revision,
        entry: 'invoke',
        contract: normalizeCallContract(descriptor),
        target: { kind: 'browser' },
    });
    return {
        start,
        request,
        host,
        ref,
        rows,
        approvals,
        outer,
        read,
        projects,
        manager,
        leave: () => {
            current = false;
        },
    };
}
test('authorized task invokes saved Flow; Flow invokes task invokes a different Flow; archive follows grants', async () => {
    const f = await fixture();
    const output = await f.start().completion;
    assert.equal(output.outputs.decision.value, 2);
    assert.deepEqual(f.approvals[0].flowCalls, [f.ref]);
    const run = await executeFlow(f.outer, registry, undefined, { inputs: {}, models: f.host });
    assert.equal(run.outputs.get(f.outer.nodes[0].id).decision.value, 2);
    const histories = await callableDependencyClosure([f.outer], registry, f.read);
    assert.deepEqual(
        histories.map((h) => h.head.id),
        ['code', 'child'],
    );
    f.projects.delete('child');
    await assert.rejects(f.start().completion, /missing/i);
    await assert.rejects(
        callableDependencyClosure([f.outer], registry, f.read),
        /Missing dependency/,
    );
});
test('host rejects undeclared revision, wrong typed input and denial; independent roots remain usable', async () => {
    const bad = await fixture((c) =>
        c.runFlow(
            { ...c.flowGrants[0], revision: 'a'.repeat(64) },
            { number: number(10) },
            {},
            c.signal,
        ),
    );
    await assert.rejects(bad.start().completion, /not authorized/);
    const invalid = await fixture((c) =>
        c.runFlow(c.flowGrants[0], { number: { type: 'number', value: 'invalid' } }, {}, c.signal),
    );
    await assert.rejects(invalid.start().completion, /Invalid artifact/);
    const denied = await fixture(undefined, () => false);
    await assert.rejects(denied.start().completion, /not authorized/);
    const f = await fixture();
    const results = await Promise.all([f.start().completion, f.start().completion]);
    assert.deepEqual(
        results.map((r) => r.outputs.decision.value),
        [2, 2],
    );
});
test('ancestry, resource conflicts, quotas and invocation cancellation are root-local', async () => {
    const root = InvocationBranch.root();
    const a = root.enter('task-a', signal(), 'native:1');
    const b = a.branch.enter('flow-b', signal());
    assert.throws(() => b.branch.enter('task-a', signal()), /Recursive/);
    assert.throws(() => b.branch.enter('other-task', signal(), 'native:1'), /ancestor resource/);
    assert.doesNotThrow(() =>
        InvocationBranch.root().enter('task-a', signal(), 'native:1').release(),
    );
    b.release();
    assert.throws(() => b.branch.enter('after', signal()), /ended/);
    a.release();
    const ref = { project: 'p', entry: 'flow', revision: 'a'.repeat(64) },
        lifetime = new AbortController();
    let entered;
    const started = new Promise((r) => {
        entered = r;
    });
    const invoke = authorizedFlowInvoker(
        [ref],
        async (_, __, ___, s) => {
            entered();
            await new Promise((r) => s.addEventListener('abort', r, { once: true }));
            s.throwIfAborted();
        },
        lifetime.signal,
    );
    const call = invoke(ref, {}, {}, signal());
    await started;
    await assert.rejects(invoke(ref, {}, {}, signal()), /pending/);
    lifetime.abort();
    await assert.rejects(call, /abort/i);
    await invoke.drain();
    assert.deepEqual(
        pinFlowInvocationGrants([{ ...ref, revision: 'self' }], {
            project: 'p',
            revision: ref.revision,
            task: 'a',
        }),
        [ref],
    );
    assert.equal(flowInvocationKey(ref), flowInvocationKey({ ...ref }));
    assert.match(flowInvocationSnippet(ref, 'python', ['number']), /await flows.run/);
});

test('native reverse Flow envelopes separate staged bytes from hash references and enforce metadata bounds', async () => {
    const {
        identifyNativeFlowArtifacts,
        restoreNativeFlowArtifacts,
        parseNativeFlowRequest,
        parseNativeFlowReply,
    } = await import('../../../app/src/execution/tasks/native-flow.js');
    const reference = { project: 'p', revision: 'a'.repeat(64), entry: 'flow' };
    const file = {
        type: 'binary.blob',
        value: { name: 'sample.bin', mime: '', blob: new Blob([new Uint8Array([0, 255])]) },
    };
    const encoded = await identifyNativeFlowArtifacts({ file, number: number(3) });
    const request = parseNativeFlowRequest({
        kind: 'flow-run',
        reference,
        inputs: encoded.references,
        settings: {},
    });
    assert.equal(encoded.payloads.size, 1);
    const restored = await restoreNativeFlowArtifacts(request.inputs, encoded.payloads);
    assert.deepEqual(
        new Uint8Array(await restored.file.value.blob.arrayBuffer()),
        new Uint8Array([0, 255]),
    );
    assert.equal(restored.number.value, 3);
    await assert.rejects(restoreNativeFlowArtifacts(request.inputs, new Map()), /payload/);
    assert.throws(
        () =>
            parseNativeFlowReply({
                kind: 'flow-result',
                outputs: { file: { type: 'binary.blob', value: {} } },
            }),
        /binary reference/,
    );
    assert.throws(
        () =>
            parseNativeFlowReply(
                {
                    kind: 'flow-result',
                    outputs: {
                        file: {
                            type: 'binary.blob',
                            value: { name: 'sample.bin', mime: '', blob: 'not bytes' },
                        },
                    },
                },
                'staged',
            ),
        /metadata/,
    );
    assert.throws(
        () =>
            parseNativeFlowRequest({
                kind: 'flow-run',
                reference,
                inputs: {},
                settings: { huge: 'a'.repeat(48 * 1024) },
            }),
        /oversized/,
    );
});
