// tests/browser/flows/flow-invocation-frame.browser.mjs
import assert from 'node:assert/strict';
import { parse } from 'acorn';

import {
    packBrowserArtifacts,
    unpackBrowserArtifacts,
} from '../../../app/src/execution/tasks/browser-artifacts.js';
import { executeTask } from '../../../app/src/execution/tasks/execute.js';
import { InvocationBranch } from '../../../app/src/execution/tasks/flow-invocation.js';
import { ToolchainRegistry } from '../../../app/src/execution/tasks/registry.js';
import {
    createCallableInterface,
    publishCallableSnapshot,
} from '../../../app/src/flows/call-authoring.js';
import { invokeSavedFlow } from '../../../app/src/flows/callables.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { addNode, newFlow } from '../../../app/src/flows/graph.js';
import { snapshotProjectFiles } from '../../../app/src/projects/project-files.js';
import { moduleGraph } from '../../../app/src/recipes/packages/lyrelabs.development-javascript/module-graph.js';
import { taskFrameDocument } from '../../../app/src/recipes/packages/lyrelabs.development-javascript/sandbox.js';
import { withChromiumPage } from '../../helpers/browser-cdp.mjs';

const registry = createNodeRegistry();
const flow = addNode(newFlow('Threshold'), registry, 'math.threshold', 1, 0, 0);
const saved = await publishCallableSnapshot(
    flow,
    createCallableInterface(flow, registry),
    registry,
);
const reference = { project: 'flow-project', revision: saved.revision, entry: flow.id };
const descriptor = {
    id: 'invoke',
    toolchain: { id: 'javascript', version: 1 },
    operation: 'run',
    entrypoint: 'main.js',
    targets: ['browser'],
    outputs: [{ id: 'decision', type: 'number' }],
    flowCalls: [reference],
};
const snapshot = await snapshotProjectFiles({
    directories: [],
    files: new Map([
        [
            '.lyrelabs/tasks.json',
            new Blob([JSON.stringify({ schemaVersion: 1, tasks: [descriptor] })]),
        ],
        [
            'main.js',
            new Blob([
                `export async function run({flows}) { return flows.run(flows.allowed[0], {number:{type:'number',value:10}}, {}); }`,
            ]),
        ],
    ]),
});
await withChromiumPage(async (page) => {
    await page.document('<!doctype html><body></body>');
    const toolchains = new ToolchainRegistry();
    toolchains.register({
        id: 'javascript',
        version: 1,
        name: 'Worker fixture',
        capabilities: [{ target: 'browser', operations: ['run'], flowInvocation: true }],
        async execute(context) {
            const modules = await moduleGraph(
                snapshot,
                'main.js',
                parse,
                context.signal,
                context.report,
            );
            const request = {
                modules,
                entrypoint: 'main.js',
                operation: 'run',
                inputs: packBrowserArtifacts(context.inputs),
                settings: context.settings,
                flowAccess: true,
                flowGrants: context.flowGrants,
            };
            await page.evaluate(
                `(()=>{const iframe=document.createElement('iframe');iframe.setAttribute('sandbox','allow-scripts');iframe.srcdoc=${JSON.stringify(taskFrameDocument('a'.repeat(32)))};const channel=new MessageChannel();window.fixture={messages:[],port:channel.port1,iframe};channel.port1.onmessage=({data})=>window.fixture.messages.push(data);iframe.onload=()=>iframe.contentWindow.postMessage({kind:'lyrelabs-task-init/1',request:${JSON.stringify(request)}},'*',[channel.port2]);document.body.append(iframe);return true;})()`,
            );
            try {
                for (let i = 0; i < 300; i++) {
                    context.signal.throwIfAborted();
                    const message = await page.evaluate('window.fixture.messages.shift()??null');
                    if (message?.kind === 'flow-run') {
                        const outputs = await context.runFlow(
                            JSON.parse(message.reference),
                            unpackBrowserArtifacts(message.payload),
                            JSON.parse(message.settings),
                            context.signal,
                        );
                        await page.evaluate(
                            `window.fixture.port.postMessage(${JSON.stringify({ kind: 'flow-result', payload: packBrowserArtifacts(outputs) })})`,
                        );
                    } else if (message?.kind === 'result')
                        return unpackBrowserArtifacts(message.payload);
                    else if (message?.kind === 'error') throw Error(message.detail);
                    await new Promise((r) => setTimeout(r, 10));
                }
                throw Error('Worker response timed out');
            } finally {
                await page.evaluate('window.fixture.port.close();window.fixture.iframe.remove()');
            }
        },
    });
    const result = await executeTask(
        {
            source: { project: 'code', revision: snapshot.revision, task: 'invoke' },
            target: { kind: 'browser' },
            inputs: {},
            settings: {},
        },
        snapshot,
        toolchains,
        registry.data,
        new AbortController().signal,
        async (details) => {
            assert.deepEqual(details.flowCalls, [reference]);
            return true;
        },
        undefined,
        {
            runFlow: (ref, inputs, settings, signal) =>
                invokeSavedFlow(
                    ref,
                    inputs,
                    settings,
                    signal,
                    { readFileProject: async () => saved },
                    registry,
                    { branch: InvocationBranch.root(), taskRun: 'task', rootRun: 'root' },
                ),
        },
    );
    assert.equal(result.outputs.decision.value, 2);
    assert.equal(await page.evaluate('document.querySelectorAll("iframe").length'), 0);
});
console.log('Actual isolated browser JS worker → authorized saved Flow passed');
