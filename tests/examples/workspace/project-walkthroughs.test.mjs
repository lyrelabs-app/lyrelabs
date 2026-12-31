// tests/examples/workspace/project-walkthroughs.test.mjs
// All configured project guides are ordinary validated file-project histories.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { PROJECT_FILE_LIMIT } from '../../../app/src/data/portable-limits.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import { projectTree } from '../../../app/src/projects/project-files.js';
import { parseWalkthrough } from '../../../app/src/projects/walkthrough.js';
import { isWalkthroughVariant } from '../../../app/src/projects/walkthrough-appearance.js';
import { stageProjectArchive } from '../../../scripts/build/project-archive-parts.mjs';
import { exampleMedia as media } from '../../../scripts/capture/config.mjs';
import { loadExamplePlans, resolveExampleClip } from '../../../scripts/capture/plans.mjs';
import { appConfig } from '../../../src/app-config.ts';

async function canonicalArchive(path) {
    if (existsSync(path)) return readFile(path);
    const folder = await mkdtemp(join(tmpdir(), 'walkthrough-'));
    const archive = join(folder, 'project.zip');
    try {
        await stageProjectArchive(path, archive);
        return await readFile(archive);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
}

function manifests({ guides = {}, ...main }) {
    return new Map([
        ['walkthrough.json', main],
        ...Object.entries(guides).map(([key, item]) => [`guides/${key}.json`, item]),
    ]);
}

async function checkGuides(tree, source) {
    const steps = [];
    for (const [path, expected] of manifests(source)) {
        const published = parseWalkthrough(JSON.parse(await tree.files.get(path).text()));
        assert.deepEqual(published, parseWalkthrough(expected), path);
        steps.push(...published.steps);
    }
    return steps;
}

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
        const expected = structuredClone(guide);
        assert.ok(expected.steps.every((s) => !s.media));
        const plan = plans.find((item) => item.project === entry.id);
        for (const { stepId, path, alt, guide: key, input } of plan?.clips ?? []) {
            if (!tree.files.has(path)) continue;
            const step = (key ? expected.guides[key] : expected).steps.find((s) => s.id === stepId);
            const silent = input?.kind !== 'microphone';
            step.media = { path, alt, autoplay: silent, loop: silent };
        }
        const publishedSteps = await checkGuides(tree, expected);
        const canonicalFiles = await readArchive(
            new Blob([await canonicalArchive(`examples/projects/${entry.downloadUrl}`)]),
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
        assert.deepEqual(new Set(canonicalTree.files.keys()), new Set(manifests(guide).keys()));
        const sourceSteps = await checkGuides(canonicalTree, guide);
        assert.ok(sourceSteps.every((step) => !step.media));

        for (const step of publishedSteps) {
            if (!step.media) continue;
            const blob = tree.files.get(step.media.path);
            assert.ok(blob && blob.size > 100 && blob.size <= PROJECT_FILE_LIMIT);
            const folder = `${media}/${entry.id}`;
            const preferred = `${folder}/variants/${appConfig.defaultTheme.system.dark}/en/${step.media.path}`;
            const source = await readFile(
                existsSync(preferred) ? preferred : `${folder}/${step.media.path}`,
            );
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
                assert.equal(step.media.loop, step.media.autoplay);
                assert.ok(
                    plan.clips.some(
                        (clip) => clip.path === step.media.path && clip.stepId === step.id,
                    ),
                );
            }
        }
    });
}

test('example video plans specify presentation cues and target ordinary project media', async () => {
    for (const plan of plans) {
        const guide = JSON.parse(await readFile(`${sources}/${plan.project}.json`, 'utf8'));
        for (const clip of plan.clips) {
            assert.ok(
                (clip.guide ? guide.guides[clip.guide] : guide).steps.some(
                    (step) => step.id === clip.stepId && !step.media,
                ),
            );
            assert.ok(clip.alt.trim());
            assert.ok(clip.title);
            const { actions } = resolveExampleClip(plan, clip);
            assert.ok(
                actions.some(
                    (action) => action.focus === true || (action.shot && action.motion === true),
                ),
            );
            assert.ok(actions.some((action) => action.callout));
        }
    }
});
