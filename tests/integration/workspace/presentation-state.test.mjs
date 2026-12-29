// tests/integration/workspace/presentation-state.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    ModelViewStore,
    modelChoices,
    modelRows,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/model-state.js';
import { TransportStore } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/transport-state.js';

const row = (id, kind, createdAt = '2026-01-01') => ({
    id,
    name: id,
    spec: { kind },
    createdAt,
    sha256: 'a'.repeat(64),
    bytes: 1048576,
});

test('model choices preserve session imports and missing active models, excluding layout graphs', () => {
    const models = [row('visual', 'saliency'), row('layout', 'layout')];
    const choices = modelChoices(
        models,
        'Temporary',
        { value: 'removed', label: 'Active session' },
        'Remote',
    );
    assert.deepEqual(
        choices.map((choice) => choice.value),
        ['baseline', 'visual', 'session-only', 'removed', 'server'],
    );
    assert.equal(
        modelChoices(models, undefined, { value: 'visual', label: 'Active' }).filter(
            (choice) => choice.value === 'visual',
        ).length,
        1,
    );
});

test('model library presentation sorts a copy and distinguishes both loaded roles', () => {
    const models = [row('old', 'saliency'), row('layout', 'layout', '2026-02-01')];
    const result = modelRows(models, ['old', 'layout']);
    assert.deepEqual(
        result.map((item) => item.id),
        ['layout', 'old'],
    );
    assert.deepEqual(
        models.map((item) => item.id),
        ['old', 'layout'],
    );
    assert.ok(result.every((item) => item.description.endsWith('Loaded')));
    assert.ok(modelRows(models, ['layout'])[1].description.endsWith('Saved'));
});

test('model presentation notifies subscribers only for changed state and preserves snapshots', () => {
    const store = new ModelViewStore();
    const original = store.snapshot;
    const states = [];
    const unsubscribe = store.subscribe((state) => states.push(state));
    store.update({ busy: true });
    store.update({ busy: true });
    store.update({ selected: 'server', busy: false });
    assert.equal(states.length, 2);
    assert.equal(original.selected, 'baseline');
    assert.equal(states[0].busy, true);
    assert.equal(store.snapshot.selected, 'server');
    unsubscribe();
    store.update({ reading: true });
    assert.equal(states.length, 2);
});

test('scientific transport keeps exploration and playback independent and resets with stimulus', () => {
    const store = new TransportStore();
    store.begin('video', true);
    assert.equal(store.snapshot.playing, true);
    store.update({ exploring: true });
    store.update({ playing: false });
    assert.equal(store.snapshot.exploring, true);
    store.begin('pdf', true);
    assert.equal(store.snapshot.playing, false);
    assert.equal(store.snapshot.exploring, false);
    assert.equal(store.snapshot.seekDisabled, true);
});

test('transport scrubber rejects invalid durations and clamps seek positions', () => {
    const store = new TransportStore();
    store.position(5, 2);
    assert.equal(store.snapshot.seekValue, 2);
    store.position(-1, 2);
    assert.equal(store.snapshot.seekValue, 0);
    store.position(NaN, 2);
    assert.equal(store.snapshot.seekValue, 0);
    store.position(1, Infinity);
    assert.equal(store.snapshot.seekDisabled, true);
    assert.equal(store.snapshot.seekMax, 1);
});
