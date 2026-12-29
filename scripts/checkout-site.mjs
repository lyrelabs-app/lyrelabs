// scripts/checkout-site.mjs
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { repositories, version } from './site-repositories.mjs';

const owner = process.env.GITHUB_REPOSITORY_OWNER;
if (!process.env.GITHUB_ACTIONS || !/^[a-z\d-]+$/i.test(owner))
    throw Error('Run this checkout in the site workflow.');
const keys = JSON.parse(process.env.LYRELABS_DEPLOY_KEYS || '{}');
delete process.env.LYRELABS_DEPLOY_KEYS;
const root = resolve(import.meta.dirname, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'site-keys-'));
const versions = { lyrelabs: version };

function git(name, ...args) {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    if (keys[name]) {
        const identity = join(scratch, name);
        writeFileSync(identity, keys[name], { mode: 0o600 });
        env.GIT_SSH_COMMAND =
            'ssh -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -i ' +
            identity;
    }
    return execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
}
try {
    for (const name of repositories) {
        if (!/^[a-z\d_.-]+$/i.test(name) || name.startsWith('.')) throw Error('Invalid repository');
        const host = keys[name] ? 'git@github.com:' : 'https://github.com/';
        git(
            name,
            'clone',
            '--quiet',
            '--depth=1',
            '--filter=blob:none',
            '--no-checkout',
            host + owner + '/' + name + '.git',
            name,
        );
        versions[name] = JSON.parse(git(name, '-C', name, 'show', 'HEAD:package.json')).version;
    }
    const stamp = createHash('sha256').update(JSON.stringify(versions)).digest('hex');
    const previous = process.env.SITE_VERSION_URL;
    let deployed = '';
    if (previous && process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
        const response = await fetch(previous, { signal: AbortSignal.timeout(15000) });
        if (response.ok) deployed = (await response.text()).trim();
        else if (response.status !== 404)
            throw Error('Cannot check deployed versions: ' + response.status);
    }
    const changed = deployed !== stamp;
    appendFileSync(process.env.GITHUB_OUTPUT, 'changed=' + changed + '\nstamp=' + stamp + '\n');
    if (changed) {
        for (const name of repositories)
            git(name, '-C', name, 'checkout', '--quiet', '--detach', 'HEAD');
    }
} finally {
    rmSync(scratch, { force: true, recursive: true });
}
