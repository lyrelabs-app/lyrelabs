// tests/examples/workspace/project-walkthroughs.test.mjs
// All configured project guides are ordinary validated file-project histories.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { PROJECT_FILE_LIMIT } from '../../../app/src/data/portable-limits.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import { projectTree } from '../../../app/src/projects/project-files.js';
import { parseWalkthrough } from '../../../app/src/projects/walkthrough.js';
import { isWalkthroughVariant } from '../../../app/src/projects/walkthrough-appearance.js';
import { exampleMedia as media } from '../../../scripts/capture/config.mjs';
import { loadExamplePlans, resolveClip } from '../../../scripts/capture/plans.mjs';

const sources = 'examples/sources/walkthroughs';
const plans = await loadExamplePlans();
const catalogue = JSON.parse(await readFile('examples/projects/index.json', 'utf8'));
for (const entry of catalogue.templates) {
    if (!(await readdir(sources)).includes(`${entry.id}.json`)) continue;
    test(`Example walkthrough: ${entry.id}`, async () => {
        const guide = JSON.parse(await readFile(`${sources}/${entry.id}.json`, 'utf8'));
        const files = await readArchive(
            new Blob([await readFile(`app/examples/projects/${entry.downloadUrl}`)]),
        );
        const [project] = JSON.parse(await files.get('projects.json').text());
        const histories = await readProjectFileArchive(
            files,
            `projects/${project.id}/lyrelabs/file-projects/`,
        );
        const history = histories.find((h) => h.head.id === 'walkthrough');
        assert.ok(history, 'Missing walkthrough history');
        const tree = projectTree(
            history.snapshots.find((s) => s.revision === history.head.revision),
        );
        const published = parseWalkthrough(
            JSON.parse(await tree.files.get('walkthrough.json').text()),
        );
        const expected = structuredClone(guide);
        assert.ok(expected.steps.every((s) => !s.media));
        const plan = plans.find((item) => item.project === entry.id);
        for (const { stepId, path, alt } of plan?.clips ?? []) {
            if (!tree.files.has(path)) continue;
            const step = expected.steps.find((s) => s.id === stepId);
            step.media = { path, alt, autoplay: true, loop: true };
        }
        assert.deepEqual(published, parseWalkthrough(expected));
        const canonicalFiles = await readArchive(
            new Blob([await readFile(`examples/projects/${entry.downloadUrl}`)]),
        );
        const canonicalHistories = await readProjectFileArchive(
            canonicalFiles,
            `projects/${project.id}/lyrelabs/file-projects/`,
        );
        const canonical = canonicalHistories.find((h) => h.head.id === 'walkthrough');
        const canonicalTree = projectTree(
            canonical.snapshots.find((s) => s.revision === canonical.head.revision),
        );
        assert.equal(canonical.snapshots.length, 1);
        assert.deepEqual([...canonicalTree.files.keys()], ['walkthrough.json']);
        assert.deepEqual(
            parseWalkthrough(JSON.parse(await canonicalTree.files.get('walkthrough.json').text())),
            parseWalkthrough(guide),
        );
        assert.ok(
            parseWalkthrough(
                JSON.parse(await canonicalTree.files.get('walkthrough.json').text()),
            ).steps.every((s) => !s.media),
        );

        for (const step of published.steps) {
            if (!step.media) continue;
            const blob = tree.files.get(step.media.path);
            assert.ok(blob && blob.size > 100 && blob.size <= PROJECT_FILE_LIMIT);
            const source = await readFile(`${media}/${entry.id}/${step.media.path}`);
            assert.deepEqual(Buffer.from(await blob.arrayBuffer()), source);
            for (const [variantPath, variant] of tree.files) {
                if (!isWalkthroughVariant(variantPath, step.media.path)) continue;
                assert.ok(variant.size > 100 && variant.size <= PROJECT_FILE_LIMIT);
                assert.deepEqual(
                    Buffer.from(await variant.arrayBuffer()),
                    await readFile(`${media}/${entry.id}/${variantPath}`),
                );
            }
            if (step.media.path.endsWith('.webm')) {
                assert.equal(blob.type, 'video/webm');
                assert.deepEqual([...source.subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);
                assert.equal(step.media.loop, true);
                assert.ok(
                    plan.clips.some(
                        (clip) => clip.path === step.media.path && clip.stepId === step.id,
                    ),
                );
            }
        }
        assert.equal(published.autoOpen ?? false, guide.autoOpen ?? false);
    });
}

test('example video plans specify presentation cues and target ordinary project media', async () => {
    for (const plan of plans) {
        const guide = JSON.parse(await readFile(`${sources}/${plan.project}.json`, 'utf8'));
        for (const clip of plan.clips) {
            assert.ok(guide.steps.some((step) => step.id === clip.stepId && !step.media));
            assert.ok(clip.alt.trim());
            assert.ok(clip.title);
            const actions = clip.scenario ? resolveClip(clip).actions : clip.actions;
            assert.ok(actions.some((action) => action.focus === true));
            assert.ok(actions.some((action) => action.callout));
        }
    }
});
