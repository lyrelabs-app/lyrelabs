// tests/examples/workspace/example-catalog.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { exampleCatalog } from '../../../app/src/recipes/packages/lyrelabs.attention-models/examples.js';
import { unpackSession } from '../../../app/src/session/archive.js';
import { fetchExample, filterExamples } from '../../../app/src/workspace/state/example-catalog.js';

const asset = (path) => readFile(new URL(`../../../app/${path}`, import.meta.url));

test('catalogue has unique entries, searchable metadata and real bundled assets', async () => {
    assert.equal(new Set(exampleCatalog.map((entry) => entry.id)).size, exampleCatalog.length);
    assert.ok(exampleCatalog.length >= 12);
    assert.equal(filterExamples('  SCROLLING  fixation ', '', exampleCatalog)[0].id, 'scroll');
    assert.deepEqual(
        filterExamples('audio', 'Audiovisual', exampleCatalog).map((entry) => entry.id),
        ['audiovisual', 'av-replay'],
    );
    assert.equal(filterExamples('not a real example', '', exampleCatalog).length, 0);
    for (const entry of exampleCatalog) {
        assert.ok((await asset(entry.thumbnail)).length > 0, entry.id);
        assert.ok((await asset(entry.asset)).length > 0, entry.id);
    }
});

test('local example loader handles MIME types and missing assets', async () => {
    for (const entry of exampleCatalog) {
        const blob = await fetchExample(
            entry,
            async (path) => new Response(await asset(path.slice(2))),
        );
        assert.equal(blob.type, entry.mime);
        if (entry.kind === 'session') {
            const row = await unpackSession(blob);
            assert.equal(row.name, entry.title);
            if (entry.id === 'dashboard') {
                assert.ok(row.events.length > 0);
                assert.equal(row.maps[0].values.length, 64 * 36);
            } else if (entry.id === 'scroll') {
                assert.equal(row.media.type, 'video/webm');
                assert.ok(row.events.length > 0);
                assert.equal(row.context.observations.length, 1);
            } else if (entry.id === 'pdf-replay') {
                assert.equal(row.media.type, 'application/pdf');
                assert.equal(row.stimulusEvents.length, 3);
                assert.equal(row.events.at(-1).page, 3);
            } else if (entry.id === 'activity') {
                assert.equal(row.media, null);
                assert.equal(row.context.observations.length, 2);
            }
        }
    }
    await assert.rejects(
        fetchExample(exampleCatalog[0], async () => new Response(null, { status: 404 })),
        /HTTP 404/,
    );
    await assert.rejects(
        fetchExample(exampleCatalog[0], async () => new Response('')),
        /empty/,
    );
});

test('all six scientific examples project into the common viewer and keep source evidence', async () => {
    const { projectViewerSession, openWorkspaceExample } = await import(
        '../../../app/src/session/library-operations.js'
    );
    const { workspaceRuntimes } = await import('../../../app/src/workspace/runtime.js');
    const { clearFlowSample, selectedFlowSample } = await import(
        '../../../app/src/flows/sample.js'
    );
    try {
        for (const entry of exampleCatalog.filter((entry) => entry.kind === 'session')) {
            const row = await unpackSession(new Blob([await asset(entry.asset)]));
            const projected = await projectViewerSession(row);
            if (!row.media) {
                assert.equal(projected.sample.mime, 'application/json');
                assert.equal(projected.sample.viewerStaticDurationMs, row.duration);
                assert.deepEqual(projected.sample.viewerContext, row.context);
                assert.deepEqual(projected.sample.viewerDraft.items, []);
                const evidence = JSON.parse(await projected.sample.blob.text());
                assert.equal(evidence.originalMedia, false);
                assert.equal(evidence.activity[0].hasSnapshot, true);
                assert.deepEqual(
                    await unpackSession(projected.sample.attachments[0].blob, row.id),
                    row,
                );
                await openWorkspaceExample(
                    entry,
                    () => true,
                    async (path) => new Response(await asset(path.slice(2))),
                );
                assert.equal(selectedFlowSample().mime, 'application/json');
                assert.equal(workspaceRuntimes.state('gaze.workspace', 1), 'idle');
                continue;
            }
            assert.ok(projected.sample.viewerDraft.items.length > 0);
            assert.deepEqual(
                new Uint8Array(await projected.sample.blob.arrayBuffer()),
                new Uint8Array(await row.media.arrayBuffer()),
            );
            assert.ok(
                projected.sample.attachments.some(
                    (a) => a.name === 'original-scientific-report.json',
                ),
            );
            if (entry.id === 'pdf-replay')
                assert.equal(projected.sample.viewerDocumentTimeline.visits.length, 3);
            await openWorkspaceExample(
                entry,
                () => true,
                async (path) => new Response(await asset(path.slice(2))),
            );
            assert.ok(selectedFlowSample().viewerDraft.items.length > 0);
            assert.equal(workspaceRuntimes.state('gaze.workspace', 1), 'idle');
        }
    } finally {
        clearFlowSample();
    }
});
