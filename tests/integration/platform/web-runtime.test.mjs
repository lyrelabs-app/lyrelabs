// tests/integration/platform/web-runtime.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

import { workerSource } from '../../../scripts/build/service-worker.mjs';

async function stopServer(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exited;
}

async function fixture() {
    const dir = await mkdtemp(join(tmpdir(), 'lyrelabs-web-'));
    await mkdir(join(dir, 'app'), { recursive: true });
    await cp(new URL('../../../scripts/build/', import.meta.url), join(dir, 'scripts/build'), {
        recursive: true,
    });
    await cp(
        new URL('../../../src/settings/airgap.ts', import.meta.url),
        join(dir, 'src/settings/airgap.ts'),
    );
    await cp(
        new URL('../../../src/data/resource-limits.ts', import.meta.url),
        join(dir, 'src/data/resource-limits.ts'),
    );
    await symlink(
        new URL('../../../node_modules/', import.meta.url),
        join(dir, 'node_modules'),
        'junction',
    );
    await writeFile(join(dir, 'app/index.html'), '<html><head></head><body>LyreLabs</body></html>');
    await writeFile(join(dir, 'app/manifest.json'), '{}');
    await writeFile(
        join(dir, 'app/manifest.webmanifest'),
        JSON.stringify({ theme_color: '#202832' }),
    );
    await writeFile(join(dir, 'app/sample.mp4'), '0123456789');
    execFileSync(process.execPath, ['scripts/build/build.mjs', '--fixture'], { cwd: dir });
    return dir;
}

test('static build precaches only web assets, fingerprint changes and extension stays independent', async () => {
    const dir = await fixture();
    try {
        const worker = await readFile(join(dir, 'dist/web/sw.js'), 'utf8');
        assert.ok(worker.includes('sample.mp4'));
        assert.ok(!worker.includes('"manifest.json"'));
        assert.ok(
            (await readFile(join(dir, 'dist/web/index.html'), 'utf8')).includes('register-sw.js'),
        );
        assert.ok(
            !(await readFile(join(dir, 'dist/extension/index.html'), 'utf8')).includes(
                'register-sw.js',
            ),
        );
        await writeFile(join(dir, 'app/sample.mp4'), '9876543210');
        execFileSync(process.execPath, ['scripts/build/build.mjs', '--fixture'], { cwd: dir });
        assert.notEqual(
            (await readFile(join(dir, 'dist/web/sw.js'), 'utf8')).split('\n')[0],
            worker.split('\n')[0],
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('on-demand packaging keeps extension and normal web assets local', async () => {
    const dir = await fixture();
    try {
        const target = 'vendor/tool/sample.data';
        const url = 'https://cdn.example.org/sample.data';
        const source = join(dir, 'app', target);
        await mkdir(join(dir, 'app/vendor/tool'), { recursive: true });
        await mkdir(join(dir, 'app/src/embed'), { recursive: true });
        await writeFile(source, 'local bytes');
        await writeFile(join(dir, 'app/src/main.js'), 'export const main = true;');
        await writeFile(join(dir, 'app/src/embed/docs-api.js'), 'export const docs = true;');
        await writeFile(
            join(dir, 'downloads.json'),
            JSON.stringify({ assets: [{ target, url, onDemand: true }] }),
        );
        const build = (...flags) =>
            execFileSync(process.execPath, ['scripts/build/build.mjs', '--fixture', ...flags], {
                cwd: dir,
            });
        const read = (file) => readFile(join(dir, 'dist', file), 'utf8');
        build('--on-demand');
        await assert.rejects(read('web/' + target), { code: 'ENOENT' });
        assert.equal(await read('extension/' + target), 'local bytes');
        assert.ok((await read('web/sw.js')).includes(url));
        assert.ok((await read('web/src/embed/docs-api.js')).includes('register-sw.js'));
        assert.ok(!(await read('extension/src/main.js')).includes('register-sw.js'));
        build();
        assert.equal(await read('web/' + target), 'local bytes');
        assert.ok(!(await read('web/sw.js')).includes(url));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('production web build keeps shared page modules and serves them without 404', async () => {
    const dir = await fixture();
    const modules = join(dir, 'app/src/extension');
    await mkdir(modules, { recursive: true });
    await writeFile(
        join(dir, 'app/src/main.js'),
        `import './extension/entry.js'; import './extension/page-stream.js';`,
    );
    await writeFile(
        join(modules, 'entry.js'),
        `import './page-source.js'; export const entry = true;`,
    );
    await writeFile(
        join(modules, 'page-stream.js'),
        `import './page-feedback.js'; export const stream = true;`,
    );
    await writeFile(join(modules, 'page-source.js'), `export const pageSource = true;`);
    await writeFile(
        join(modules, 'page-feedback.js'),
        `import './page-marks.js'; export const pageFeedback = true;`,
    );
    await writeFile(join(modules, 'page-marks.js'), `export const pageMarks = true;`);
    for (const name of ['background.js', 'popup.js', 'popup-controller.js']) {
        await writeFile(join(modules, name), `export const extensionOnly = true;`);
    }
    execFileSync(process.execPath, ['scripts/build/build.mjs', '--fixture'], { cwd: dir });
    const worker = await readFile(join(dir, 'dist/web/sw.js'), 'utf8');
    for (const name of [
        'entry.js',
        'page-stream.js',
        'page-source.js',
        'page-feedback.js',
        'page-marks.js',
    ]) {
        assert.match(
            await readFile(join(dir, 'dist/web/src/extension', name), 'utf8'),
            /export|import/,
        );
        assert.ok(worker.includes(`src/extension/${name}`), `${name} must be available offline`);
    }
    for (const name of ['background.js', 'popup.js', 'popup-controller.js']) {
        await assert.rejects(readFile(join(dir, 'dist/web/src/extension', name), 'utf8'), {
            code: 'ENOENT',
        });
        assert.match(
            await readFile(join(dir, 'dist/extension/src/extension', name), 'utf8'),
            /extensionOnly/,
        );
    }
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const child = spawn(
        process.execPath,
        ['scripts/build/serve.mjs', '--preview', '--port', String(port)],
        { cwd: dir },
    );
    try {
        await new Promise((resolve, reject) => {
            child.stdout.once('data', resolve);
            child.once('error', reject);
            child.once('exit', (code) => reject(Error(String(code))));
        });
        for (const name of ['entry.js', 'page-stream.js']) {
            const response = await fetch(`http://127.0.0.1:${port}/src/extension/${name}`);
            assert.equal(response.status, 200, `${name} must load in production`);
            assert.match(response.headers.get('content-type'), /javascript/);
        }
    } finally {
        await stopServer(child);
        await rm(dir, { recursive: true, force: true });
    }
});

test('preview serves static assets, media ranges and only allowlisted model downloads', async () => {
    const dir = await fixture();
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const child = spawn(
        process.execPath,
        ['scripts/build/serve.mjs', '--preview', '--port', String(port)],
        { cwd: dir },
    );
    try {
        await new Promise((resolve, reject) => {
            child.stdout.once('data', resolve);
            child.once('error', reject);
            child.once('exit', (code) => reject(Error(String(code))));
        });
        const url = `http://127.0.0.1:${port}`;
        assert.equal((await fetch(url)).status, 200);
        const range = await fetch(`${url}/sample.mp4`, { headers: { Range: 'bytes=2-5' } });
        assert.equal(range.status, 206);
        assert.equal(await range.text(), '2345');
        assert.equal((await fetch(`${url}/api/status`)).status, 404);
        assert.equal(
            (await fetch(`${url}/api/model-download?url=https%3A%2F%2Fevil.example%2Ffoo`)).status,
            404,
        );
        assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    } finally {
        await stopServer(child);
        await rm(dir, { recursive: true, force: true });
    }
});

test('offline worker serves cached shell and byte ranges without caching service requests', async () => {
    const dir = await fixture();
    try {
        const events = {},
            stores = new Map();
        const scope = 'https://example.test/lyrelabs/';
        const caches = {
            async open(name) {
                if (!stores.has(name)) {
                    const entries = new Map();
                    stores.set(name, {
                        async put(key, value) {
                            entries.set(key, value);
                        },
                        async keys() {
                            return Array.from(entries.keys(), (url) => ({ url }));
                        },
                        async match(key) {
                            return entries.get(key)?.clone();
                        },
                    });
                }
                return stores.get(name);
            },
            async keys() {
                return [...stores.keys()];
            },
            async delete(name) {
                return stores.delete(name);
            },
        };
        await caches.open('unrelated');
        await caches.open(`lyrelabs-static:${scope}:old`);
        await caches.open(`lyrelabs-static:${scope}:old`);
        let offline = false;
        vm.runInNewContext(await readFile(join(dir, 'dist/web/sw.js'), 'utf8'), {
            URL,
            Response,
            Headers,
            caches,
            self: {
                registration: { scope },
                async skipWaiting() {},
                clients: { async claim() {} },
                addEventListener(name, fn) {
                    events[name] = fn;
                },
            },
            async fetch(url) {
                assert.ok(!offline);
                return new Response(
                    await readFile(
                        join(dir, 'dist/web', new URL(url).pathname.slice('/lyrelabs/'.length)),
                    ),
                );
            },
        });
        for (const phase of ['install', 'activate']) {
            let pending;
            events[phase]({
                waitUntil(p) {
                    pending = p;
                },
            });
            await pending;
        }
        assert.ok(stores.has('unrelated'));
        assert.ok(!stores.has(`lyrelabs-static:${scope}:old`));
        assert.ok(!stores.has(`lyrelabs-static:${scope}:old`));
        offline = true;
        function request(url, mode, headers = {}) {
            let result;
            events.fetch({
                request: { url, method: 'GET', mode, headers: new Headers(headers) },
                respondWith(p) {
                    result = p;
                },
            });
            return result;
        }
        assert.match(await (await request(scope, 'navigate')).text(), /LyreLabs/);
        const range = await request(`${scope}sample.mp4`, 'cors', { Range: 'bytes=2-5' });
        assert.equal(range.status, 206);
        assert.equal(await range.text(), '2345');
        assert.equal(request('https://elsewhere.test/private', 'cors'), undefined);
        assert.equal(request(`${scope}api/secrets`, 'cors'), undefined);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('offline cache 404 and put rejection do not abort installation or online startup; stale shell is bypassed', async () => {
    const dir = await fixture();
    try {
        const scope = 'https://example.test/lyrelabs/',
            events = {},
            entries = new Map(),
            warnings = [];
        let offline = false,
            skip = 0,
            claimed = 0;
        const caches = {
            async open() {
                return {
                    async put(key, value) {
                        if (key.endsWith('sample.mp4'))
                            throw new DOMException(
                                'Cache.put() encountered a network error',
                                'NetworkError',
                            );
                        entries.set(key, value);
                    },
                    async keys() {
                        return Array.from(entries.keys(), (url) => ({ url }));
                    },
                    async match(key) {
                        return entries.get(key)?.clone();
                    },
                };
            },
            async keys() {
                return [];
            },
        };
        vm.runInNewContext(await readFile(join(dir, 'dist/web/sw.js'), 'utf8'), {
            URL,
            Response,
            Headers,
            caches,
            console: {
                warn(...args) {
                    warnings.push(args);
                },
            },
            self: {
                registration: { scope },
                async skipWaiting() {
                    skip++;
                },
                clients: {
                    async claim() {
                        claimed++;
                    },
                },
                addEventListener(name, fn) {
                    events[name] = fn;
                },
            },
            async fetch(request) {
                if (offline) throw Error('offline');
                const url = typeof request === 'string' ? request : request.url;
                if (url.endsWith('manifest.webmanifest'))
                    return new Response('missing', { status: 404 });
                return new Response(typeof request === 'string' ? 'old shell' : 'new deployment');
            },
        });
        for (const phase of ['install', 'activate']) {
            let pending;
            events[phase]({
                waitUntil(p) {
                    pending = p;
                },
            });
            await pending;
        }
        assert.equal(skip, 1);
        assert.equal(claimed, 1);
        assert.equal(warnings.length, 1);
        assert.equal(entries.has(`${scope}sample.mp4`), false);
        assert.equal(entries.has(`${scope}manifest.webmanifest`), false);
        const request = (url, mode = 'cors') => {
            let result;
            events.fetch({
                request: { url, method: 'GET', mode, headers: new Headers() },
                respondWith(p) {
                    result = p;
                },
            });
            return result;
        };
        assert.equal(await (await request(scope, 'navigate')).text(), 'new deployment');
        assert.equal((await request(`${scope}manifest.webmanifest`)).status, 404);
        offline = true;
        assert.equal(await (await request(scope, 'navigate')).text(), 'old shell');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('development server retires old production worker without touching user data', async () => {
    const dir = await fixture();
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const child = spawn(process.execPath, ['scripts/build/serve.mjs', '--port', String(port)], {
        cwd: dir,
    });
    try {
        await new Promise((resolve, reject) => {
            child.stdout.once('data', resolve);
            child.once('error', reject);
            child.once('exit', (code) => reject(Error(String(code))));
        });
        const response = await fetch(`http://127.0.0.1:${port}/sw.js`);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /javascript/);
        const events = {},
            removed = [],
            scope = 'https://example.test/';
        let retired = 0;
        vm.runInNewContext(await response.text(), {
            console,
            caches: {
                async keys() {
                    return [
                        `lyrelabs-static:${scope}:old`,
                        `lyrelabs-static:${scope}:old`,
                        'model-cache',
                        'lyrelabs-static:https://other.test/:old',
                    ];
                },
                async delete(name) {
                    removed.push(name);
                },
            },
            self: {
                registration: {
                    scope,
                    async unregister() {
                        retired++;
                    },
                },
                clients: { async claim() {} },
                async skipWaiting() {},
                addEventListener(name, fn) {
                    events[name] = fn;
                },
            },
        });
        for (const phase of ['install', 'activate']) {
            let promise;
            events[phase]({
                waitUntil(p) {
                    promise = p;
                },
            });
            await promise;
        }
        assert.equal(retired, 1);
        assert.deepEqual(removed, [`lyrelabs-static:${scope}:old`, `lyrelabs-static:${scope}:old`]);
        assert.equal(events.fetch, undefined);
    } finally {
        await stopServer(child);
        await rm(dir, { recursive: true, force: true });
    }
});

test('static server diagnoses a missing compiled entry rather than serving a blank application', async () => {
    const dir = await fixture();
    try {
        await writeFile(
            join(dir, 'app/index.html'),
            '<html><script type="module" src="src/main.js"></script></html>',
        );
        assert.throws(
            () =>
                execFileSync(process.execPath, ['scripts/build/serve.mjs'], {
                    cwd: dir,
                    stdio: 'pipe',
                }),
            (e) => /Missing application build asset src\/main\.js/.test(String(e.stderr)),
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('optional renderer modules are not precached, are cached on first use and replay offline', async () => {
    const scope = 'https://example.test/lyrelabs/',
        path = 'src/viewers/renderers/point-map.js';
    const events = {},
        entries = new Map(),
        requests = [];
    let offline = false;
    const caches = {
        async open() {
            return {
                async put(key, value) {
                    entries.set(key, value);
                },
                async keys() {
                    return Array.from(entries.keys(), (url) => ({ url }));
                },
                async match(key) {
                    return entries.get(key)?.clone();
                },
            };
        },
    };
    const worker = await workerSource();
    vm.runInNewContext(
        `const BUILD_ID='fixture'; const STATIC_FILES=['index.html','${path}'];\n${worker}`,
        {
            URL,
            Headers,
            Response,
            caches,
            self: {
                registration: { scope },
                async skipWaiting() {},
                addEventListener(name, handler) {
                    events[name] = handler;
                },
            },
            async fetch(input) {
                if (offline) throw Error('Offline');
                const url = typeof input === 'string' ? input : input.url;
                requests.push(url);
                return new Response(url);
            },
        },
    );
    let pending;
    events.install({
        waitUntil(p) {
            pending = p;
        },
    });
    await pending;
    assert.deepEqual(requests, [`${scope}index.html`]);
    assert.ok(!entries.has(scope + path));
    const request = () => {
        let response;
        events.fetch({
            request: { url: scope + path, method: 'GET', mode: 'cors', headers: new Headers() },
            respondWith(p) {
                response = p;
            },
        });
        return response;
    };
    assert.equal(await (await request()).text(), scope + path);
    assert.ok(entries.has(scope + path));
    offline = true;
    assert.equal(await (await request()).text(), scope + path);
});
