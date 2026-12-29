// tests/contracts/viewers/viewer-regressions.test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { computeSpectrogram, spectrumAt } from '../../../app/src/domains/signals/spectrogram.js';
import { BrowserSimulationSession } from '../../../app/src/domains/simulation/browser-session.js';
import { browserPreviewProvider } from '../../../app/src/domains/simulation/providers.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { squareSceneExtent } from '../../../app/src/recipes/packages/lyrelabs.simulation/scene-rendering.js';
import { automaticViewport } from '../../../app/src/viewers/viewport.js';
import { stageNpmPackage } from '../../../scripts/build/providers.mjs';

const signal = new AbortController().signal;
const asset = (name, mime) => ({ name, mime, blob: new Blob([], { type: mime }) });
const scenario = {
    version: 1,
    environment: 'continuous-arena',
    environmentVersion: 1,
    seed: 42,
    maxSteps: 100,
    config: {
        starts: [
            [0.15, 0.25],
            [0.15, 0.75],
        ],
        goals: [
            [0.8, 0.25],
            [0.8, 0.75],
        ],
        obstacles: [[0.5, 0.5, 0.12]],
        radius: 0.05,
        acceleration: 2,
        maxSpeed: 0.5,
        damping: 0.95,
        stepSeconds: 0.05,
    },
};

test('audio automatically selects the spectrogram without removing transport or replacing video', () => {
    const view = automaticViewport(asset('chirp.wav', 'audio/wav'));
    assert.equal(view.id, 'audio.spectrogram');
    assert.equal(view.canReplacePrimary, true);
    assert.equal(view.retainSourceTransport, true);
    assert.notEqual(automaticViewport(asset('video.mp4', 'video/mp4'))?.id, view.id);
    assert.equal(
        automaticViewport(asset('audio.spectrogram.json', 'application/json')).id,
        view.id,
    );
});

test('standalone browser preview resolves registered providers, and native actions move both agents', async () => {
    for (const [environment, id] of [
        ['godot', 'arena'],
        ['rapier', 'arena'],
        ['mujoco', 'reaching'],
    ]) {
        assert.equal(
            browserPreviewProvider({ ...scenario, environment, config: { id } }).id,
            environment,
        );
        assert.equal(
            browserPreviewProvider({
                ...scenario,
                environment,
                config: { entrypoint: 'scene.xml' },
            }),
            undefined,
        );
    }
    assert.equal(
        browserPreviewProvider({
            ...scenario,
            environment: 'gymnasium',
            config: { id: 'CartPole-v1' },
        }),
        undefined,
    );
    const provider = browserPreviewProvider(scenario);
    assert.deepEqual(provider.actionLabels(scenario), [
        'Agent 1 · X',
        'Agent 1 · Y',
        'Agent 2 · X',
        'Agent 2 · Y',
    ]);
    const session = new BrowserSimulationSession(provider);
    try {
        const initial = await session.advance(scenario, undefined, true, signal);
        const stationary = await session.advance(scenario, [0, 0, 0, 0], false, signal);
        assert.deepEqual(stationary.snapshot.state, initial.snapshot.state);
        const moved = await session.advance(scenario, [1, 0, 1, 0], false, signal);
        assert.ok(
            moved.snapshot.state.every((body, index) => body[0] > initial.snapshot.state[index][0]),
        );
        assert.equal(moved.snapshot.scene.length, 5);
        assert.ok(moved.snapshot.scene.every((p) => p.label));
        assert.equal(squareSceneExtent(1200, 360), 360);
        assert.equal(squareSceneExtent(360, 1200), 360);
    } finally {
        session.dispose();
    }
});

test('FFT slice reports correct frequency bins and exports a table and line graph', async () => {
    const samples = Float32Array.from({ length: 16000 }, (_, i) =>
        Math.sin((2 * Math.PI * 1000 * i) / 16000),
    );
    const value = await computeSpectrogram(samples, 16000, 512, signal);
    const slice = spectrumAt(value, 0.5);
    assert.equal(slice.frequency[slice.db.indexOf(Math.max(...slice.db))], 1000);
    assert.equal(slice.frequency.at(-1), 8000);
    assert.equal(spectrumAt(value, 1).db.length, 257);
    assert.throws(() => spectrumAt(value, 2), /duration/);
    const node = createNodeRegistry().get('audio.spectrum', 1);
    const output = await node.execute(
        { spectrogram: { type: 'audio.spectrogram', value } },
        { seconds: 0.5 },
        signal,
    );
    assert.deepEqual(output.table.value.columns, ['frequency_hz', 'magnitude_dbfs']);
    assert.equal(output.table.value.rows[32][0], '1000');
    assert.equal(output.figure.value.traces[0].x[32], 1000);
});

test('recipe package provisioning stages the exact version and local ESM export', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lyrelabs-vendor-'));
    try {
        const source = join(root, 'source'),
            dest = join(root, 'dest');
        await mkdir(source);
        await writeFile(
            join(source, 'package.json'),
            JSON.stringify({
                name: 'engine-fixture',
                version: '1.0.0',
                type: 'module',
                exports: './entry.js',
            }),
        );
        await writeFile(join(source, 'entry.js'), 'export const engine = 42;');
        await stageNpmPackage(source, dest, {
            package: 'engine-fixture',
            version: '1.0.0',
            exports: 'all',
        });
        assert.equal((await import(pathToFileURL(join(dest, 'index.mjs')).href)).engine, 42);
        await assert.rejects(
            stageNpmPackage(source, dest, { package: 'engine-fixture', version: '2.0.0' }),
            /Unexpected browser package/,
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
