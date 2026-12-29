// tests/contracts/platform/walkthrough-packaging.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
    pythonCandidates,
    resolvePackagingPython,
} from '../../../scripts/examples/lib/packaging-python.mjs';

test('walkthrough packaging accepts legacy Python 3.6/3.7 and modern Python', () => {
    for (const version of ['3.6.15', '3.7.17', '3.12.16', '3.14.0']) {
        assert.deepEqual(
            resolvePackagingPython({ env: {}, platform: 'linux', probe: () => version }),
            {
                command: 'python3',
                args: [],
                version,
            },
        );
    }
});

test('walkthrough packaging discovers alternate interpreters without overriding PYTHON', () => {
    const selected = resolvePackagingPython({
        env: {},
        platform: 'linux',
        probe: (command) =>
            command === 'python3' ? '3.5.10' : command === 'python3.12' ? '3.12.16' : undefined,
    });
    assert.equal(selected.command, 'python3.12');
    assert.deepEqual(pythonCandidates({ PYTHON: '/custom path/python3' }), [
        { command: '/custom path/python3', args: [] },
    ]);
    assert.throws(
        () => resolvePackagingPython({ env: { PYTHON: 'legacy-python' }, probe: () => '3.5.10' }),
        /PYTHON="legacy-python".*Python 3.6/,
    );
    assert.deepEqual(
        resolvePackagingPython({
            env: {},
            platform: 'win32',
            probe: (command, args) => (command === 'py' && args[0] === '-3' ? '3.11.9' : undefined),
        }),
        { command: 'py', args: ['-3'], version: '3.11.9' },
    );
});

const run = (...args) =>
    spawnSync(process.execPath, ['scripts/examples/projects/build-walkthroughs.mjs', ...args], {
        encoding: 'utf8',
        env: {
            ...process.env,
            PYTHON: '/nonexistent-lyrelabs-python',
            CHROMIUM: '/nonexistent-lyrelabs-browser',
            FFMPEG: '/nonexistent-lyrelabs-ffmpeg',
        },
        timeout: 15000,
    });

test('listing available plans requires neither Python nor capture tools', () => {
    const result = run('--list');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /photographic-inspection-starter/);
});

test('invalid Python fails prior to Chromium capture', () => {
    const result = run('--project', 'photographic-inspection-starter');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /compatible interpreter/);
    assert.doesNotMatch(result.stderr, /No working Chromium|CHROMIUM=/);
    assert.doesNotMatch(result.stdout, /Captured |LyreLabs ·/);
});

test('package-only validates selection before invoking Python or capture tools', () => {
    const unknown = run('--package-only', '--project', 'missing-capture');
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /Unknown example capture/);
    const inspect = run('--package-only', '--inspect');
    assert.notEqual(inspect.status, 0);
    assert.match(inspect.stderr, /cannot be combined/);
});

test('walkthrough media uses the native file budget and counts unique content', (t) => {
    let python;
    try {
        python = resolvePackagingPython();
    } catch {
        t.skip('Python not available for archive contract tests');
        return;
    }
    const result = spawnSync(
        python.command,
        [
            ...python.args,
            '-c',
            `
import sys
sys.path.insert(0, 'scripts/examples/lib')
import project_examples as p
assert p.portable_project_limit('PROJECT_FILE_LIMIT') > 32 * 1024 * 1024
# Use tiny test budgets to exercise the boundaries without allocating large videos.
p.portable_project_limit = lambda name: {'PROJECT_FILE_LIMIT': 4, 'PROJECT_TREE_LIMIT': 6}[name]
p.validate_walkthrough_tree({'a': ('video/webm', b'1234'), 'b': ('video/webm', b'1234'), 'c': ('image/png', b'12')})
for tree, expected in [
    ({'a': ('video/webm', b'12345')}, 'file exceeds'),
    ({'a': ('video/webm', b'1234'), 'b': ('video/webm', b'123')}, 'content exceeds'),
]:
    try:
        p.validate_walkthrough_tree(tree)
    except ValueError as exc:
        assert expected in str(exc), str(exc)
    else:
        raise AssertionError('Expected budget violation')
`,
        ],
        { encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('capture plans attach media by step only to the published copy', (t) => {
    let python;
    try {
        python = resolvePackagingPython();
    } catch {
        t.skip('Python not available for archive contract tests');
        return;
    }
    const result = spawnSync(
        python.command,
        [
            ...python.args,
            '-c',
            `
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, 'scripts/examples/lib')
import project_examples as p
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    p.WALKTHROUGH_SOURCES = root
    p.WALKTHROUGH_MEDIA = root / 'media'
    source = root / 'trial.json'
    guide = {'steps': [{'id':'unrelated'}, {'id':'result'}]}
    source.write_text(json.dumps(guide))
    clip = {'stepId':'result', 'path':'trace.webm', 'alt':'Probe response'}
    (root / 'trial.capture.json').write_text(json.dumps({'project':'trial', 'clips':[clip]}))
    clean = p.walkthrough_tree('trial')
    assert list(clean) == ['walkthrough.json']
    assert p.walkthrough_tree('trial', include_media=True, allow_partial=True) == clean
    try:
        p.walkthrough_tree('trial', include_media=True)
    except ValueError as exc:
        assert 'Missing or invalid' in str(exc)
    else:
        raise AssertionError('Missing recording was ignored')
    media = root / 'media/trial'
    translated = media / 'variants/light/de'
    translated.mkdir(parents=True)
    (media / 'trace.webm').write_bytes(b'canonical')
    (translated / 'trace.webm').write_bytes(b'localised')
    (media / 'unused.webm').write_bytes(b'not referenced')
    tree = p.walkthrough_tree('trial', include_media=True)
    assert set(tree) == {'trace.webm', 'variants/light/de/trace.webm', 'walkthrough.json'}
    assert tree['variants/light/de/trace.webm'] == ('video/webm', b'localised')
    first, second = json.loads(tree['walkthrough.json'][1])['steps']
    assert 'media' not in first
    assert second['media'] == {'path':'trace.webm','alt':'Probe response','loop':True,'autoplay':True}
    assert p.walkthrough_tree('trial') == clean
    assert json.loads(source.read_text()) == guide
`,
        ],
        { encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
});
