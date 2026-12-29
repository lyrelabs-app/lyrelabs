// tests/examples/flows/workspace-controls.test.mjs
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { parseSingleFlowSource, singleFlowSource } from '../../../app/src/flows/code.js';
import { executeAcceptedFlow } from '../../../app/src/flows/execution.js';
import { updateSettings, validateGraph } from '../../../app/src/flows/graph.js';
import { temporalNodeKinds } from '../../../app/src/flows/temporal-program.js';
import {
    dispatchWorkspaceControl,
    parseWorkspaceControls,
    protocolControlFlows,
    simulationControlFlows,
    simulationWorkspaceControls,
    workspaceControlsFor,
} from '../../../app/src/flows/workspace-controls.js';
import {
    importEnvironmentBundle,
    prepareEnvironmentPublication,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/bundle.js';
import { bindWorkspaceControls } from '../../../app/src/viewers/renderers/workspace-controls.js';

const signal = () => new AbortController().signal;
const context = { inputs: {} };
const registry = createNodeRegistry();
const mark = (id) => ({ id, kind: 'action', action: { name: 'emit', args: { label: id } } });
const node = (id, root, x) => ({
    id,
    type: `flow.${root.kind}`,
    version: 1,
    x,
    y: 0,
    settings: { program: JSON.stringify({ version: 1, root }) },
});
test('registered control constructs share the ordinary registry, source format and executor', async () => {
    for (const { kind, category } of temporalNodeKinds) {
        const def = registry.resolve({ type: `flow.${kind}`, version: 1 });
        assert(def);
        assert.equal(def.category, category);
        assert(def.validateSettings(def.defaults));
    }
    const f = {
        schemaVersion: 1,
        id: 'ordinary-controls',
        name: 'Ordinary controls',
        nodes: [
            node('start', mark('start'), 0),
            node('wait', { id: 'wait', kind: 'wait', clock: 'run-ms', duration: 0 }, 200),
            node('repeat', { id: 'repeat', kind: 'repeat', count: 2, body: mark('tick') }, 400),
        ],
        edges: [
            { id: 'next', from: 'start', out: 'trace', to: 'wait', in: 'previous' },
            { id: 'repeat-next', from: 'wait', out: 'trace', to: 'repeat', in: 'previous' },
        ],
    };
    for (const mode of ['json', 'typescript']) {
        const restored = parseSingleFlowSource(singleFlowSource(f, mode), mode, registry, f.id);
        assert.deepEqual(
            restored.nodes.map((n) => n.type),
            f.nodes.map((n) => n.type),
        );
        const run = await executeAcceptedFlow(restored, registry, signal(), context);
        assert.equal(
            run.outputs.get('repeat').trace.value.trace.filter((t) => t.kind === 'action').length,
            2,
        );
    }
    const changed = updateSettings(f, registry, 'start', {
        program: JSON.stringify({
            version: 1,
            root: { id: 'sequence', kind: 'sequence', children: [mark('start')] },
        }),
    });
    assert.equal(changed.nodes[0].type, 'flow.sequence');
    assert.deepEqual(changed.edges, f.edges);
    assert.equal(validateGraph(changed, registry).errors.length, 0);
});
test('ordinary command graphs are user-dispatched and preflight every direct grant', async () => {
    const flows = protocolControlFlows('example');
    const controls = parseWorkspaceControls([...flows].reverse(), 'example', registry);
    assert.equal(controls.length, 6);
    assert.equal(controls[0].flow.id, flows[0].id);
    await assert.rejects(
        executeAcceptedFlow(flows[0], registry, signal(), context),
        /explicit user dispatch/,
    );
    let count = 0;
    await dispatchWorkspaceControl(
        controls[0],
        registry,
        new Map([
            [
                'protocol.run',
                () => {
                    count++;
                },
            ],
        ]),
        signal(),
    );
    assert.equal(count, 1);
    const chained = structuredClone(flows[0]);
    chained.nodes.push({
        ...chained.nodes[1],
        id: 'second',
        settings: { capability: 'protocol.save' },
    });
    chained.edges.push({
        id: 'second-edge',
        from: 'action',
        out: 'completed',
        to: 'second',
        in: 'trigger',
    });
    const [control] = parseWorkspaceControls([chained], 'example', registry);
    await assert.rejects(
        dispatchWorkspaceControl(
            control,
            registry,
            new Map([
                [
                    'protocol.run',
                    () => {
                        count++;
                    },
                ],
            ]),
            signal(),
        ),
        /Unavailable workspace capability/,
    );
    assert.equal(count, 1);
    const order = [];
    await dispatchWorkspaceControl(
        control,
        registry,
        new Map([
            ['protocol.run', () => order.push('run')],
            ['protocol.save', () => order.push('save')],
        ]),
        signal(),
    );
    assert.deepEqual(order, ['run', 'save']);
    assert.throws(() => parseWorkspaceControls([flows[0], flows[0]], 'example', registry));
    assert.throws(() => parseWorkspaceControls(flows, 'other', registry));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        dispatchWorkspaceControl(
            controls[0],
            registry,
            new Map([['protocol.run', () => count++]]),
            controller.signal,
        ),
    );
    assert.equal(count, 1);
});
test('timeline command adapter has no execution until dispatch, checks current grants and aborts', async () => {
    const controls = parseWorkspaceControls(
        protocolControlFlows('example').slice(0, 1),
        'example',
        registry,
    );
    let calls = 0,
        available = true,
        changes = 0;
    const errors = [];
    const controller = new AbortController();
    let settled;
    const completed = new Promise((resolve) => {
        settled = resolve;
    });
    const bound = bindWorkspaceControls(
        controls,
        registry,
        new Map([
            [
                'protocol.run',
                {
                    available: () => available,
                    invoke: () => {
                        calls++;
                    },
                },
            ],
        ]),
        controller.signal,
        () => {
            changes++;
            if (changes === 2) settled();
        },
        (e) => errors.push(e),
    );
    const play = bound.command('play');
    assert.equal(calls, 0);
    assert.equal(play.slot, 'play');
    available = false;
    assert(bound.command('play').disabled);
    play.invoke();
    assert.equal(calls, 0);
    available = true;
    play.invoke();
    await completed;
    assert.equal(calls, 1);
    assert.equal(changes, 2);
    assert.deepEqual(errors, []);
    controller.abort();
    assert(bound.command('play').disabled);
    play.invoke();
    assert.equal(calls, 1);
});
test('semantic timeline slots reject duplicates and select exact or unique family bindings', () => {
    const f = simulationControlFlows('maze', true, 'grid-world');
    assert.equal(parseWorkspaceControls(f, 'maze', registry).length, 11);
    assert.equal(simulationWorkspaceControls('grid-world', f).target, 'maze');
    assert.equal(simulationWorkspaceControls('grid-world', f, 'other').flows.length, 0);
    assert.throws(
        () =>
            simulationWorkspaceControls('grid-world', [
                ...f,
                ...simulationControlFlows('other', false, 'grid-world'),
            ]),
        /Multiple/,
    );
    assert.throws(
        () => parseWorkspaceControls([...f, { ...f[0], id: 'duplicate' }], 'maze', registry),
        /Duplicate timeline control slot/,
    );
    const extension = structuredClone(f[0]);
    extension.id = 'extra';
    extension.nodes[0].settings.slot = 'extension';
    assert.equal(parseWorkspaceControls([...f, extension], 'maze', registry).length, 12);
});
test('all standalone experiment packages contain targeted ordinary command Flows that survive publication', async () => {
    const dir = new URL('../../../examples/imports/environments/', import.meta.url);
    const names = (await readdir(dir)).filter((n) => n.endsWith('.lenv'));
    assert.equal(names.length, 11);
    for (const name of names) {
        const bundle = await importEnvironmentBundle(
            new Blob([await readFile(new URL(name, dir))]),
            'commands',
        );
        for (const design of bundle.designs) {
            assert.equal(
                parseWorkspaceControls(
                    workspaceControlsFor(design.draft.flow.id, bundle.flows),
                    design.draft.flow.id,
                    registry,
                ).length,
                6,
                name,
            );
        }
        const published = await prepareEnvironmentPublication(bundle);
        for (const design of bundle.designs) {
            const id = `environment-${design.source.id}`;
            assert.equal(
                parseWorkspaceControls(workspaceControlsFor(id, published.flows), id, registry)
                    .length,
                6,
                name,
            );
        }
    }
});
test('all migrated gallery projects publish valid timeline command slots through the ordinary archive reader', async () => {
    const { readArchive } = await import('../../../app/src/projects/archive.js');
    const { readLaboratoryArchive } = await import(
        '../../../app/src/projects/laboratory-archive.js'
    );
    const { parseRecipe } = await import('../../../app/src/recipes/catalogue.js');
    const ids = [
        'conditional-fade-starter',
        'composed-maze-starter',
        'continuous-arena-starter',
        'continuous-learning-starter',
        'cooperative-grid-starter',
        'godot-articulated-arm-browser-starter',
        'godot-articulated-arm-starter',
        'godot-browser-starter',
        'godot-project-starter',
        'godot-starter',
        'grid-learning-starter',
        'mujoco-browser-starter',
        'mujoco-humanoid',
        'mujoco-project-starter',
        'mujoco-shadow-hand',
        'mujoco-slider-crank',
        'mujoco-starter',
        'psychopy-stroop-data-starter',
        'rapier-browser-starter',
        'rapier-project-starter',
        'rapier-starter',
        'road-driving-starter',
        'scheduled-cue-starter',
        'sensor-navigation-starter',
        'vector-navigation-starter',
        'web-component-response-starter',
    ];
    for (const id of ids) {
        const files = await readArchive(
            new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
        );
        const [project] = JSON.parse(await files.get('projects.json').text());
        const lab = await readLaboratoryArchive(files, project.id);
        const { flows } = parseRecipe(JSON.stringify(lab.workflow), registry);
        const buttons = flows.flatMap((f) => f.nodes.filter((n) => n.type === 'ui.button'));
        assert(buttons.length >= 5, id);
        for (const target of new Set(buttons.map((n) => n.settings.target))) {
            const controls = parseWorkspaceControls(
                workspaceControlsFor(target, flows),
                target,
                registry,
            );
            const slots = new Set(controls.map((c) => c.slot));
            for (const slot of ['play', 'stop', 'record', 'download'])
                assert(slots.has(slot), `${id}: ${slot}`);
            if (buttons.some((b) => b.settings.target === target && b.settings.simulation))
                assert(slots.has('step'), id);
            else
                assert(
                    flows.some((f) => f.id === target),
                    `${id}: unresolved exact target`,
                );
            if (slots.has('train'))
                for (const slot of [
                    'train-latest',
                    'train-selected',
                    'train-open',
                    'explore',
                    'extension',
                ])
                    assert(slots.has(slot), `${id}: ${slot}`);
        }
    }
});
