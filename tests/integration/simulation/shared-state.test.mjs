// tests/integration/simulation/shared-state.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { CheckpointState } from '../../../app/src/domains/simulation/checkpoint-state.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import {
    ProjectFileExchange,
    publishProjectFileOutputs,
    writableProjectPath,
} from '../../../app/src/projects/project-file-exchange.js';
import {
    editProjectFiles,
    projectFileResolver,
    snapshotProjectFiles,
} from '../../../app/src/projects/project-files.js';

const signal = new AbortController().signal;
const blob = (text) => new Blob([text], { type: 'text/plain' });
test('shared checkpoint lifecycle retains exact binary state', async () => {
    let stored;
    const store = {
        async read() {
            return stored;
        },
        async write(file) {
            stored = file;
        },
    };
    const codec = {
        encode: (data) => new Blob([data]),
        decode: async (file) => new Uint8Array(await file.arrayBuffer()),
    };
    const original = Uint8Array.of(0, 127, 255, 4);
    await new CheckpointState(store).save(original, codec, signal);
    const resumed = new CheckpointState(store);
    await resumed.load(codec, signal);
    assert.equal(resumed.storage, 'saved');
    assert.deepEqual(resumed.current, original);
    const invalid = new CheckpointState(store);
    await invalid.load(
        {
            ...codec,
            decode() {
                throw Error('schema');
            },
        },
        signal,
    );
    assert.equal(invalid.storage, 'error');
    assert.equal(invalid.available, false);
});
test('runtime writes merge unrelated edits, preserve drafts and reject stale revisions', async () => {
    let head = await snapshotProjectFiles({
        files: new Map([
            ['leaderboard.py', blob('GAMES = []')],
            ['notes.txt', blob('old')],
        ]),
        directories: [],
    });
    let draft,
        changes = 0;
    const store = {
        async read() {
            return head;
        },
        async readDraft() {
            return draft;
        },
        async commit(_id, next, expected) {
            assert.equal(expected, head.revision);
            head = next;
        },
    };
    const file = new ProjectFileExchange(
        store,
        'demo',
        'leaderboard.py',
        'utf8',
        'text/plain',
        undefined,
        () => changes++,
    );
    const initial = await file.exchange({}, signal);
    assert.equal(initial.content, 'GAMES = []');
    assert.equal((await file.exchange({}, signal)).content, undefined);
    head = await editProjectFiles(head, [{ type: 'write', path: 'notes.txt', blob: blob('new') }]);
    const request = {
        id: 'one',
        action: 'write',
        expected: initial.version,
        content: 'GAMES = [1]',
    };
    assert.equal((await file.exchange(request, signal)).status, 'saved');
    assert.equal(changes, 1);
    await file.exchange(request, signal);
    assert.equal(changes, 1);
    assert.equal(await projectFileResolver(head).read('notes.txt').text(), 'new');
    const base = head;
    draft = {
        snapshot: await editProjectFiles(head, [
            { type: 'write', path: 'leaderboard.py', blob: blob('draft') },
        ]),
    };
    assert.equal(
        (
            await file.exchange(
                {
                    ...request,
                    id: 'two',
                    expected: head.manifest.files.find((f) => f.path === 'leaderboard.py').hash,
                    content: 'GAMES = [2]',
                },
                signal,
            )
        ).status,
        'conflict',
    );
    draft = undefined;
    head = await editProjectFiles(head, [
        { type: 'write', path: 'leaderboard.py', blob: blob('other') },
    ]);
    await assert.rejects(
        publishProjectFileOutputs(
            store,
            'demo',
            base,
            [{ port: 'a', path: 'leaderboard.py', mime: 'text/plain' }],
            { a: { type: 'binary.blob', value: { blob: blob('stale') } } },
            signal,
        ),
        /conflict/,
    );
    await publishProjectFileOutputs(
        store,
        'demo',
        head,
        [{ port: 'a', path: 'results/new.txt', mime: 'text/plain' }],
        { a: { type: 'binary.blob', value: { blob: blob('result') } } },
        signal,
    );
    assert.equal(await projectFileResolver(head).read('results/new.txt').text(), 'result');
    assert.throws(() => writableProjectPath('../file'));
    assert.throws(() => writableProjectPath('.lyrelabs/tasks.json'));
});
test('Living Maze mission flows bind the common checkpoint block', async () => {
    const archive = await readArchive(
        new Blob([
            await readFile(
                new URL(
                    '../../../examples/projects/living-maze-3d-starter/living-maze-3d-starter.zip',
                    import.meta.url,
                ),
            ),
        ]),
    );
    const [project] = JSON.parse(await archive.get('projects.json').text());
    const lab = await readLaboratoryArchive(archive, project.id);
    const flows = lab.workflow.flows.filter((f) =>
        f.nodes.some((n) => n.type === 'simulation.program-checkpoint'),
    );
    assert.equal(flows.length, 2);
    for (const f of flows) {
        assert.deepEqual(validateGraph(f, createNodeRegistry()).errors, []);
        assert.ok(f.nodes.some((n) => n.type === 'simulation.session' && n.version === 5));
        assert.ok(
            f.nodes.some((n) => n.type === 'simulation.program-checkpoint' && n.version === 2),
        );
    }
});
