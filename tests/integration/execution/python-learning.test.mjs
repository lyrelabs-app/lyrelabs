// tests/integration/execution/python-learning.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { snapshotProjectFiles } from '../../../app/src/projects/project-files.js';
import { pythonWorkerSource } from '../../../app/src/recipes/packages/lyrelabs.development-python/browser-runtime.js';
import {
    readPythonLearningProviders,
    readPythonRuntimeExtensions,
} from '../../../app/src/recipes/packages/lyrelabs.development-python/learning-profile.js';
import { pythonPackageManagement } from '../../../app/src/recipes/packages/lyrelabs.development-python/package-authoring.js';

const profile = (value) => new Blob([JSON.stringify(value)], { type: 'application/json' });
const snapshot = (entries) => snapshotProjectFiles({ directories: [], files: new Map(entries) });
test('learning extension is explicitly opted in, independently of simulation and wheels', async () => {
    const plain = await snapshot([]);
    assert.deepEqual(await readPythonLearningProviders(plain), []);
    const enabled = await snapshot([
        ['.lyrelabs/python-learning.json', profile({ schemaVersion: 1, backend: 'webgpu-dense' })],
        ['.lyrelabs/python-simulations.json', profile({ schemaVersion: 1, providers: ['mujoco'] })],
    ]);
    const providers = await readPythonRuntimeExtensions(enabled);
    assert.deepEqual(
        providers.map((p) => p.id),
        ['mujoco', 'webgpu-dense'],
    );
    const learning = await providers[1].prepare(new AbortController().signal);
    const module = await new Function(`return ${learning.workerSetup}`)();
    let registered;
    await module({
        registerJsModule: (name, value) => {
            registered = { name, value };
        },
    });
    assert.equal(registered.name, '_lyrelabs_learning');
    assert.equal(typeof registered.value.create, 'function');
    assert.doesNotThrow(() => new Function(pythonWorkerSource([learning])));
    const packages = await pythonPackageManagement.inspect(enabled);
    assert.deepEqual(
        packages.runtimeModules.map((m) => m.name),
        ['mujoco', 'WebGPU dense math'],
    );
    const invalid = await snapshot([
        [
            '.lyrelabs/python-learning.json',
            profile({ schemaVersion: 1, backend: 'webgpu-dense', script: 'arbitrary code' }),
        ],
    ]);
    await assert.rejects(readPythonLearningProviders(invalid), /Unsupported/);
});

test('private GPU capability supports bounded client round trips and releases late resources', async () => {
    const { serveDenseWebGPU, denseWebGPUClient } = await import(
        '../../../app/src/domains/learning/webgpu-dense.js'
    );
    const channel = new MessageChannel();
    let closes = 0;
    const release = serveDenseWebGPU(channel.port1, async () => ({
        backend: 'webgpu',
        software: true,
        async multiply(a, b, rows, inner, columns) {
            if (a.length !== rows * inner || b.length !== inner * columns)
                throw Error('Shape mismatch');
            return new Float32Array([a[0] * b[0]]);
        },
        close() {
            closes++;
        },
    }));
    try {
        const create = denseWebGPUClient(channel.port2),
            gpu = await create();
        assert.deepEqual(
            await gpu.multiply(new Float32Array([3]), new Float32Array([4]), 1, 1, 1),
            new Float32Array([12]),
        );
        await assert.rejects(
            gpu.multiply(new Float32Array([3]), new Float32Array([4]), 1, 2, 1),
            /Shape mismatch/,
        );
        await assert.rejects(create(), /already open/);
        gpu.close();
        await assert.rejects(
            gpu.multiply(new Float32Array([3]), new Float32Array([4]), 1, 1, 1),
            /unavailable/,
        );
        const second = await create();
        assert.equal(second.software, true);
        release();
        assert.equal(closes, 2);
    } finally {
        release();
        channel.port2.close();
    }
    await assert.rejects(denseWebGPUClient()(), /managed browser task/);
    const other = new MessageChannel();
    let complete, requested;
    const started = new Promise((resolve) => {
        requested = resolve;
    });
    const stop = serveDenseWebGPU(
        other.port1,
        () =>
            new Promise((resolve) => {
                complete = resolve;
                requested();
            }),
    );
    other.port2.postMessage({ kind: 'open', id: 1 });
    await started;
    stop();
    complete({
        close() {
            closes++;
        },
    });
    await Promise.resolve();
    assert.equal(closes, 3);
    other.port2.close();
});
