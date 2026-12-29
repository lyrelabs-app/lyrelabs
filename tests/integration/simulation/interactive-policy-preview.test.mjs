// tests/integration/simulation/interactive-policy-preview.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { BrowserSimulationSession } from '../../../app/src/domains/simulation/browser-session.js';
import { EpisodeReplay } from '../../../app/src/domains/simulation/replay.js';
import { moveScenarioEntity, resetScenario } from '../../../app/src/domains/simulation/runtime.js';
import { provider } from '../../../app/src/recipes/packages/lyrelabs.simulation-native/simulation-provider.js';
import { SessionClock } from '../../../app/src/viewers/session-clock.js';

const signal = new AbortController().signal;
const fixture = JSON.parse(
    readFileSync(
        new URL('../../../examples/sources/fixtures/grid-learning.json', import.meta.url),
        'utf8',
    ),
);
const scenario = fixture.scene;
const layout = fixture.workflow.flows
    .find((flow) => flow.group === 'environment')
    .nodes.find((node) => node.id === 'randomize').settings;
scenario.config.definition.resetLayout = {
    entities: JSON.parse(layout.entities),
    from: layout.from,
    to: layout.to,
    minimumDistance: layout['minimum-distance'],
};

test('new samples reuse the provider and reset the same seed reproducibly', async () => {
    let created = 0;
    const session = new BrowserSimulationSession({
        ...provider,
        create(...args) {
            created++;
            return provider.create(...args);
        },
    });
    try {
        const preview = (spec, action, reset) =>
            session.preview(spec, action, reset, signal, undefined, undefined, true);
        const a = await preview(scenario, undefined, true);
        await preview(scenario, 1, false);
        const b = await preview(scenario, undefined, true);
        assert.deepEqual(a.snapshot, b.snapshot);
        const next = await preview({ ...scenario, seed: scenario.seed + 1 }, undefined, true);
        assert.equal(created, 1);
        assert.notDeepEqual(a.snapshot.state, next.snapshot.state);
        assert.equal(next.snapshot.scenario.seed, scenario.seed + 1);
    } finally {
        session.dispose();
    }
});

test('native scene intervention respects authored colliders and leaves seed and counters intact', async () => {
    const session = new BrowserSimulationSession(provider);
    try {
        const result = await session.preview(
            scenario,
            undefined,
            true,
            signal,
            undefined,
            undefined,
            true,
        );
        const initial = result.snapshot;
        assert.ok(session.previewEntities.includes('entity-agent'));
        const design = scenario.config.definition;
        const wall = design.entities.find((e) => e.components.collider?.solid && e.id !== 'agent');
        const [x, y] = initial.state.positions[design.entities.indexOf(wall)];
        assert.equal(
            session.movePreviewEntity(
                'entity-agent',
                [(x + 0.5) / design.width, (y + 0.5) / design.height],
                signal,
            ),
            undefined,
        );
        let moved;
        for (let y = 0; y < design.height && !moved; y++)
            for (let x = 0; x < design.width && !moved; x++)
                moved = session.movePreviewEntity(
                    'entity-agent',
                    [(x + 0.5) / design.width, (y + 0.5) / design.height],
                    signal,
                );
        assert.ok(moved);
        assert.notDeepEqual(moved.snapshot.state, initial.state);
        assert.equal(moved.snapshot.step, initial.step);
        assert.equal(moved.snapshot.scenario.seed, initial.scenario.seed);
        const next = await session.preview(scenario, 0, false, signal, undefined, undefined, true);
        assert.equal(next.snapshot.step, 1);
        await session.advance(scenario, undefined, true, signal);
        assert.deepEqual(session.previewEntities, []);
        assert.equal(session.movePreviewEntity('entity-agent', [0.5, 0.5], signal), undefined);
    } finally {
        session.dispose();
    }
});

test('moving a terminal sample preserves the current episode and reopens it', () => {
    const initial = resetScenario(scenario);
    const terminal = { ...initial, step: 12, terminated: true, totalReward: 2, reward: 1 };
    let moved;
    for (let y = 0; y < 8 && !moved; y++)
        for (let x = 0; x < 8 && !moved; x++)
            moved = moveScenarioEntity(terminal, 'entity-agent', [(x + 0.5) / 8, (y + 0.5) / 8]);
    assert.ok(moved);
    assert.equal(moved.terminated, false);
    assert.equal(moved.step, 12);
    assert.equal(moved.totalReward, 2);
});

test('rate changes reanchor playback without jumps and preserve pauses and seeks', () => {
    let now = 0;
    const clock = new SessionClock(() => now);
    clock.configurePlayback(10000);
    clock.startPlayback();
    now = 500;
    clock.setPlaybackRate(2);
    assert.equal(clock.snapshot.positionMs, 500);
    now = 1000;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 1500);
    clock.pausePlayback();
    now = 2000;
    clock.setPlaybackRate(0.5);
    assert.equal(clock.snapshot.positionMs, 1500);
    clock.seekPlayback(2000);
    clock.startPlayback();
    now = 3000;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 2500);
    clock.ordinal(4, 8);
    assert.equal(clock.snapshot.playbackRate, 0.5);
    clock.reset();
    assert.equal(clock.snapshot.playbackRate, 0.5);
});

test('recorded native episode keeps random access and logical cadence', async () => {
    const session = new BrowserSimulationSession(provider);
    try {
        await session.advance(scenario, undefined, true, signal);
        let result;
        for (let i = 0; i < 3; i++) {
            result = await session.advance(scenario, 0, false, signal);
            if (result.snapshot.terminated) break;
        }
        const replay = new EpisodeReplay(result.episode);
        assert.equal(replay.stepMs, 50);
        assert.equal((await replay.seek(replay.length, signal)).step, replay.length);
        assert.equal((await replay.seek(0, signal)).step, 0);
    } finally {
        session.dispose();
    }
});
