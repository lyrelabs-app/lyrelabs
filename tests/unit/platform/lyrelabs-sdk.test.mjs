// tests/unit/platform/lyrelabs-sdk.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Metrics } from '../../../packages/lyrelabs-sdk/index.js';

test('metric events, bounded history, artifacts and figures agree in Python and JS', (t) => {
    const events = [];
    const metrics = new Metrics((event) => events.push(event), 2);
    metrics.log({ loss: 1 }, 1);
    metrics.log({ loss: 0.5 }, 2);
    metrics.log({ loss: 0.25, accuracy: null }, 3);
    assert.throws(() => metrics.log({ loss: 2 }, 3));
    assert.throws(() => metrics.log({ loss: Infinity }, 4));
    const expected = {
        events,
        history: metrics.history,
        artifact: metrics.artifact(),
        figure: metrics.figure('Training', [['loss', 'Loss']], 'Loss'),
    };
    const result = spawnSync(
        'python3',
        [
            '-B',
            '-c',
            `
import json
from lyrelabs import Metrics
events = []
metrics = Metrics(events.append, 2)
metrics.log({'loss': 1}, 1)
metrics.log({'loss': 0.5}, 2)
metrics.log({'loss': 0.25, 'accuracy': None}, 3)
for values, step in [({'loss': 2}, 3), ({'loss': float('inf')}, 4)]:
    try:
        metrics.log(values, step)
    except ValueError:
        continue
    raise AssertionError('Invalid metric was accepted')
print(json.dumps(dict(events=events, history=metrics.history, artifact=metrics.artifact(), figure=metrics.figure('Training', [('loss', 'Loss')], 'Loss'))))
`,
        ],
        {
            encoding: 'utf8',
            env: {
                ...process.env,
                PYTHONPATH: fileURLToPath(
                    new URL(
                        '../../../packages/lyrelabs-sdk/lyrelabs-1.0.0-py3-none-any.whl',
                        import.meta.url,
                    ),
                ),
            },
        },
    );
    if (result.error?.code === 'ENOENT') return t.skip('Python unavailable');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
});
