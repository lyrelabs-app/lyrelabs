// tests/integration/viewers/file-preview.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    fileViewportId,
    fileViewportSource,
    fileViewports,
} from '../../../app/src/viewers/file-preview.js';
import { viewportRegistry } from '../../../app/src/viewers/viewport.js';

const blob = new Blob(['<robot name="example"/>']);
const robot = viewportRegistry.list().find((view) => view.id === 'robot.urdf');
test('standalone viewer choices reuse registered Explore descriptors', () => {
    const views = fileViewports({ name: 'arm.urdf', mime: 'text/xml', blob });
    assert.ok(views.includes(robot));
    assert.equal(fileViewportId(robot), 'viewport:robot.urdf@1');
    const csv = fileViewports({
        name: 'joint.signals.csv',
        mime: 'text/csv',
        blob: new Blob(['time,x\n0,1']),
    });
    assert.ok(csv.some((view) => view.id === 'signals.stacked'));
    assert.ok(csv.some((view) => view.id === 'tabular.paged'));
    assert.ok(
        !fileViewports({ name: 'recording.mcap', mime: '', blob }).some(
            (view) => view.id === 'robot.urdf',
        ),
    );
});
test('URDF preview resolves local visual companions without attaching unrelated recordings', () => {
    const mesh = new Blob(['mesh']);
    const files = new Map([
        ['models/arm.urdf', blob],
        ['models/meshes/link.STL', mesh],
        ['models/recording.mcap', blob],
        ['other/link.STL', blob],
        ['models/notes.txt', blob],
    ]);
    const result = fileViewportSource('models/arm.urdf', blob, 'text/xml', robot, files);
    assert.equal(result.name, 'arm.urdf');
    assert.equal(result.blob, blob);
    assert.deepEqual(
        result.attachments.map((asset) => [asset.name, asset.blob]),
        [['meshes/link.STL', mesh]],
    );
    assert.equal(files.size, 5);
    const excessive = new Map(Array.from({ length: 65 }, (_, i) => [`models/mesh${i}.stl`, mesh]));
    assert.throws(
        () => fileViewportSource('models/arm.urdf', blob, 'text/xml', robot, excessive),
        /budget/,
    );
});
