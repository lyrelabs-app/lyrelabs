// tests/contracts/workspace/explorer-polish.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    imageCuboid,
    imageCuboidCorners,
    isImageCuboid,
    reshapeImageCuboid,
} from '../../../app/src/annotations/box3d.js';
import { validateAnnotations, validateGeometry } from '../../../app/src/annotations/document.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { WorkspaceSelection } from '../../../app/src/workspace/state/workspace-selection.js';

test('image cuboid draws the requested front face and has independent depth and XY edits', () => {
    const box = imageCuboid([0.2, 0.3], [0.6, 0.7]);
    validateGeometry(box);
    assert.ok(isImageCuboid(box));
    const p = imageCuboidCorners(box);
    for (const [i, x, y] of [
        [0, 0.2, 0.3],
        [3, 0.6, 0.7],
    ]) {
        assert.ok(Math.abs(p[i][0] - x) < 1e-9);
        assert.ok(Math.abs(p[i][1] - y) < 1e-9);
    }
    const depth = reshapeImageCuboid(box, 'depth', [0.06, -0.06]);
    validateGeometry(depth);
    assert.ok(depth.size[2] > box.size[2]);
    assert.deepEqual(depth.size.slice(0, 2), box.size.slice(0, 2));
    const xy = reshapeImageCuboid(box, 'xy', [0.05, 0.02]);
    validateGeometry(xy);
    assert.equal(xy.size[2], box.size[2]);
    assert.ok(xy.size[0] > box.size[0]);
    const moved = reshapeImageCuboid(box, 'move', [0.05, 0.01]);
    validateGeometry(moved);
    assert.deepEqual(moved.size, box.size);
    assert.throws(() => validateGeometry(reshapeImageCuboid(box, 'move', [1, 0])), /outside/);
    validateGeometry(imageCuboid([0, 0], [1, 1]));
});
test('projected and world cuboids retain distinct frames and data in existing session archives', async () => {
    const sample = { name: 'stimulus.png', mime: 'image/png', blob: new Blob(['image']) };
    const assetHash = await hashBlob(sample.blob);
    const items = [
        {
            id: 'image',
            assetHash,
            label: 'Projected',
            geometry: imageCuboid([0.1, 0.2], [0.4, 0.5]),
        },
        {
            id: 'world',
            assetHash,
            label: 'Metric',
            geometry: {
                type: 'box3d',
                center: [0, 0, 0],
                size: [1, 2, 3],
                rotation: [0, 0, 0],
                frame: 'world',
                units: 'm',
            },
        },
    ];
    validateAnnotations({ version: 1, items });
    assert.ok(!isImageCuboid(items[1].geometry));
    const reopened = await viewerSessionSample(
        await unpackSession(
            await packSession(await createViewerSession(sample, items, sample.name)),
        ),
    );
    assert.deepEqual(reopened.viewerDraft.items, items);
});
test('contextual settings opens AI chat without replacing workspace navigation', () => {
    const selection = new WorkspaceSelection();
    selection.selectPage('sessions');
    selection.openSettings('chat');
    assert.equal(selection.snapshot.settingsSection, 'chat');
    assert.equal(selection.workspacePage, 'sessions');
    selection.selectPage(selection.workspacePage);
    assert.equal(selection.snapshot.settingsSection, undefined);
    assert.equal(selection.snapshot.page, 'sessions');
});
