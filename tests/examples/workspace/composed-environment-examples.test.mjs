// tests/examples/workspace/composed-environment-examples.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { isEpisode, runEpisode } from '../../../app/src/domains/simulation/episode.js';
import { isPolicy, trainTabular } from '../../../app/src/domains/simulation/learning.js';
import { EpisodeReplay } from '../../../app/src/domains/simulation/replay.js';
import {
    resetScenario,
    resolveEnvironment,
    stepScenario,
} from '../../../app/src/domains/simulation/runtime.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import { isTemporalTrace } from '../../../app/src/flows/temporal-artifact.js';
import { installedPluginIds, pluginActions } from '../../../app/src/plugin-host/catalogue.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import {
    authoredEnvironmentFlow,
    environmentBehaviourWorkflow,
    readEnvironmentProject,
    reviseEnvironmentFlow,
    saveEnvironmentProject,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/authoring.js';
import {
    emptyDesign,
    isDesign,
    makeScenario,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/definition.js';
import { composeFixedGrid } from '../../../app/src/recipes/packages/lyrelabs.environment-grid/composition.js';
import { gridScenario } from '../../../app/src/recipes/packages/lyrelabs.environment-grid/nodes.js';
import { viewport } from '../../../app/src/recipes/packages/lyrelabs.simulation/viewport.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { emptyPresentation } from '../../../app/src/viewers/session-presentation.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

const registry = createNodeRegistry(),
    signal = () => new AbortController().signal;
async function example(id) {
    const files = await readArchive(
        new Blob([
            await readFile(
                id === 'stroop-experiment-starter'
                    ? 'tests/fixtures/legacy-stroop-experiment.zip'
                    : `examples/projects/${id}/${id}.zip`,
            ),
        ]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text());
    const root = `projects/${project.id}/lyrelabs/`;
    const lab = await readLaboratoryArchive(files, project.id);
    const [history] = await readProjectFileArchive(files, `${root}file-projects/`);
    const [data] = await projectDatasets(files, root);
    const metadata = data.records[0].assets[0];
    const asset = { ...metadata, blob: projectAsset(files, root, metadata.hash) };
    const snapshot = history.snapshots.find((s) => s.revision === history.head.revision);
    const context = {
        inputs: { sample: { type: 'asset', value: asset } },
        models: {
            async readFileProject(id, revision) {
                assert.equal(id, history.head.id);
                assert.equal(revision, snapshot.revision);
                return snapshot;
            },
        },
    };
    const scenario = JSON.parse(await asset.blob.text());
    assert.deepEqual(await readEnvironmentProject(snapshot), {
        design: scenario.config.definition,
        seed: scenario.seed,
        maxSteps: scenario.maxSteps,
    });
    assert(viewport.supports(asset));
    for (const flow of lab.workflow.flows)
        assert.deepEqual(validateGraph(flow, registry).errors, []);
    const authored = environmentBehaviourWorkflow(
        scenario.config.definition,
        history.head.id,
        snapshot.revision,
    );
    if (
        !lab.workflow.flows[0].nodes.some((node) =>
            ['environment.study-loop', 'simulation.provider-routine'].includes(node.type),
        )
    )
        assert.deepEqual(
            lab.workflow.flows[0],
            authoredEnvironmentFlow(scenario.config.definition, history.head.id, snapshot.revision),
        );
    const rebuilt = await executeFlow(authored, registry, signal(), context);
    assert.deepEqual(
        JSON.parse(await rebuilt.outputs.get('export').asset.value.blob.text()),
        scenario,
    );
    const prefs = files.get(`${root}explorer.json`);
    return {
        lab,
        scenario,
        context,
        snapshot,
        preferences: prefs ? JSON.parse(await prefs.text()) : undefined,
    };
}

test('bounded state updates are ordered, deterministic, validated and included in exact policy keys', async () => {
    const d = emptyDesign();
    d.variables.push({ id: 'counter', name: 'Counter', min: 0, max: 2, initial: 0, random: false });
    d.rules = [
        {
            id: 'count',
            action: null,
            condition: { kind: 'always' },
            effect: { kind: 'add-variable', variable: 'counter', value: 1 },
        },
        {
            id: 'bonus',
            action: null,
            condition: { kind: 'variable', variable: 'counter', operator: 'gte', value: 2 },
            effect: { kind: 'reward', value: 1 },
        },
    ];
    const scenario = makeScenario(d, 42, 3);
    const zero = resetScenario(scenario),
        one = stepScenario(zero, 0),
        two = stepScenario(one, 0),
        three = stepScenario(two, 0);
    assert.deepEqual(
        [zero, one, two, three].map((s) => s.state.variables.counter),
        [0, 1, 2, 2],
    );
    assert.deepEqual([one.reward, two.reward, three.reward], [0, 1, 1]);
    const env = resolveEnvironment(scenario);
    assert.notEqual(
        env.stateKey(scenario.config, zero.state),
        env.stateKey(scenario.config, one.state),
    );
    assert(!env.validateState(scenario.config, { ...zero.state, variables: { counter: 3 } }));
    assert(
        !env.validateState(scenario.config, { ...zero.state, variables: { counter: 0, extra: 1 } }),
    );
    const saved = await saveEnvironmentProject(d, 42, 3);
    const graph = environmentBehaviourWorkflow(d, 'counter-example', saved.revision);
    const run = await executeFlow(graph, registry, signal(), {
        inputs: {},
        models: { readFileProject: async () => saved },
    });
    assert.deepEqual(JSON.parse(await run.outputs.get('export').asset.value.blob.text()), scenario);
    const node = registry.get('environment.configure-variable', 1);
    const modified = await node.execute(
        { scenario: { type: 'simulation.scenario', value: scenario } },
        {
            ...node.defaults,
            variable: 'counter',
            name: 'Counter',
            min: 0,
            max: 2,
            initial: 1,
            random: false,
        },
        signal(),
        { inputs: {} },
    );
    assert.equal(resetScenario(modified.scenario.value).state.variables.counter, 1);
    assert.equal(resetScenario(scenario).state.variables.counter, 0);
    d.rules[0].effect.variable = 'missing';
    assert(!isDesign(d));
});

test('fixed-grid conversion preserves movements, collisions, rewards and termination; rejects unsupported semantics', async () => {
    const { scenario, lab, context } = await example('composed-maze-starter');
    const flow = lab.workflow.flows.find((f) => f.id === 'generate-composed-maze');
    const settings = flow.nodes.find((n) => n.type === 'grid.configure').settings;
    const original = gridScenario(settings);
    assert.deepEqual(composeFixedGrid(original), scenario);
    const run = await executeFlow(flow, registry, signal(), context);
    assert.deepEqual(JSON.parse(await run.outputs.get('export').asset.value.blob.text()), scenario);
    const queue = [[resetScenario(original), resetScenario(scenario)]];
    const seen = new Set();
    let goal = false;
    while (queue.length) {
        const [a, b] = queue.shift();
        const cell = a.state[0];
        if (seen.has(cell) || a.terminated || a.truncated) continue;
        seen.add(cell);
        for (let action = 0; action < 5; action++) {
            const x = stepScenario(a, action),
                y = stepScenario(b, action);
            assert.deepEqual(y.state.positions[0], [
                x.state[0] % original.config.width,
                Math.floor(x.state[0] / original.config.width),
            ]);
            assert.equal(y.reward, x.reward);
            assert.equal(y.terminated, x.terminated);
            assert.equal(y.truncated, x.truncated);
            goal ||= x.terminated;
            queue.push([x, y]);
        }
    }
    assert(goal);
    assert.throws(
        () => composeFixedGrid({ ...original, config: { ...original.config, randomStart: true } }),
        /fixed single-agent/,
    );
    assert.throws(
        () =>
            composeFixedGrid({
                ...original,
                config: { ...original.config, collisionReward: -0.5 },
            }),
        /shared step\/collision/,
    );
    const runTraining = await trainTabular(
        scenario,
        { episodes: 8, alpha: 0.5, gamma: 0.9, epsilon: 0.5, seed: 2 },
        signal(),
    );
    assert(isPolicy(runTraining.policy));
});

test('Stroop archive runs and scores all stimulus conditions without the authoring plugin', async () => {
    assert.deepEqual(installedPluginIds([]), []);
    assert.deepEqual(pluginActions('explore.home', []), []);
    const { scenario, lab } = await example('stroop-experiment-starter');
    const colors = ['#a31515', '#087d26', '#174db9', '#806400'];
    const seen = new Set();
    for (let seed = 0; seed < 100 && seen.size < 8; seed++) {
        const trial = { ...scenario, seed },
            initial = resetScenario(trial);
        const condition = initial.state.variables.trial;
        seen.add(condition);
        assert.deepEqual(resetScenario(trial), initial);
        const words = initial.scene.filter((p) => p.id === 'entity-stimulus');
        assert.equal(words.length, 1);
        assert.equal(words[0].kind, 'text');
        const correct = colors.indexOf(words[0].color);
        assert(correct >= 0);
        assert.equal(words[0].label === ['RED', 'GREEN', 'BLUE', 'YELLOW'][correct], condition < 4);
        for (let response = 0; response < 4; response++) {
            const final = stepScenario(initial, response);
            assert(final.terminated);
            assert(!final.truncated);
            assert.equal(final.state.variables.response, response);
            assert.equal(final.state.variables.accuracy, Number(response === correct));
            assert.equal(final.reward, Number(response === correct));
        }
        const episode = await runEpisode(trial, [correct], signal());
        assert(isEpisode(episode));
        assert.deepEqual(await new EpisodeReplay(episode).seek(1, signal()), episode.final);
    }
    assert.equal(seen.size, 8);
    const environment = lab.workflow.flows[0];
    assert.equal(
        lab.workflow.flows.filter((f) => !f.nodes.some((n) => n.type === 'ui.button')).length,
        1,
    );
    assert.equal(
        lab.workflow.flows.filter((f) => f.nodes.some((n) => n.type === 'ui.button')).length,
        0,
    );
    assert.equal(environment.group, 'environment');
    assert.equal(
        environment.nodes.find((n) => n.type === 'environment.study-loop').settings.rounds,
        40,
    );
    assert.equal(scenario.config.definition.study, undefined);
    const episode = await runEpisode(scenario, [0], signal());
    const recorded = {
        name: 'response.episode.json',
        mime: 'application/json',
        blob: new Blob([JSON.stringify(episode)], { type: 'application/json' }),
    };
    const annotation = {
        id: 'response-note',
        assetHash: await hashBlob(recorded.blob),
        geometry: { type: 'note' },
        label: 'Response interval',
        ordinal: 0,
        endOrdinal: 1,
    };
    const row = await createViewerSession(
        recorded,
        [annotation],
        'Stroop response',
        undefined,
        emptyPresentation(),
    );
    row.id = 'stroop-design';
    const restored = await unpackSession(await packSession(row));
    assert.deepEqual(restored.viewer.annotations.items, [annotation]);
    const sample = await viewerSessionSample(restored);
    assert.deepEqual(
        await new EpisodeReplay(JSON.parse(await sample.blob.text())).seek(1, signal()),
        episode.final,
    );

    const invalid = structuredClone(scenario.config.definition);
    invalid.entities.find((e) => e.id === 'stimulus').components['variable-presentation'].variable =
        'missing';
    assert(!isDesign(invalid));
});

test('sensor navigation archive executes reset observations, actuation, scoring and replay without the authoring plugin', async () => {
    const { scenario, lab, context } = await example('sensor-navigation-starter');
    const initial = resetScenario(scenario);
    assert.deepEqual(initial.state.variables, { distance: 6, contact: 0 });
    const sensorFlow = lab.workflow.flows.find((f) => f.id === 'sensor-rollout');
    const authored = JSON.parse(sensorFlow.nodes.find((n) => n.id === 'rollout').settings.program);
    assert.equal(Object.keys(authored.behaviors).length, 1);
    assert.equal(authored.root.children.filter((b) => b.kind === 'call').length, 6);
    const result = await executeFlow(sensorFlow, registry, signal(), context);
    const episode = result.outputs.get('rollout').episode.value;
    const legacy = await runEpisode(scenario, [0, 0, 0, 0, 0, 0], signal());
    assert.deepEqual(episode.actions, legacy.actions);
    assert.deepEqual(episode.rewards, legacy.rewards);
    assert.deepEqual(episode.final, legacy.final);
    assert(isTemporalTrace(result.outputs.get('rollout').trace.value));
    assert.deepEqual(
        result.outputs
            .get('rollout')
            .trace.value.trace.filter((t) => t.action === 'engine.step')
            .map((t) => t.block),
        Array.from({ length: 6 }, (_, i) => `call-${i + 1}.advance-1`),
    );
    assert.deepEqual(
        result.outputs.get('rollout').observations.value.observations.map((o) => o.step),
        [0, 1, 2, 3, 4, 5, 6],
    );
    assert(isEpisode(episode));
    assert.equal(episode.actions.length, 6);
    assert(episode.final.terminated);
    assert.deepEqual(episode.final.state.variables, { distance: 0, contact: 1 });
    assert.equal(episode.final.reward, 1);
    assert(viewport.supports(result.outputs.get('export').asset.value));
    const replay = new EpisodeReplay(episode);
    for (let step = 0; step <= 6; step++)
        assert.equal((await replay.seek(step, signal())).state.variables.distance, 6 - step);
});

test('scheduled cue archive executes and replays repeated visibility changes without the authoring plugin', async () => {
    const { lab, context, scenario } = await example('scheduled-cue-starter');
    assert.equal(
        lab.workflow.flows.filter((f) => !f.nodes.some((n) => n.type === 'ui.button')).length,
        1,
    );
    assert.equal(
        lab.workflow.flows.filter((f) => f.nodes.some((n) => n.type === 'ui.button')).length,
        11,
    );
    assert.ok(
        scenario.config.definition.rules.every((rule) => !rule.schedule && rule.event !== 'tick'),
    );
    let manual = resetScenario(scenario);
    manual = stepScenario(manual, 0);
    manual = stepScenario(manual, 0);
    assert.equal(manual.state.variables.visible, 0);
    assert.equal(stepScenario(manual, 1).state.variables.visible, 1);
    const result = await executeFlow(lab.workflow.flows[0], registry, signal(), context);
    const episode = result.outputs.get('rollout').episode.value;
    assert(isEpisode(episode));
    assert(episode.final.terminated);
    assert.equal(episode.actions.length, 8);
    assert.deepEqual(
        result.outputs
            .get('rollout')
            .trace.value.trace.filter((t) => t.clock === 'step')
            .map((t) => t.observed),
        [2, 4, 6, 8],
    );
    assert.deepEqual(
        result.outputs.get('rollout').observations.value.observations.map((t) => t.step),
        [0, 1, 2, 3, 4, 5, 6, 7, 8],
    );
    const replay = new EpisodeReplay(episode);
    const visibility = [0, 0, 1, 1, 0, 0, 1, 1, 0];
    for (let step = 0; step <= 8; step++) {
        const snapshot = await replay.seek(step, signal());
        assert.equal(snapshot.step, step);
        assert.equal(snapshot.state.clock, undefined);
        assert.equal(snapshot.state.variables.visible, visibility[step]);
        assert.equal(
            snapshot.scene.some((p) => p.id === 'entity-cue'),
            !!visibility[step],
        );
    }
    assert(!lab.workflow.flows.some((f) => f.group === 'experiment'));
    assert(viewport.supports(result.outputs.get('export').asset.value));
});

test('vector navigation example trains and records using ordinary Flows and replays raw vector actions', async () => {
    const { scenario, lab, context } = await example('vector-navigation-starter');
    const start = resetScenario(scenario);
    const env = resolveEnvironment(scenario);
    assert.deepEqual(
        env.continuous.dimensions(scenario.config).map((d) => d.id),
        ['move-x', 'move-y'],
    );
    for (const row of env.continuous.policyFeatures(scenario.config, start.state)) {
        assert(Math.abs(row[0] - 4 / 9) < 1e-12);
        assert(Math.abs(row[1] - 2 / 5) < 1e-12);
    }
    const result = await executeFlow(
        lab.workflow.flows.find((f) => f.id === 'vector-rollout'),
        registry,
        signal(),
        context,
    );
    const episode = result.outputs.get('rollout').episode.value;
    const legacy = await runEpisode(
        scenario,
        [
            [1, 1],
            [1, 1],
            [1, 0],
            [1, 0],
        ],
        signal(),
    );
    assert.deepEqual(episode.actions, legacy.actions);
    assert.deepEqual(episode.rewards, legacy.rewards);
    assert.deepEqual(episode.final, legacy.final);
    assert(isTemporalTrace(result.outputs.get('rollout').trace.value));
    assert.deepEqual(
        result.outputs.get('rollout').observations.value.observations.map((o) => o.step),
        [0, 1, 2, 3, 4],
    );
    assert(episode.final.terminated);
    assert.deepEqual(await new EpisodeReplay(episode).seek(4, signal()), episode.final);
    const train = lab.workflow.flows.find((f) => f.id === 'vector-train');
    const trained = await executeFlow(train, registry, signal(), context);
    assert.deepEqual(trained.outputs.get('train')['continuous-policy'].value.dimensions, [
        'move-x',
        'move-y',
    ]);
    assert(isEpisode(trained.outputs.get('rollout').episode.value));
});

test('Stroop live Flow accepts new keyboard and mouse responses and randomizes blank intervals', async () => {
    const { lab, context, preferences } = await example('stroop-experiment-starter');
    const processor = `workflow:${JSON.stringify([lab.workflow.id, lab.workflow.version, 'environment-environment-design'])}`;
    assert.equal(preferences.liveSession, true);
    assert.deepEqual(preferences.liveProcessors, [processor]);
    assert.deepEqual(preferences.liveSlotRoutes[processor], {
        keyboard: 'controls.keyboard',
        mouse: 'controls.mouse',
    });
    assert.equal(preferences.liveViews[0].output, undefined);
    assert.equal(preferences.liveViews[1].renderer, 'graph.plotly@1');
    assert.equal(
        preferences.liveViews[1].output,
        JSON.stringify([processor, 'controls.keyboard', 'progress-plot.figure']),
    );
    const { workflowProcessor, eligibleLiveWorkflow } = await import(
        '../../../app/src/streaming/workflow.js'
    );
    const { snapshot } = await example('stroop-experiment-starter');
    const design = (await readEnvironmentProject(snapshot)).design;
    const authored = environmentBehaviourWorkflow(design, 'test-stroop-variant', snapshot.revision);
    const rules = authored.nodes.filter(
        (n) =>
            n.type === 'environment.behaviour-program' || n.type === 'environment.behaviour-rule',
    );
    assert.equal(rules.length, design.rules.length);
    assert.equal(rules.length, 6);
    assert(
        rules.some(
            (n) =>
                n.type === 'environment.behaviour-program' &&
                JSON.parse(n.settings.rule).effect.kind === 'sequence' &&
                n.settings.rule.includes('"kind":"branch"'),
        ),
    );
    const flow = lab.workflow.flows.find((f) => f.id === 'environment-environment-design');
    assert(eligibleLiveWorkflow(flow, registry));
    const runner = await workflowProcessor(flow, registry, ['text'], {
        openRuntime: () => ({ models: context.models, dispose() {} }),
    }).open(signal());
    let i = 0;
    async function poll(keyboard = {}, mouse = {}) {
        const packet = (id, value) => ({
            sourceId: id,
            sequence: i,
            timeMs: i * 100,
            asset: {
                name: `${id}.json`,
                mime: 'application/json',
                blob: new Blob([JSON.stringify(value)]),
            },
        });
        i++;
        const result = await runner.processSet(
            new Map([
                ['keyboard', packet('keyboard', keyboard)],
                ['mouse', packet('mouse', mouse)],
            ]),
            signal(),
        );
        result.commit?.();
        return result.outputs;
    }
    try {
        const initial = await poll();
        const firstFrame = initial['study.snapshot'].value;
        assert.deepEqual(
            initial['progress-plot.figure'].value.traces.map((t) => t.y),
            [[0], [40]],
        );
        assert(firstFrame.scene.length);
        const records = [],
            intervals = [];
        const first = (await poll({ 'key.ArrowLeft': 1 }))['study.response'].value;
        assert.equal(first.action, 0);
        assert.equal(first.round, 1);
        records.push(first);
        for (let round = 2; round <= 40; round++) {
            let interval = 0;
            for (let j = 0; j < 18; j++) {
                const out = await poll(round === 2 ? { 'key.ArrowLeft': 1 } : {});
                assert.equal(out['study.response'], undefined);
                if (!out['study.snapshot'].value.scene.length) interval++;
            }
            intervals.push(interval);
            const ready = await poll();
            assert.deepEqual(
                ready['progress-plot.figure'].value.traces.map((t) => t.y),
                [[round - 1], [40]],
            );
            const out =
                round === 2
                    ? await poll({}, { 'pointer.x': 0.6, 'button.left': 1 })
                    : await poll({ 'key.ArrowUp': 1 });
            const response = out['study.response'].value;
            assert.equal(response.round, round);
            assert.equal(response.action, round === 2 ? 2 : 1);
            records.push(response);
        }
        assert(new Set(intervals).size > 1);
        assert(intervals.every((i) => i >= 5 && i <= 15));
        assert.equal(records.length, 40);
        assert(
            records.every((record) => typeof record.sampleOutcome === 'boolean' && record.sampleId),
        );
        assert.equal(new Set(records.map((record) => record.sampleId)).size, 40);
        const counts = Array(8).fill(0);
        for (const record of records) counts[record.condition.trial]++;
        assert.deepEqual(counts, Array(8).fill(5));
        for (let i = 0; i < 18; i++) await poll();
        const completed = await poll();
        assert.equal(completed['study.snapshot'].value.scene.length, 0);
        assert.deepEqual(completed['progress-plot.progress'].value, {
            kind: 'collection-progress',
            completed: 40,
            expected: 40,
        });
        assert.deepEqual(
            completed['progress-plot.figure'].value.traces.map((t) => t.y),
            [[40], [40]],
        );
        assert.equal((await poll({ 'key.ArrowRight': 1 }))['study.response'], undefined);
    } finally {
        runner.dispose();
    }
});

test('Stroop example traverses the actual live pipeline', async () => {
    const { lab, context, preferences } = await example('stroop-experiment-starter');
    const { workflowProcessor } = await import('../../../app/src/streaming/workflow.js');
    const { LivePipeline } = await import('../../../app/src/streaming/runtime.js');
    const { keyboardControls, mouseControls } = await import(
        '../../../app/src/streaming/input-controls.js'
    );
    const { parseExplorerPreferences } = await import('../../../app/src/viewers/preferences.js');
    const { declaredLiveOutputs, selectLiveOutput } = await import(
        '../../../app/src/streaming/live-view-outputs.js'
    );
    const { observationStreamKey } = await import(
        '../../../app/src/streaming/preview-observations.js'
    );
    const { encodeObservation, decodeObservation } = await import(
        '../../../app/src/streaming/observation-codec.js'
    );
    const flow = lab.workflow.flows.find((f) => f.id === 'environment-environment-design');
    const prefs = parseExplorerPreferences(preferences);
    const id = prefs.liveProcessors[0];
    const outputs = declaredLiveOutputs(
        flow,
        id,
        registry,
        [keyboardControls, mouseControls],
        prefs.liveSlotRoutes[id],
    );
    const snapshotId = outputs.find((output) => output.type === 'simulation.snapshot').outputId;
    const definition = workflowProcessor(flow, registry, ['text'], {
        id,
        openRuntime: () => ({ models: context.models, dispose() {} }),
    });
    const rows = [],
        errors = [];
    const run = new LivePipeline(
        [{ definition, bindings: preferences.liveSlotRoutes[id], intervalMs: 100 }],
        (row) => rows.push(row),
        (id, error) => errors.push([id, String(error)]),
    );
    try {
        await run.initialize();
        const oldDocument = globalThis.document,
            oldWindow = globalThis.window;
        globalThis.document = new EventTarget();
        globalThis.window = new EventTarget();
        try {
            const origin = performance.now();
            await run.startSources([keyboardControls, mouseControls], {
                bindings: {},
                now: () => performance.now() - origin,
                error: (error) => errors.push(['source', String(error)]),
            });
            for (let i = 0; i < 100 && !rows.length && !errors.length; i++)
                await new Promise((resolve) => setTimeout(resolve, 20));
        } finally {
            run.stop();
            if (oldDocument === undefined) delete globalThis.document;
            else globalThis.document = oldDocument;
            if (oldWindow === undefined) delete globalThis.window;
            else globalThis.window = oldWindow;
        }
        assert.deepEqual(errors, []);
        const snapshot = rows.find(
            (row) =>
                row.artifact?.type === 'simulation.snapshot' && row.artifact.value.scene.length,
        );
        assert(snapshot);
        assert.equal(observationStreamKey(snapshot), snapshotId);
        const history = {
            ...snapshot,
            output: 'other.history',
            artifact: { type: 'json.object', value: { round: 0 } },
        };
        const available = [
            [observationStreamKey(history), history],
            [observationStreamKey(snapshot), snapshot],
        ];
        assert.equal(selectLiveOutput(available, undefined, viewport, 0, false), snapshot);
        assert.equal(selectLiveOutput(available, snapshotId, viewport, 0, false), snapshot);
        assert.equal(selectLiveOutput(available, 'missing', viewport, 0, false), undefined);
        assert.deepEqual(await decodeObservation(await encodeObservation(snapshot)), snapshot);
    } finally {
        run.stop();
    }
});

test('an edited saved environment changes the same Flow identity, execution count, order and input bindings', async () => {
    const { scenario, snapshot, lab } = await example('stroop-experiment-starter');
    const design = structuredClone(scenario.config.definition);
    design.name = 'Revised scene';
    assert(isDesign(design));
    const revised = await saveEnvironmentProject(
        design,
        scenario.seed,
        scenario.maxSteps,
        snapshot,
    );
    const flow = reviseEnvironmentFlow(
        structuredClone(lab.workflow.flows[0]),
        design,
        'environment-design',
        revised.revision,
    );
    const loop = flow.nodes.find((n) => n.id === 'loop');
    Object.assign(loop.settings, {
        rounds: 3,
        order: 'sequential',
        conditions: JSON.stringify([{ trial: 7 }, { trial: 2 }]),
    });
    const controls = flow.nodes.find((n) => n.id === 'keyboard-commands');
    controls.settings.bindings = JSON.stringify(
        ['KeyR', 'KeyG', 'KeyB', 'KeyY'].map((key, i) => ({
            source: `key.${key}`,
            command: `action-${i}`,
            comment: '',
        })),
    );
    flow.nodes = flow.nodes.filter((n) => !['mouse', 'mouse-commands'].includes(n.id));
    flow.edges = flow.edges.filter(
        (e) =>
            !['mouse', 'mouse-commands'].includes(e.from) &&
            !['mouse', 'mouse-commands'].includes(e.to),
    );
    flow.nodes.find((n) => n.id === 'routine-3').settings = {
        minimum: 2,
        maximum: 2,
        blank: false,
    };
    flow.edges = flow.edges.filter(
        (e) => !(e.out === 'frame' && ['routine-1', 'routine-2', 'routine-3'].includes(e.from)),
    );
    for (const [from, to] of [
        ['routine-1', 'routine-3'],
        ['routine-3', 'routine-2'],
        ['routine-2', 'study'],
    ])
        flow.edges.push({ id: `${from}-${to}`, from, out: 'frame', to, in: 'frame' });
    assert.deepEqual(validateGraph(flow, registry).errors, []);
    assert.equal(flow.id, 'environment-environment-design');
    assert.notEqual(revised.revision, snapshot.revision);
    const { workflowProcessor } = await import('../../../app/src/streaming/workflow.js');
    const runner = await workflowProcessor(flow, registry, ['text'], {
        openRuntime: () => ({
            models: {
                readFileProject: async (id, revision) => {
                    assert.equal(id, 'environment-design');
                    assert.equal(revision, revised.revision);
                    return revised;
                },
            },
            dispose() {},
        }),
    }).open(signal());
    let i = 0;
    async function poll(keyboard = {}) {
        const packet = {
            sourceId: 'keyboard',
            sequence: i,
            timeMs: i++ * 100,
            asset: {
                name: 'keyboard.json',
                mime: 'application/json',
                blob: new Blob([JSON.stringify(keyboard)]),
            },
        };
        const r = await runner.processSet(new Map([['keyboard', packet]]), signal());
        r.commit?.();
        return r.outputs;
    }
    try {
        const observed = [];
        for (let round = 0; round < 3; round++) {
            assert((await poll())['study.snapshot'].value.scene.length);
            assert.equal((await poll({ 'key.KeyR': 1 }))['study.response'], undefined);
            assert.equal((await poll())['study.response'], undefined);
            assert.equal((await poll({ 'key.ArrowLeft': 1 }))['study.response'], undefined);
            const response = (await poll({ 'key.KeyR': 1 }))['study.response'].value;
            observed.push(response.condition.trial);
        }
        assert.deepEqual(observed, [7, 2, 7]);
        const completed = await poll();
        assert.equal(completed['study.snapshot'].value.scene.length, 0);
        assert.deepEqual(completed['progress-plot.progress'].value, {
            kind: 'collection-progress',
            completed: 3,
            expected: 3,
        });
        assert.deepEqual(
            completed['progress-plot.figure'].value.traces.map((t) => t.y),
            [[3], [3]],
        );
        assert.equal((await poll({ 'key.KeyG': 1 }))['study.response'], undefined);
    } finally {
        runner.dispose();
    }
});

test('saved scene idle preview is read-only, revision-pinned and matches the routed snapshot', async () => {
    const { lab, context, scenario } = await example('stroop-experiment-starter');
    const { loadLiveOutputPreviews } = await import(
        '../../../app/src/streaming/live-view-outputs.js'
    );
    const flow = lab.workflow.flows[0];
    const before = structuredClone(flow);
    let reads = 0;
    const previews = await loadLiveOutputPreviews(
        flow,
        registry,
        async (id, revision) => {
            reads++;
            return context.models.readFileProject(id, revision);
        },
        signal(),
    );
    assert.equal(reads, 1);
    assert.equal(previews.length, 1);
    assert.equal(previews[0].output, 'study.snapshot');
    assert.equal(previews[0].slot, 'keyboard');
    assert.deepEqual(previews[0].artifact, {
        type: 'simulation.snapshot',
        value: resetScenario(scenario),
    });
    assert.deepEqual(flow, before);
    await assert.rejects(
        loadLiveOutputPreviews(flow, registry, async () => undefined, signal()),
        /revision is unavailable/,
    );
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(
        loadLiveOutputPreviews(flow, registry, context.models.readFileProject, abort.signal),
        { name: 'AbortError' },
    );
});
test('rectangular authored worlds fit viewport without changing deterministic snapshot format', async () => {
    const { sceneExtent } = await import('../../../app/src/domains/simulation/runtime.js');
    const { fitSceneExtent } = await import(
        '../../../app/src/recipes/packages/lyrelabs.simulation/scene-rendering.js'
    );
    const { scenario } = await example('sensor-navigation-starter');
    const snapshot = resetScenario(scenario);
    assert.deepEqual(sceneExtent(snapshot), [9, 5]);
    assert.equal(snapshot.sceneSize, undefined);
    assert.deepEqual(fitSceneExtent(900, 700, sceneExtent(snapshot)), [900, 500]);
    assert.deepEqual(fitSceneExtent(800, 500, [1, 2]), [250, 500]);
});
