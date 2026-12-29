import assert from 'node:assert/strict';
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
