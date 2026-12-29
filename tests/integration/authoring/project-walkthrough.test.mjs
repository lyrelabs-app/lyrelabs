// tests/integration/authoring/project-walkthrough.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { readArchive } from '../../../app/src/projects/archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import {
    parseWalkthrough,
    readWalkthrough,
    WALKTHROUGH_PROJECT,
} from '../../../app/src/projects/walkthrough.js';

const guide = {
    version: 1,
    title: 'Tutorial',
    steps: [
        {
            id: 'first',
            title: 'Explore',
            text: 'View data.',
            action: { kind: 'page', page: 'explore', label: 'Open Explore' },
        },
    ],
};
test('walkthroughs constrain actions to declarative supported capabilities and HTTPS', () => {
    assert.deepEqual(parseWalkthrough(guide), guide);
    const action = (action) => ({ ...guide, steps: [{ ...guide.steps[0], action }] });
    assert.throws(() => parseWalkthrough(action({ kind: 'run', code: 'eval()', label: 'Run' })));
    assert.throws(() =>
        parseWalkthrough(
            action({ kind: 'download', url: 'javascript:alert(1)', label: 'Download' }),
        ),
    );
    assert.throws(() =>
        parseWalkthrough(
            action({ kind: 'link-native', source: 'file', schema: {}, label: 'Link' }),
        ),
    );
    assert.throws(() => parseWalkthrough({ ...guide, steps: [guide.steps[0], guide.steps[0]] }));
    assert.throws(() =>
        parseWalkthrough({
            ...guide,
            steps: [{ ...guide.steps[0], media: { path: '../elsewhere.png', alt: 'image' } }],
        }),
    );
});
test('gallery examples ship editable guides and device file setup uses a native path schema', async () => {
    for (const id of ['wine-chemical-fingerprints', 'photographic-inspection-starter']) {
        const archive = await readArchive(
            new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
        );
        const [project] = JSON.parse(await archive.get('projects.json').text());
        const histories = await readProjectFileArchive(
            archive,
            `projects/${project.id}/lyrelabs/file-projects/`,
        );
        const history = histories.find((item) => item.head.id === WALKTHROUGH_PROJECT);
        assert.ok(history, id);
        const { guide, media } = await readWalkthrough(
            history.snapshots.find((s) => s.revision === history.head.revision),
        );
        assert.equal(guide.autoOpen, true);
        assert.ok(guide.steps.length >= 3);
        if (id === 'photographic-inspection-starter') {
            // Canonical project ZIPs are media-free. The capture plan and
            // authored guide must still agree on the three published clips.
            const source = parseWalkthrough(
                JSON.parse(await readFile(`examples/sources/walkthroughs/${id}.json`, 'utf8')),
            );
            const plan = JSON.parse(
                await readFile(`examples/sources/walkthroughs/${id}.capture.json`, 'utf8'),
            );
            assert.ok(source.steps.every((s) => !s.media));
            assert.equal(plan.clips.length, 3);
            assert.equal(new Set(plan.clips.map((c) => c.path)).size, 3);
            assert.ok(plan.clips.every((clip) => source.steps.some((s) => s.id === clip.stepId)));
            assert.equal(media.size, 0);
            assert.deepEqual(
                guide.steps.map((s) => s.id),
                source.steps.map((s) => s.id),
            );
            assert.ok(guide.steps.every((s) => !s.media));
            assert.ok(
                guide.steps.some(
                    (s) =>
                        s.action?.kind === 'link-native' &&
                        s.action.source === 'file' &&
                        s.optional,
                ),
            );
        }
    }
    const vehicle = parseWalkthrough(
        JSON.parse(
            await readFile('examples/sources/walkthroughs/vehicle-recording-setup.json', 'utf8'),
        ),
    );
    const vehiclePlan = JSON.parse(
        await readFile(
            'examples/sources/walkthroughs/vehicle-recording-setup.capture.json',
            'utf8',
        ),
    );
    const link = vehiclePlan.clips.find((clip) => clip.path === 'link-device.webm');
    assert.ok(
        vehicle.steps.some(
            (s) =>
                s.action?.kind === 'link-native' &&
                s.action.schema.adapter === 'paths' &&
                !s.media &&
                s.id === link?.stepId,
        ),
    );
});

test('mixed modal and spotlight steps use registered targets and reject arbitrary selectors', () => {
    const step = {
        ...guide.steps[0],
        presentation: 'spotlight',
        target: 'navigation.flows',
        media: { path: 'intro.webm', alt: 'Flow editing recording', autoplay: true, loop: true },
    };
    assert.deepEqual(parseWalkthrough({ ...guide, steps: [step] }).steps[0], step);
    for (const target of ['#file', 'button', 'navigation.missing']) {
        assert.throws(() => parseWalkthrough({ ...guide, steps: [{ ...step, target }] }), /target/);
    }
    assert.throws(
        () =>
            parseWalkthrough({
                ...guide,
                steps: [
                    {
                        ...step,
                        action: { kind: 'open-linked', linkStep: 'missing', label: 'Open' },
                    },
                ],
            }),
        /earlier/,
    );
});

test('walkthrough authoring uses the revisioned project-file store and discovers plugin-owned targets', async () => {
    const { saveWalkthrough, walkthroughAuthoringInfo } = await import(
        '../../../app/src/projects/walkthrough-authoring.js'
    );
    const { walkthroughCapabilities } = await import(
        '../../../app/src/capabilities/walkthroughs.js'
    );
    const scope = { userId: 'author', projectId: 'project' };
    let head;
    const store = {
        async read(id) {
            assert.equal(id, WALKTHROUGH_PROJECT);
            return head;
        },
        async commit(id, snapshot, expected) {
            assert.equal(id, WALKTHROUGH_PROJECT);
            assert.equal(expected, null);
            head = snapshot;
        },
        async commitDraft(id, snapshot, expected, token) {
            assert.equal(id, WALKTHROUGH_PROJECT);
            assert.equal(expected, head.revision);
            assert.equal(token, null);
            head = snapshot;
        },
    };
    const imageGuide = {
        ...guide,
        steps: [{ ...guide.steps[0], media: { path: 'intro.png', alt: 'Intro' } }],
    };
    const revision = await saveWalkthrough(
        store,
        scope,
        imageGuide,
        null,
        new Map([['intro.png', new Blob(['image'], { type: 'image/png' })]]),
    );
    assert.equal((await readWalkthrough(head)).media.size, 1);
    const context = { guard() {}, scope, store };
    const description = JSON.parse(await walkthroughCapabilities.describe({}, context));
    assert.ok(description.targets.some((target) => target.id === 'flows.canvas'));
    const info = walkthroughAuthoringInfo();
    assert.ok(info.targets.some((target) => target.id === 'ide.explorer'));
    assert.equal(
        JSON.parse(await walkthroughCapabilities.validate({ guide: imageGuide }, context)).valid,
        true,
    );
    const updated = { ...imageGuide, title: 'Updated guide' };
    const result = JSON.parse(
        await walkthroughCapabilities.save({ guide: updated, revision }, context),
    );
    assert.equal(result.revision, head.revision);
    assert.equal((await readWalkthrough(head)).guide.title, 'Updated guide');
    assert.equal((await readWalkthrough(head)).media.size, 1);
    await assert.rejects(
        () => walkthroughCapabilities.save({ guide: imageGuide, revision }, context),
        /changed/,
    );
});

test('walkthrough media shares the project storage contract and removes superseded draft media before committing', async () => {
    const { saveWalkthrough } = await import('../../../app/src/projects/walkthrough-authoring.js');
    const { projectTree } = await import('../../../app/src/projects/project-files.js');
    const { validateIllustration } = await import('../../../app/src/media/presentation-policy.js');
    const { PROJECT_FILE_LIMIT } = await import('../../../app/src/data/portable-limits.js');
    const mib = 1024 ** 2;
    const part = new Blob([new Uint8Array(mib)]);
    const makeClip = (size, suffix) =>
        new Blob([...Array(size).fill(part), suffix], { type: 'video/webm' });
    const a = makeClip(34, 'a'),
        b = makeClip(34, 'b');
    const oversized = new Blob([], { type: 'video/webm' });
    Object.defineProperty(oversized, 'size', { value: PROJECT_FILE_LIMIT + 1 });
    assert.throws(() => validateIllustration(oversized), /128/);
    const stale = 'media/12345678-1234-1234-1234-123456789abc-unused.webm';
    let head;
    const store = {
        async read() {
            return head;
        },
        async commit(_id, snapshot) {
            head = snapshot;
        },
        async commitDraft(_id, snapshot) {
            head = snapshot;
        },
    };
    const guideWithClips = {
        ...guide,
        steps: [
            { ...guide.steps[0], media: { path: 'first.webm', alt: 'First' } },
            { ...guide.steps[0], id: 'second', media: { path: 'second.webm', alt: 'Second' } },
        ],
    };
    await saveWalkthrough(
        store,
        { userId: 'author', projectId: 'project' },
        guideWithClips,
        null,
        new Map([
            ['first.webm', a],
            ['second.webm', b],
            [stale, new Blob(['unused'], { type: 'video/webm' })],
        ]),
    );
    assert.equal((await readWalkthrough(head)).media.size, 2);
    assert.ok(!projectTree(head).files.has(stale));
    assert.equal(projectTree(head).files.get('first.webm').size, a.size);
});

test('main selection keeps guide paths stable and rejects stale changes', async () => {
    const { saveWalkthrough, manageWalkthrough } = await import(
        '../../../app/src/projects/walkthrough-authoring.js'
    );
    const { readWalkthroughs } = await import('../../../app/src/projects/walkthrough.js');
    let head;
    const store = {
        read: async () => head,
        commit: async (_, snapshot) => {
            head = snapshot;
        },
        commitDraft: async (_, snapshot) => {
            head = snapshot;
        },
    };
    const scope = { userId: 'author', projectId: 'project' };
    const guard = () => {};
    const other = 'guides/other.json';
    const initial = await saveWalkthrough(store, scope, guide, null);
    const revision = await saveWalkthrough(
        store,
        scope,
        { ...guide, title: 'Second' },
        initial,
        new Map(),
        guard,
        other,
    );
    assert.equal((await readWalkthrough(head)).guide.title, guide.title);
    await manageWalkthrough(store, scope, other, revision, 'main', guard);
    assert.deepEqual(
        (await readWalkthroughs(head)).map((g) => g.path),
        [other, 'walkthrough.json'],
    );
    assert.equal((await readWalkthrough(head)).guide.title, 'Second');
    assert.equal((await readWalkthrough(head, 'walkthrough.json')).guide.title, guide.title);
    await assert.rejects(manageWalkthrough(store, scope, other, revision, 'delete', guard));
    await manageWalkthrough(store, scope, other, head.revision, 'delete', guard);
    assert.equal((await readWalkthrough(head)).guide.title, guide.title);
    await manageWalkthrough(store, scope, 'walkthrough.json', head.revision, 'delete', guard);
    assert.deepEqual(await readWalkthroughs(head), []);
});
