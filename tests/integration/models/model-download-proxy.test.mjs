// tests/integration/models/model-download-proxy.test.mjs

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    modelDownloadProxy,
    publishedModelUrls,
} from '../../../scripts/build/model-download-proxy.mjs';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
async function fixture(urls, fetcher) {
    const server = createServer((req, res) => void modelDownloadProxy(req, res, urls, fetcher));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
    };
}
test('published ONNX proxy allowlist comes from recipe declarations', async () => {
    const urls = await publishedModelUrls(root);
    assert.ok([...urls.keys()].some((url) => url.includes('foveacast-v3-1s-fp16.onnx')));
    assert.ok([...urls.keys()].every((url) => url.startsWith('https://')));
    assert.ok(!urls.has('https://127.0.0.1/secret'));
});
test('published-model proxy returns exactly the streamed bytes and rejects arbitrary URLs', async () => {
    const url = 'https://github.com/organization/repository/releases/download/v1/weights.onnx';
    const seen = [];
    const server = await fixture(new Map([[url, 1024]]), async (target, opts) => {
        seen.push([target, opts.redirect]);
        return new Response('abc123', { status: 200, headers: { 'content-length': '6' } });
    });
    try {
        const response = await fetch(`${server.url}/?url=${encodeURIComponent(url)}`);
        assert.equal(response.status, 200);
        assert.equal(await response.text(), 'abc123');
        assert.deepEqual(seen, [[url, 'manual']]);
        const denied = await fetch(
            `${server.url}/?url=${encodeURIComponent('https://127.0.0.1/private')}`,
        );
        assert.equal(denied.status, 404);
    } finally {
        await server.close();
    }
});
test('proxy refuses redirect to undeclared network hosts', async () => {
    const url = 'https://github.com/org/repo/releases/download/v1/test.onnx';
    const server = await fixture(
        new Map([[url, 2048]]),
        async () =>
            new Response(null, {
                status: 302,
                headers: { location: 'https://evil.example/something' },
            }),
    );
    try {
        const response = await fetch(`${server.url}/?url=${encodeURIComponent(url)}`);
        assert.equal(response.status, 502);
        assert.match(await response.text(), /Unexpected model download redirect/);
    } finally {
        await server.close();
    }
});
test('proxy rejects an oversized model before streaming its bytes', async () => {
    const url = 'https://example.org/big.onnx';
    const server = await fixture(
        new Map([[url, 3]]),
        async () => new Response('0123456789', { headers: { 'content-length': '10' } }),
    );
    try {
        const response = await fetch(`${server.url}/?url=${encodeURIComponent(url)}`);
        assert.equal(response.status, 502);
    } finally {
        await server.close();
    }
});

test('local preview downloads use the same-origin allowlisted route and retain model checksum verification', async () => {
    const { downloadModel } = await import('../../../app/src/models/download.js');
    const { modelStarters } = await import('../../../app/src/models/starters.js');
    const { createNodeRegistry } = await import('../../../app/src/flows/catalogue.js');
    const bytes = new TextEncoder().encode('valid fixture ONNX bytes');
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
        .map((value) => value.toString(16).padStart(2, '0'))
        .join('');
    const source = modelStarters.find((model) => model.id === 'ueyes-msinet-1s-fp16');
    const starter = {
        ...source,
        download: { ...source.download, sha256: hash },
        create: () => ({ ...source.create(), graphHash: hash }),
    };
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: new URL('http://127.0.0.1:4173/'),
    });
    const urls = [];
    try {
        const model = await downloadModel(
            starter,
            createNodeRegistry(),
            new AbortController().signal,
            async (url) => {
                urls.push(url);
                return new Response(bytes, { status: 200 });
            },
        );
        assert.equal(urls.length, 1);
        assert.ok(urls[0].startsWith('http://127.0.0.1:4173/api/model-download?url='));
        assert.equal(model.definition.graphHash, hash);
        await assert.rejects(
            downloadModel(
                starter,
                createNodeRegistry(),
                new AbortController().signal,
                async () => new Response('unavailable', { status: 502 }),
            ),
            /local model download service/,
        );
    } finally {
        if (previous) Object.defineProperty(globalThis, 'location', previous);
        else delete globalThis.location;
    }
});
