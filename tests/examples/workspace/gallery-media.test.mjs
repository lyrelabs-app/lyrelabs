// tests/examples/workspace/gallery-media.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { readPreviewMedia } from '../../../app/src/projects/preview-media.js';
import { walkthroughMedia } from '../../../scripts/build/gallery-media.mjs';

const range = { offset: 3, size: 4, sha256: createHash('sha256').update('film').digest('hex') };
const preview = (response, signal = new AbortController().signal) =>
    readPreviewMedia('https://example.org/study.zip', range, signal, async (_, init) => {
        assert.equal(init.headers.Range, 'bytes=3-6');
        assert.equal(init.credentials, 'omit');
        return response;
    });

test('gallery verifies range, length and object digest before playback', async () => {
    const partial = (body, span = '3-6') =>
        new Response(body, {
            status: 206,
            headers: { 'Content-Range': 'bytes ' + span + '/1000' },
        });
    assert.equal(await (await preview(partial('film'))).text(), 'film');
    await assert.rejects(preview(partial('film', '0-3')), /unavailable/);
    await assert.rejects(preview(partial('fiLm')), /checksum/);
    await assert.rejects(preview(partial('extra')), /too large/);
    await assert.rejects(preview(new Response('zipfi')), /checksum/);
    await assert.rejects(preview(partial('film'), AbortSignal.abort()), { name: 'AbortError' });
});

test('offline gallery reads only through the selected media in a cached archive', async () => {
    let cancelled = false;
    const stream = new ReadableStream({
        start(controller) {
            for (const chunk of ['zi', 'pfi', 'lmrest'])
                controller.enqueue(new TextEncoder().encode(chunk));
        },
        cancel() {
            cancelled = true;
        },
    });
    assert.equal(await (await preview(new Response(stream))).text(), 'film');
    assert.equal(cancelled, true);
});

test('a project can omit walkthrough media without reading the archive', async () => {
    assert.deepEqual(
        await walkthroughMedia('.', { downloadUrl: 'absent.zip', includeWalkthroughMedia: false }),
        [],
    );
});
