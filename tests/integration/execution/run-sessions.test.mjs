// tests/integration/execution/run-sessions.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultSchedule, trainTabular } from '../../../app/src/domains/simulation/learning.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { controlRun, runCheckpoint } from '../../../app/src/flows/run-control.js';
import { gridScenario } from '../../../app/src/recipes/packages/lyrelabs.environment-grid/nodes.js';
import { drawScene } from '../../../app/src/recipes/packages/lyrelabs.simulation/scene-rendering.js';
import {
    cancelRunSession,
    disposeRunScope,
    finishRunSession,
    runSessions,
    startRunSession,
    toggleRunPause,
    updateRunOutputs,
    updateRunProgress,
} from '../../../app/src/workspace/state/run-sessions.js';

const scope = { userId: 'test-run-sessions', projectId: 'test-training' };
test('shared run retains outputs on pause, prevents duplicate workflow runs and wakes cancelled waiters', async () => {
    const controller = new AbortController();
    const id = startRunSession({ scope, title: 'Training', workflowKey: 'training', controller });
    try {
        assert.throws(
            () =>
                startRunSession({
                    scope,
                    title: 'Duplicate',
                    workflowKey: 'training',
                    controller: new AbortController(),
                }),
            /already/,
        );
        const outputs = [{ id: 'loss', title: 'Loss', artifact: { type: 'number', value: 1 } }];
        const nodes = new Map([['train', { loss: outputs[0].artifact }]]);
        updateRunOutputs(id, outputs, undefined, nodes);
        nodes.clear();
        assert.equal(
            runSessions.snapshot.sessions.find((run) => run.id === id).nodeOutputs.get('train').loss
                .value,
            1,
        );
        toggleRunPause(id);
        let resumed = false;
        const waiting = runCheckpoint(controller.signal).then(() => {
            resumed = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(resumed, false);
        assert.equal(runSessions.snapshot.sessions.find((run) => run.id === id).outputs, outputs);
        toggleRunPause(id);
        await waiting;
        toggleRunPause(id);
        const cancelled = assert.rejects(runCheckpoint(controller.signal), { name: 'AbortError' });
        cancelRunSession(id);
        await cancelled;
        finishRunSession(id);
        assert.equal(runSessions.snapshot.sessions.find((run) => run.id === id).state, 'cancelled');
    } finally {
        disposeRunScope(scope);
    }
});
test('pending progress preserves committed dashboard data and skips duplicate notifications', () => {
    const id = startRunSession({
        scope,
        title: 'Staged training',
        controller: new AbortController(),
    });
    try {
        const outputs = [{ id: 'loss', title: 'Loss', artifact: { type: 'number', value: 1 } }];
        const candidates = [
            {
                id: 'model',
                name: 'Model',
                asset: {
                    name: 'weights',
                    mime: 'application/octet-stream',
                    blob: new Blob(['weights']),
                },
            },
        ];
        const nodes = new Map([['train', { loss: outputs[0].artifact }]]);
        updateRunOutputs(id, outputs, candidates, nodes);
        updateRunProgress(id, 1, 2, 'Rollout');
        const before = runSessions.snapshot;
        for (let i = 0; i < 1000; i++) updateRunProgress(id, 1, 2, 'Rollout');
        assert.equal(runSessions.snapshot, before);
        updateRunProgress(id, 1, 2, 'Optimize');
        const run = runSessions.snapshot.sessions.find((value) => value.id === id);
        assert.equal(run.outputs, outputs);
        assert.equal(run.candidates, candidates);
        assert.equal(run.nodeOutputs.get('train').loss, outputs[0].artifact);
        assert.equal(run.progress.stage, 'Optimize');
    } finally {
        disposeRunScope(scope);
    }
});
test('cooperative training pause/resume preserves deterministic learned weights', async () => {
    const defaults = createNodeRegistry().get('grid.configure', 1).defaults;
    const maze = gridScenario({
        ...defaults,
        mode: 'manual',
        width: 4,
        height: 4,
        starts: '[0]',
        goals: '[15]',
        walls: '[5,6,9]',
        'random-start': false,
        'max-steps': 60,
    });
    const options = { episodes: 400, alpha: 0.4, gamma: 0.95, epsilon: 0.5, seed: 42 };
    const schedule = {
        ...defaultSchedule,
        maxTransitions: 24000,
        minEpisodes: 400,
        targetSuccess: 1,
    };
    const baseline = await trainTabular(maze, options, new AbortController().signal, { schedule });
    const abort = new AbortController(),
        control = controlRun(abort.signal);
    control.pause();
    let finished = false;
    const pending = trainTabular(maze, options, abort.signal, { schedule }).then((result) => {
        finished = true;
        return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(finished, false);
    control.resume();
    const actual = await pending;
    assert.deepEqual(actual.policy, baseline.policy);
    assert.deepEqual(actual.metrics, baseline.metrics);
});
test('scene updates retain static and moving entity DOM nodes', () => {
    class Element {
        children = [];
        parent = null;
        style = {};
        setAttribute() {}
        removeAttribute() {}
        remove() {
            if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
            this.parent = null;
        }
        append(...items) {
            for (const item of items) this.insertBefore(item, null);
        }
        replaceChildren(...items) {
            for (const item of [...this.children]) item.remove();
            this.append(...items);
        }
        insertBefore(item, before) {
            if (item === before) return;
            item.remove();
            this.children.splice(
                before ? this.children.indexOf(before) : this.children.length,
                0,
                item,
            );
            item.parent = this;
        }
    }
    const old = globalThis.document;
    globalThis.document = { createElementNS: () => new Element() };
    try {
        const svg = new Element(),
            wall = { id: 'wall', kind: 'rect', x: 0, y: 0, x2: 0.5, y2: 0.5, color: '#888' },
            agent = { ...wall, id: 'agent', color: '#0a0' };
        drawScene(svg, [wall, agent]);
        const [staticShape, dynamicShape] = svg.children[1].children;
        drawScene(svg, [wall, { ...agent, x: 0.2 }]);
        assert.equal(svg.children[1].children[0], staticShape);
        assert.equal(svg.children[1].children[1], dynamicShape);
        drawScene(svg, [wall]);
        assert.equal(svg.children[1].children.length, 1);
    } finally {
        if (old === undefined) delete globalThis.document;
        else globalThis.document = old;
    }
});
test('source training executes an inspectable Flow and shares its live outputs, including warm starts', async () => {
    const { startTabularPreviewTraining } = await import(
        '../../../app/src/recipes/packages/lyrelabs.simulation/training-run.js'
    );
    const { sampleScope } = await import('../../../app/src/flows/sample.js');
    const { isPolicy } = await import('../../../app/src/domains/simulation/learning.js');
    const scenario = {
        version: 1,
        environment: 'grid-world',
        environmentVersion: 1,
        seed: 42,
        maxSteps: 60,
        config: { width: 4, height: 4, starts: [0], goals: [15], walls: [5, 6, 9] },
    };
    const source = {
        name: 'maze.simulation.json',
        mime: 'application/json',
        blob: new Blob([JSON.stringify(scenario)]),
    };
    const read = (id) => runSessions.snapshot.sessions.find((run) => run.id === id);
    const published = [];
    const unsubscribe = runSessions.subscribe((snapshot) => {
        const run = snapshot.sessions.at(-1);
        if (run?.state === 'running' && run.outputs.length) published.push(run);
    });
    try {
        const first = startTabularPreviewTraining(source, scenario);
        const policy = await first.result;
        assert.ok(isPolicy(policy));
        assert.ok(
            published.some((run) => run.id === first.id && run.nodeOutputs.get('train')?.episode),
        );
        assert.equal(read(first.id).workflow.flow.group, 'training');
        assert.equal(read(first.id).result.document.id, read(first.id).workflow.flow.id);
        assert.ok(read(first.id).candidates.length);
        const second = startTabularPreviewTraining(source, scenario, policy);
        assert.ok(isPolicy(await second.result));
        assert.ok(read(second.id).workflow.flow.edges.some((edge) => edge.in === 'initial-policy'));
        assert.ok(read(second.id).outputs.some((output) => output.id === 'train:episode'));
    } finally {
        unsubscribe();
        disposeRunScope(sampleScope());
    }
});
