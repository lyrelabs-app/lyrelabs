// tests/unit/models/neural-ppo.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { testPython } from '../../helpers/test-python.mjs';

test('reference PPO gradients match finite differences, truncation bootstraps and learned control improves', (context) => {
    const python = testPython(context);
    if (!python) return;
    const numpy = spawnSync(python, ['-c', 'import numpy'], { encoding: 'utf8' });
    if (numpy.status !== 0) {
        context.skip('NumPy required for reference Python learning tests');
        return;
    }
    const result = spawnSync(
        python,
        ['-B', new URL('../../helpers/python/python-ppo-driver.py', import.meta.url).pathname],
        { encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.match(result.stdout, /actual learned control checks passed/);
});

test('CartPole retained policy loads existing weights and preserves them across episode resets', (context) => {
    const python = testPython(context);
    if (!python) return;
    if (spawnSync(python, ['-c', 'import numpy']).status !== 0) {
        context.skip('NumPy required for policy inference tests');
        return;
    }
    const result = spawnSync(
        python,
        [
            '-B',
            new URL('../../helpers/python/python-cartpole-policy-driver.py', import.meta.url)
                .pathname,
        ],
        { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.match(result.stdout, /previous checkpoint passed/);
});

test('CartPole learns full-angle recovery and retains the best evaluated actor on resume', (context) => {
    const python = testPython(context);
    if (!python) return;
    if (spawnSync(python, ['-c', 'import numpy']).status !== 0) {
        context.skip('NumPy required for numerical recovery fixture');
        return;
    }
    const result = spawnSync(
        python,
        [
            '-B',
            new URL('../../helpers/python/python-cartpole-recovery-driver.py', import.meta.url)
                .pathname,
        ],
        {
            encoding: 'utf8',
            timeout: 60000,
            env: { ...process.env, OPENBLAS_NUM_THREADS: '1' },
        },
    );
    assert.equal(result.status, 0, result.stdout + (result.stderr || result.error?.message || ''));
    assert.match(result.stdout, /learned recovery, best actor and checkpoint resume passed/);
});
