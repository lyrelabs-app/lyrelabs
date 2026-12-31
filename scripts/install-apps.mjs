// scripts/install-apps.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { repositories, version } from './site-repositories.mjs';

const root = resolve(import.meta.dirname, '..');
const names = [...repositories, 'lyrelabs-python'];
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const origin = git(root, 'remote', 'get-url', 'origin');
if (!origin.includes('/'))
    throw Error('Clone LyreLabs from the organisation before installing applications.');
const base = origin.slice(0, origin.lastIndexOf('/') + 1);
const target = 'v' + version;
for (const name of names) {
    const path = resolve(root, '..', name);
    if (!existsSync(path) || !readdirSync(path).length) {
        console.log('Cloning', name, target);
        git(root, 'clone', '--branch', target, '--depth', '1', base + name + '.git', path);
    } else if (!existsSync(join(path, '.git'))) {
        throw Error('Expected a Git checkout in ' + path);
    } else if (git(path, 'rev-parse', 'HEAD') !== git(path, 'rev-parse', target + '^{commit}')) {
        throw Error(name + ' is on a different revision. Use a separate directory for ' + target);
    }
}
const cli =
    process.env.npm_execpath ??
    (process.platform === 'win32'
        ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
        : undefined);
const npm = !process.env.npm_execpath || process.env.npm_config_user_agent?.startsWith('npm/');
for (const cwd of [root, resolve(root, '../lyrelabs.github.io')]) {
    const args = npm ? ['ci'] : ['install', '--frozen-lockfile'];
    execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, {
        cwd,
        stdio: 'inherit',
    });
}
