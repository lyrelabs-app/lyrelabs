// scripts/publish.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { rsyncDestination } from './rsync.mjs';

const [mode, ...args] = process.argv.slice(2);
const { values } = parseArgs({
    args,
    options: {
        'dry-run': { type: 'boolean' },
        pages: { type: 'boolean' },
        destination: { type: 'string' },
        endpoint: { type: 'string' },
    },
});
const root = resolve(import.meta.dirname, '..');
const site = join(root, 'dist/site');
const dry = values['dry-run'];
if (!existsSync(join(site, 'lyrelabs/index.html'))) throw Error('Run build:full:apps first.');
let bytes = 0;
const sections = new Map();
const paths = [];
const groups = new Set();
for (const path of readdirSync(site, { recursive: true })) {
    const stat = lstatSync(join(site, path));
    if (stat.isDirectory()) continue;
    if (
        !stat.isFile() ||
        path.endsWith('.capture.json') ||
        /(^|[/\\])\.(git|env)([./\\]|$)/.test(path)
    )
        throw Error('Unexpected release entry ' + path);
    if (mode === 'pages' && stat.size >= 100 * 1024 ** 2)
        throw Error('File exceeds the GitHub upload limit. Use publish:site for ' + path);
    if (mode === 'media') {
        // Projects include their catalogue, checksums and versioned archives.
        const group = /^(docs\/[\w-]+\/media|[\w-]+\/examples\/projects)\//.exec(
            path.replaceAll('\\', '/'),
        )?.[1];
        if (!group) continue;
        groups.add(group);
    }
    if (mode === 'measure') {
        const parts = path.replaceAll('\\', '/').split('/');
        const name = parts.slice(0, parts[0] === 'docs' ? 2 : 1).join('/');
        sections.set(name, (sections.get(name) ?? 0) + stat.size);
    }
    paths.push(path);
    bytes += stat.size;
}
if (!paths.length) throw Error('No release files found for ' + mode);
console.log(paths.length, 'files,', Math.ceil(bytes / 1024 ** 2), 'MiB');
if (mode === 'measure') {
    for (const [name, size] of [...sections].sort()) console.log(name, size, 'bytes');
    console.log('Total', bytes, 'bytes');
    if (values.pages && bytes >= 1_000_000_000)
        throw Error('Site exceeds the GitHub Pages limit of 1 GB.');
} else if (mode === 'site' || mode === 'media') {
    const dest = values.destination;
    if (!dest || dest.startsWith('-'))
        throw Error('Provide --destination user@host:/path/ or s3://bucket/release/');
    if (dest.startsWith('s3://')) {
        if (!/^s3:\/\/[a-z0-9.-]+(?:\/[^?#]*)?$/u.test(dest)) throw Error('Invalid S3 destination');
        if (values.endpoint) {
            const url = new URL(values.endpoint);
            if (url.protocol !== 'https:' || url.href !== url.origin + '/')
                throw Error('Use an HTTPS endpoint without credentials or a path');
        }
        for (const group of mode === 'site' ? [''] : groups) {
            const destination = dest.replace(/\/?$/, '/') + (group ? group + '/' : '');
            execFileSync(
                'aws',
                [
                    's3',
                    'sync',
                    join(site, group),
                    destination,
                    '--no-follow-symlinks',
                    ...(values.endpoint ? ['--endpoint-url', values.endpoint] : []),
                    ...(dry ? ['--dryrun'] : []),
                ],
                { stdio: 'inherit' },
            );
        }
    } else {
        if (values.endpoint) throw Error('Only S3 destinations support --endpoint');
        const { target, options } = rsyncDestination(dest);
        execFileSync(
            'rsync',
            [
                '-aH',
                '--chmod=D755,F644',
                '--checksum',
                ...options,
                '--delay-updates',
                '--itemize-changes',
                ...(mode === 'media' ? ['--from0', '--files-from=-'] : []),
                ...(dry ? ['--dry-run'] : []),
                '--',
                site + '/',
                target,
            ],
            {
                input: mode === 'media' ? paths.join('\0') + '\0' : undefined,
                stdio: ['pipe', 'inherit', 'inherit'],
            },
        );
    }
} else if (mode === 'pages') {
    if (bytes >= 1_000_000_000) throw Error('Site exceeds the Pages limit. Use publish:site.');
    if (dry) process.exit(0);
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const remote = git('remote', 'get-url', 'origin');
    const branch = 'refs/heads/gh-pages';
    const old = git('ls-remote', remote, branch).split(/\s/)[0];
    const dir = mkdtempSync(join(tmpdir(), 'lyrelabs-pages-'));
    try {
        const stage = (...args) => git('--git-dir=' + dir, '--work-tree=' + site, ...args);
        git('init', '--bare', dir);
        writeFileSync(join(site, '.nojekyll'), '');
        stage('add', '-f', '--', site);
        const commit = stage('commit-tree', stage('write-tree'), '-m', 'Publish LyreLabs site');
        stage('push', '--force-with-lease=' + branch + ':' + old, remote, commit + ':' + branch);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
} else throw Error('Choose pages, media or site.');
