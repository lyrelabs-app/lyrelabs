// tests/integration/viewers/spatial-numeric-controls.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BrowserSimulationSession } from '../../../app/src/domains/simulation/browser-session.js';
import { mountActionControls } from '../../../app/src/recipes/packages/lyrelabs.simulation/action-controls.js';
import { mountNumericControl } from '../../../app/src/viewers/renderers/numeric-controls.js';

function element(tag) {
    return {
        tag,
        dataset: {},
        children: [],
        value: '',
        disabled: false,
        classList: { add() {} },
        get valueAsNumber() {
            return this.value === '' ? NaN : Number(this.value);
        },
        setAttribute() {},
        append(...children) {
            this.children.push(...children);
        },
        replaceChildren(...children) {
            this.children = children;
        },
    };
}
function withDocument(run) {
    const original = globalThis.document;
    globalThis.document = { createElement: element };
    try {
        run();
    } finally {
        if (original === undefined) delete globalThis.document;
        else globalThis.document = original;
    }
}
const inputs = (root) =>
    root.children.flatMap((child) => (child.tag === 'input' ? [child] : inputs(child)));
test('shared spatial fields synchronize controls, clamp bounds and restore invalid input', () =>
    withDocument(() => {
        const root = element('div');
        let edits = 0;
        const control = mountNumericControl(
            root,
            { name: 'Joint', lower: -1, upper: 2, initial: 0.25 },
            () => {
                edits++;
            },
        );
        const [slider, number] = inputs(root);
        assert.equal(edits, 0);
        assert.equal(slider.value, '0.25');
        slider.value = '1.5';
        slider.oninput();
        assert.equal(control.read(), 1.5);
        assert.equal(number.value, '1.5');
        number.value = '20';
        number.onchange();
        assert.equal(control.read(), 2);
        assert.equal(slider.value, '2');
        number.value = '';
        number.onchange();
        assert.equal(number.value, '2');
        assert.equal(edits, 2);
        control.set(-0.5);
        assert.equal(control.read(), -0.5);
        assert.equal(edits, 2);
        control.disable(true);
        assert.ok(slider.disabled && number.disabled);
    }));
test('unbounded URDF coordinates remain numeric, and fixed ranges stay disabled', () =>
    withDocument(() => {
        const root = element('div');
        const control = mountNumericControl(
            root,
            { name: 'Continuous joint', initial: 0 },
            () => {},
        );
        const [number] = inputs(root);
        assert.equal(inputs(root).length, 1);
        number.value = '8';
        number.onchange();
        assert.equal(control.read(), 8);
        const locked = mountNumericControl(
            root,
            { name: 'Locked', lower: 1, upper: 1, initial: 1 },
            () => {},
        );
        locked.disable(false);
        assert.ok(
            inputs(root)
                .slice(1)
                .every((input) => input.disabled),
        );
    }));
test('simulation control edits and neutral reset notify exactly once, preserving action order', () =>
    withDocument(() => {
        const root = element('div');
        const changes = [];
        const read = mountActionControls(
            root,
            { kind: 'single', space: { kind: 'box', low: [-1, 2], high: [1, 4] } },
            [],
            () => changes.push(read()),
        );
        assert.deepEqual(read(), [0, 2]);
        const [first, firstNumber, second, secondNumber] = inputs(root);
        assert.equal(firstNumber.dataset.captureKey, '0');
        assert.equal(secondNumber.dataset.captureKey, '1');
        first.value = '.75';
        first.oninput();
        second.value = '3';
        second.oninput();
        root.children.at(-1).onclick();
        assert.deepEqual(changes, [
            [0.75, 2],
            [0.75, 3],
            [0, 2],
        ]);
    }));
test('terminal preview can reset and use a changed action without altering the original horizon or recording', async () => {
    const seen = [];
    const scenario = {
        version: 1,
        environment: 'fixture',
        environmentVersion: 1,
        seed: 0,
        maxSteps: 1,
        config: {},
    };
    const space = { kind: 'single', space: { kind: 'box', low: [-1], high: [1] } };
    let state = 0;
    const observation = () => ({
        state: [state],
        scene: [],
        actionSpace: space,
        reward: 0,
        terminated: false,
        truncated: false,
    });
    const session = new BrowserSimulationSession({
        id: 'fixture',
        name: 'Fixture',
        accepts: () => true,
        async create() {
            return {
                reset() {
                    state = 0;
                    return observation();
                },
                step(action) {
                    seen.push(action);
                    state += action[0];
                    return observation();
                },
                dispose() {},
            };
        },
    });
    const signal = new AbortController().signal;
    try {
        await session.preview(scenario, undefined, true, signal);
        assert.equal(
            (await session.preview(scenario, [0], false, signal)).snapshot.truncated,
            true,
        );
        await session.preview(scenario, [0.8], false, signal);
        assert.deepEqual(seen, [[0]]);
        await session.preview(scenario, undefined, true, signal);
        const result = await session.preview(scenario, [0.8], false, signal);
        assert.deepEqual(result.snapshot.state, [0.8]);
        assert.equal(result.episode, undefined);
        assert.equal(result.snapshot.scenario.maxSteps, 1);
        await session.advance(scenario, undefined, true, signal);
        const recorded = await session.advance(scenario, [0.5], false, signal);
        assert.deepEqual(recorded.episode.actions, [[0.5]]);
    } finally {
        session.dispose();
    }
});
