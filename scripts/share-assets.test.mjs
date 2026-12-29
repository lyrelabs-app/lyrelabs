// scripts/share-assets.test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { shareAssets } from './share-assets.mjs';

test('A suite shares equal bytes and each app can be replaced independently', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'suite-'));
    t.after(() => rm(root, { force: true, recursive: true }));
    const host = join(root, 'host');
    const app = join(root, 'app');
    const docs = join(root, 'docs');
    const runtime = join(host, 'model.bin');
    const model = join(app, 'runtime.bin');
    const guide = join(docs, 'runtime.bin');
    for (const dir of [host, app, docs]) await mkdir(dir);
    await writeFile(runtime, 'abc');
    await writeFile(model, 'abc');
    await writeFile(guide, 'xyz');
    assert.deepEqual(await shareAssets(root), { linked: 1, saved: 3 });
    assert.equal((await stat(model)).ino, (await stat(runtime)).ino);
    assert.equal(await readFile(guide, 'utf8'), 'xyz');
    assert.deepEqual(await shareAssets(root), { linked: 0, saved: 0 });
    await rm(host, { recursive: true });
    assert.equal(await readFile(model, 'utf8'), 'abc');
});
