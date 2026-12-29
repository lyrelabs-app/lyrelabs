// tests/browser/flows/flow-callables-frame.browser.mjs
import assert from 'node:assert/strict';
import { parse } from 'acorn';

import {
    packBrowserArtifacts,
    unpackBrowserArtifacts,
} from '../../../app/src/execution/tasks/browser-artifacts.js';
import { TASK_MANIFEST } from '../../../app/src/execution/tasks/descriptor.js';
import { TaskRunManager } from '../../../app/src/execution/tasks/manager.js';
import { ToolchainRegistry } from '../../../app/src/execution/tasks/registry.js';
import {
    createCallableInterface,
    publishCallableSnapshot,
} from '../../../app/src/flows/call-authoring.js';
import { normalizeCallContract } from '../../../app/src/flows/callables.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { addNode, newFlow, updateFlowCall } from '../../../app/src/flows/graph.js';
import { snapshotProjectFiles } from '../../../app/src/projects/project-files.js';
import { moduleGraph } from '../../../app/src/recipes/packages/lyrelabs.development-javascript/module-graph.js';
import { taskFrameDocument } from '../../../app/src/recipes/packages/lyrelabs.development-javascript/sandbox.js';
import { withChromiumPage } from '../../helpers/browser-cdp.mjs';

const scope = { userId: 'alice', projectId: '00000000-0000-4000-8000-000000000001' };
const registry = createNodeRegistry();
const descriptor = {
    id: 'calculate',
    toolchain: { id: 'javascript', version: 1 },
    operation: 'run',
    entrypoint: 'main.js',
    targets: ['browser'],
    outputs: [{ id: 'mean', type: 'number' }],
    settings: [{ id: 'factor', type: 'number', default: 2 }],
};
const source = await snapshotProjectFiles({
    directories: [],
    files: new Map([
        [TASK_MANIFEST, new Blob([JSON.stringify({ schemaVersion: 1, tasks: [descriptor] })])],
        [
            'main.js',
            new Blob([
                `import { triple } from './math.js'; export function run({settings}) { return {mean:{type:'number',value:triple(settings.factor)}}; }`,
            ]),
        ],
        ['math.js', new Blob(['export const triple = x => 3*x;'])],
    ]),
});
const projects = new Map([['code', source]]);
const read = async (project, revision) => {
    const s = projects.get(project);
    return s?.revision === revision ? s : undefined;
};
let child = addNode(newFlow('Calculate'), registry, 'flow.task', 1, 0, 0);
child = updateFlowCall(child, registry, child.nodes[0].id, {
    schemaVersion: 1,
    kind: 'task',
    project: 'code',
    revision: source.revision,
    entry: descriptor.id,
    contract: normalizeCallContract(descriptor),
    target: { kind: 'browser' },
});
const api = createCallableInterface(child, registry);
const saved = await publishCallableSnapshot(child, api, registry);
projects.set('child', saved);
let root = addNode(newFlow('Outer'), registry, 'flow.subflow', 1, 0, 0);
root = updateFlowCall(root, registry, root.nodes[0].id, {
    schemaVersion: 1,
    kind: 'subflow',
    project: 'child',
    revision: saved.revision,
    entry: child.id,
    contract: api.contract,
});
await withChromiumPage(async (page) => {
    await page.document('<!doctype html><body></body>');
    const toolchains = new ToolchainRegistry();
    toolchains.register({
        id: 'javascript',
        version: 1,
        name: 'JavaScript sandbox fixture',
        capabilities: [{ target: 'browser', operations: ['run'] }],
        async execute(context) {
            const modules = await moduleGraph(
                context.snapshot,
                context.descriptor.entrypoint,
                parse,
                context.signal,
                context.report,
            );
            const request = {
                modules,
                entrypoint: context.descriptor.entrypoint,
                operation: 'run',
                inputs: packBrowserArtifacts(context.inputs),
                settings: context.settings,
            };
            const wire = await page.evaluate(`new Promise((resolve,reject)=>{
          const iframe=document.createElement('iframe');iframe.setAttribute('sandbox','allow-scripts');iframe.srcdoc=${JSON.stringify(taskFrameDocument('a'.repeat(32)))};
          const channel=new MessageChannel();const cleanup=()=>{clearTimeout(timer);channel.port1.close();iframe.remove();};
          const timer=setTimeout(()=>{cleanup();reject(Error('Task frame timeout'));},7000);
          channel.port1.onmessage=({data})=>{if(data.kind==='result'){cleanup();resolve(data.payload);}else if(data.kind==='error'){cleanup();reject(Error(data.detail));}};
          iframe.onload=()=>iframe.contentWindow.postMessage({kind:'lyrelabs-task-init/1',request:${JSON.stringify(request)}},'*',[channel.port2]);document.body.append(iframe);
        })`);
            context.signal.throwIfAborted();
            return unpackBrowserArtifacts(wire);
        },
    });
    const rows = new Map();
    const manager = new TaskRunManager({
        current: () => true,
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
    const models = {
        readFileProject: read,
        invokeTask: async (request, signal) => {
            const handle = manager.start(scope, request, async () => true);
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
    const run = await executeFlow(root, registry, undefined, { inputs: {}, models });
    assert.equal(run.outputs.get(root.nodes[0].id).mean.value, 6);
    assert.equal([...rows.values()][0].parent.rootRun, run.id);
    assert.equal(await page.evaluate('document.querySelectorAll("iframe").length'), 0);
});
console.log(
    'Pinned subflow → real TaskRunManager → actual isolated Chromium JavaScript worker passed',
);
