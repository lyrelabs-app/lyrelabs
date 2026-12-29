import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { rsyncDestination } from './rsync.mjs';

test('SSH URLs use rsync over SSH with a separate port and a protected path', () => {
    assert.deepEqual(rsyncDestination('ssh://alice@server:2022/srv/new%20site/'), {
        target: 'alice@server:/srv/new site/',
        options: ['--protect-args', '-e', 'ssh -p 2022'],
    });
    for (const dest of ['user@host:/site', '/srv/local/'])
        assert.deepEqual(rsyncDestination(dest), { target: dest, options: [] });
});

test('reject credentials, ambiguous destinations and option injection', () => {
    for (const dest of [
        'ssh://user:password@server/site',
        'ssh://host',
        'ssh://-option/site',
        'ssh://host/site?secret',
        'ssh://host/%00',
        'https://host/site',
    ])
        assert.throws(() => rsyncDestination(dest));
});

test('the configured SSH identity and host checks survive a custom port', () => {
    const command = 'ssh -i /tmp/key -o StrictHostKeyChecking=yes';
    const { options } = rsyncDestination('ssh://user@host:2222/site/', command);
    assert.equal(options.at(-1), command + ' -p 2222');
});

test('publishing makes staged assets readable and skips unchanged content', async (t) => {
    if (spawnSync('rsync', ['--version']).error?.code === 'ENOENT') return t.skip('Requires rsync');
    const root = await mkdtemp(join(tmpdir(), 'publish-site-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const scripts = join(root, 'scripts');
    await mkdir(scripts);
    for (const file of ['publish.mjs', 'rsync.mjs'])
        await copyFile(join(import.meta.dirname, file), join(scripts, file));
    const source = join(root, 'dist/site/lyrelabs');
    const dest = join(root, 'public');
    const published = join(dest, 'lyrelabs/vendor/runtime.wasm');
    await mkdir(join(source, 'vendor'), { recursive: true, mode: 0o700 });
    await writeFile(join(source, 'index.html'), 'App');
    await writeFile(join(source, 'vendor/runtime.wasm'), 'data', { mode: 0o600 });
    const publish = () =>
        execFileSync(process.execPath, [
            join(scripts, 'publish.mjs'),
            'site',
            '--destination',
            dest,
        ]);
    publish();
    assert.equal((await stat(join(dest, 'lyrelabs/vendor'))).mode & 0o777, 0o755);
    const file = await stat(published);
    assert.equal(file.mode & 0o777, 0o644);
    await chmod(join(dest, 'lyrelabs/vendor'), 0o700);
    await utimes(published, 1, 1);
    publish();
    assert.equal((await stat(join(dest, 'lyrelabs/vendor'))).mode & 0o777, 0o755);
    assert.equal((await stat(published)).ino, file.ino);
});
