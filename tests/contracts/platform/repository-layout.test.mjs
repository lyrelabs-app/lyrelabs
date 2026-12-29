// tests/contracts/platform/repository-layout.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';

import { docsRoot, docsSite } from '../../../scripts/capture/config.mjs';
import { selectTests } from '../../../scripts/test/run.mjs';

const root = resolve(import.meta.dirname, '../../..');
function files(dir) {
    return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
        const path = `${dir}/${entry.name}`;
        return entry.isDirectory() ? files(path) : [path];
    });
}

test('test discovery separates platform, examples, browser and acceptance with uniform .mjs extensions', () => {
    const platform = selectTests('platform');
    const { packs, tests } = JSON.parse(readFileSync(join(root, 'composition.json'), 'utf8'));
    const owners = new Set(platform.map((path) => tests[path.slice('tests/'.length)]));
    assert.ok(!owners.has(undefined), 'Every suite must have a source repository');
    for (const pack of packs) assert.ok(owners.has(`@lyrelabs/${pack}`), pack);
    const examples = selectTests('examples');
    const all = selectTests('all');
    assert.deepEqual(all, [...platform, ...examples].sort());
    assert.equal(new Set(all).size, all.length);
    assert.deepEqual(
        all,
        files('tests')
            .filter((path) => /\.test\.(?:js|mjs)$/.test(path))
            .sort(),
    );
    for (const path of all) {
        assert.match(
            path,
            /^tests\/(unit|integration|contracts|examples)\/[a-z-]+\/.+\.test\.mjs$/,
        );
    }
    for (const path of selectTests('browser')) {
        assert.match(path, /^tests\/browser\/.+\.browser\.mjs$/);
    }
    for (const path of selectTests('acceptance')) {
        assert.match(path, /^tests\/acceptance\/.+\.acceptance\.mjs$/);
    }
    for (const path of [...all, ...selectTests('browser'), ...selectTests('acceptance')]) {
        assert.match(
            path.split('/').at(-1),
            /^[a-z0-9]+(?:-[a-z0-9]+)*\.(test|browser|acceptance)\.mjs$/,
        );
        assert.doesNotMatch(path, /(?:^|-)cp\d+(?:-|\.)/);
    }
    assert.deepEqual(selectTests('browser', 'nonexistent-suite-test'), []);
});

test('every workspace plugin is self-contained with tests, discovery contract and package scripts', () => {
    const pluginRoot = join(root, 'packages/plugins');
    const host = readFileSync(join(root, 'packages/plugin-host/generated.tsx'), 'utf8');
    const app = JSON.parse(readFileSync(join(root, 'app-config.json'), 'utf8'));
    const discovered = [];
    for (const entry of readdirSync(pluginRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const base = `packages/plugins/${entry.name}`;
        const pkg = JSON.parse(readFileSync(join(root, base, 'package.json'), 'utf8'));
        assert.equal(pkg.name, `@lyrelabs/${entry.name}`);
        const manifest = JSON.parse(readFileSync(join(root, base, 'plugin.json'), 'utf8'));
        assert.equal(manifest.id, entry.name);
        assert.equal(pkg.version, manifest.version);
        assert.ok(existsSync(join(root, base, manifest.entry)), `${base}: missing entry`);
        assert.ok(host.includes(`../plugins/${entry.name}/`), `${base}: missing generated host`);
        discovered.push(manifest.id);
        assert.equal(typeof pkg.scripts?.test, 'string', `${base}: missing test script`);
        if (existsSync(join(root, base, 'tests/browser')))
            assert.equal(
                typeof pkg.scripts?.['test:browser'],
                'string',
                `${base}: missing test:browser script`,
            );
        assert.ok(
            existsSync(join(root, base, 'tests/contracts/discovery.test.mjs')),
            `${base}: missing tests/contracts/discovery.test.mjs`,
        );
        for (const testPath of files(`${base}/tests`)) {
            assert.doesNotMatch(testPath, /\.test\.js$/, testPath);
            assert.doesNotMatch(testPath, /(?:^|-)cp\d+(?:-|\.)/, testPath);
        }
    }
    assert.deepEqual(discovered.sort(), app.plugins.slice().sort());
});

test('automation, assets, examples and docs follow canonical repository layout', () => {
    assert.equal(existsSync(join(root, 'tools')), false);
    assert.equal(existsSync(join(root, 'assets/examples')), false);
    assert.equal(existsSync(join(root, 'examples/source')), false);
    assert.equal(existsSync(join(root, 'examples/sources/protocols')), false);
    assert.equal(existsSync(join(root, 'examples/imports/data-schemas')), false);
    assert.equal(existsSync(join(root, 'scripts/build/fetch-gnm.mjs')), false);
    assert.equal(existsSync(join(root, 'scripts/build/clean-build.mjs')), false);
    assert.ok(existsSync(join(root, 'assets/application')));
    assert.ok(existsSync(join(root, 'examples/sources/scientific')));
    assert.ok(existsSync(join(root, 'scripts/pm.mjs')));
    for (const path of [
        'composition.json',
        'defaults.ts',
        'app-config.json',
        'downloads.json',
        'src/app-config.ts',
        'src/config.ts',
        'scripts/cli/compose.mjs',
        'scripts/build/download.mjs',
        'scripts/build/asset-io.mjs',
        'scripts/build/providers.mjs',
    ])
        assert.ok(existsSync(join(root, path)), path);
    assert.ok(files('scripts/build/adapters').some((path) => path.endsWith('.mjs')));
    assert.ok(existsSync(join(root, 'scripts/build/clean-cache.mjs')));
    assert.ok(existsSync(join(root, 'scripts/capture/presentation.mjs')));
    assert.ok(existsSync(join(root, 'scripts/docs/capture-user-guide.mjs')));
    assert.ok(existsSync(join(root, 'scripts/docs/capture-walkthroughs.mjs')));
    assert.ok(existsSync(join(root, 'tests/helpers/stylesheet.mjs')));
    assert.ok(existsSync(join(root, 'tests/helpers/plugin-discovery.mjs')));
    assert.ok(existsSync(join(root, 'tests/helpers/browser-module-loader.mjs')));

    const { name: build, scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(build, '@lyrelabs/build');
    for (const [name, command] of Object.entries(scripts)) {
        for (const [path] of command.matchAll(/(?:scripts|tests)\/[\w./-]+\.(?:mjs|js|py)\b/g)) {
            assert.ok(existsSync(join(root, path)), `${name}: ${path}`);
        }
    }

    const scriptFolders = new Set([
        'audit',
        'build',
        'browser',
        'capture',
        'cli',
        'docs',
        'examples',
        'generate',
        'i18n',
        'maintenance',
        'numerical',
        'release',
        'runtime',
        'test',
    ]);
    for (const entry of readdirSync(join(root, 'scripts'), { withFileTypes: true })) {
        if (entry.isFile()) assert.equal(entry.name, 'pm.mjs', entry.name);
        else assert.ok(entry.isDirectory() && scriptFolders.has(entry.name), entry.name);
    }

    const chapters = files(relative(root, docsRoot));
    assert.ok(chapters.some((path) => path.endsWith('/developer/index.md')));
    assert.ok(chapters.some((path) => path.endsWith('/user/index.mdx')));
    for (const docPath of chapters) {
        assert.doesNotMatch(docPath, /(?:^|[/-])cp\d+(?:[-/.]|$)/i, docPath);
        if (/\.mdx?$/.test(docPath)) {
            const docText = readFileSync(join(root, docPath), 'utf8');
            assert.doesNotMatch(docText, /\bCP\d{2}[A-Z]?\b/, docPath);
            assert.doesNotMatch(docText, /^> Pre-release reference\./m, docPath);
            assert.doesNotMatch(docText, /\bHANDOVER_/, docPath);
            assert.doesNotMatch(docText, /\b[a-z0-9-]+\.test\.js\b/, docPath);
            assert.doesNotMatch(docText, /\u2014/, docPath);
        }
    }
});

test('runtime export retains the existing external computation path and dependency closure', () => {
    const target = mkdtempSync(join(tmpdir(), 'lyrelabs-export-layout-'));
    try {
        const recipe = join(target, 'recipes/endpoint/layout-fixture/1.0.0');
        mkdirSync(recipe, { recursive: true });
        mkdirSync(join(target, 'scripts'));
        writeFileSync(
            join(target, 'scripts/computation-exports.json'),
            JSON.stringify({ 'layout-fixture': ['tools/computation/development-artifacts.mjs'] }),
        );
        writeFileSync(join(recipe, 'recipe.json'), JSON.stringify({ extraFiles: ['Dockerfile'] }));
        const result = spawnSync(
            process.execPath,
            ['scripts/release/export-computation.mjs', target],
            { cwd: root, encoding: 'utf8' },
        );
        assert.equal(result.status, 0, result.stderr);
        const manifest = JSON.parse(readFileSync(join(recipe, 'recipe.json'), 'utf8'));
        assert.ok(manifest.extraFiles.includes('core/tools/computation/development-artifacts.mjs'));
        assert.ok(manifest.extraFiles.includes('Dockerfile'));
        for (const path of manifest.extraFiles.filter((path) => path.startsWith('core/'))) {
            assert.ok(existsSync(join(recipe, path)), path);
        }
        assert.equal(existsSync(join(recipe, 'core/scripts/runtime')), false);
    } finally {
        rmSync(target, { recursive: true, force: true });
    }
});

test('production automation and documentation tooling never depend on test-only modules', () => {
    const scripts = [
        ...files('scripts'),
        ...files(relative(root, join(docsSite, 'scripts'))),
    ].filter((path) => path.endsWith('.mjs'));
    for (const path of scripts) {
        const source = readFileSync(join(root, path), 'utf8');
        for (const match of source.matchAll(
            /(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g,
        )) {
            const target = relative(root, resolve(dirname(join(root, path)), match[1]))
                .split(sep)
                .join('/');
            assert.ok(!target.startsWith('tests/'), `${path}: depends on test module ${target}`);
        }
    }
    assert.ok(existsSync(join(root, 'scripts/browser/cdp.mjs')));
    assert.ok(existsSync(join(root, 'scripts/capture/targets.mjs')));
});
