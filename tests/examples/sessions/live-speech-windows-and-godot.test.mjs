// tests/examples/sessions/live-speech-windows-and-godot.test.mjs

import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
    actionUsesKey,
    isActionSpace,
    keyboardAction,
} from '../../../app/src/domains/simulation/action-space.js';
import { browserPreviewProvider } from '../../../app/src/domains/simulation/providers.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { parseFlow } from '../../../app/src/flows/graph.js';
import { encodePCM, readPCM } from '../../../app/src/media/pcm.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import { ownsLivePacket } from '../../../app/src/streaming/aligned-packets.js';
import { LivePipeline } from '../../../app/src/streaming/runtime.js';
import { eligibleLiveWorkflow, workflowProcessor } from '../../../app/src/streaming/workflow.js';

const load = (id) => openAsBlob(`examples/projects/${id}/${id}.zip`).then(readArchive);
const packet = (sequence, start = 100 + sequence * 1000) => ({
    sourceId: 'microphone.pcm',
    sequence,
    timeMs: start,
    durationMs: 1000,
    asset: {
        name: 'window.wav',
        mime: 'audio/wav',
        blob: encodePCM([new Float32Array(16000)], 16000),
    },
});
const wait = async (predicate) => {
    for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail('Timed out waiting for live processing');
};

test('derived live window ownership requires the selected sequence, same source, bounded contiguous captured history', () => {
    const history = Array.from({ length: 5 }, (_, i) => packet(i));
    const anchor = history[4];
    const target = { ...anchor, timeMs: 100, durationMs: 5000 };
    assert.equal(ownsLivePacket(target, anchor, history, 5000), true);
    assert.equal(ownsLivePacket(target, anchor, history, 0), false);
    assert.equal(
        ownsLivePacket(
            target,
            anchor,
            history.filter((p) => p.sequence !== 2),
            5000,
        ),
        false,
    );
    assert.equal(
        ownsLivePacket({ ...target, sourceId: 'unrelated' }, anchor, history, 5000),
        false,
    );
    assert.equal(ownsLivePacket({ ...target, sequence: 3 }, anchor, history, 5000), false);
    assert.equal(
        ownsLivePacket({ ...target, timeMs: 0, durationMs: 5100 }, anchor, history, 5000),
        false,
    );
    assert.equal(ownsLivePacket({ ...target, durationMs: 5100 }, anchor, history, 5000), false);
    assert.equal(ownsLivePacket(anchor, anchor), true);
    assert.equal(
        ownsLivePacket({ ...anchor, timeMs: anchor.timeMs + 500, durationMs: 500 }, anchor),
        true,
    );
});

test('actual bundled speech Flow accepts two overlapping retained nine-second audio windows', async () => {
    const previous = globalThis.OfflineAudioContext;
    globalThis.OfflineAudioContext = class {
        async decodeAudioData(buffer) {
            const pcm = await readPCM(new Blob([buffer]), new AbortController().signal);
            assert.equal(pcm.sampleRate, 16000);
            const data = Array.from({ length: pcm.channels }, (_, c) =>
                Float32Array.from({ length: pcm.frames }, (_, i) => pcm.sample(i, c)),
            );
            return {
                numberOfChannels: pcm.channels,
                length: pcm.frames,
                duration: pcm.frames / pcm.sampleRate,
                sampleRate: pcm.sampleRate,
                getChannelData: (c) => data[c],
            };
        }
    };
    let pipeline;
    try {
        const files = await load('live-speech-transcription'),
            [project] = JSON.parse(await files.get('projects.json').text());
        const lab = await readLaboratoryArchive(files, project.id),
            registry = createNodeRegistry();
        const flow = lab.workflow.flows.find((f) => f.id === 'live-speech-transcription');
        assert.ok(eligibleLiveWorkflow(flow, registry));
        const histories = await readProjectFileArchive(
            files,
            `projects/${project.id}/lyrelabs/file-projects/`,
        );
        const def = workflowProcessor(flow, registry, ['audio'], {
            openRuntime: () => ({
                models: {
                    readFileProject: async (id, revision) =>
                        histories
                            .find((h) => h.head.id === id)
                            ?.snapshots.find((s) => s.revision === revision),
                },
                dispose() {},
            }),
        });
        const observations = [],
            errors = [],
            recorded = [];
        pipeline = new LivePipeline(
            [{ definition: def, intervalMs: 1000, bindings: { audio: 'microphone.pcm' } }],
            (row) => observations.push(row),
            (_id, error) => errors.push(error),
            async (rows) => {
                recorded.push(...rows);
                return true;
            },
        );
        pipeline.bindRecording('cp05-audio-test');
        await pipeline.initialize();
        for (let i = 0; i < 10; i++) {
            const prior = pipeline.stats()[def.id];
            pipeline.offer(packet(i));
            await wait(() => {
                const s = pipeline.stats()[def.id];
                return errors.length || s.processed + s.skipped > prior.processed + prior.skipped;
            });
            assert.deepEqual(errors, []);
        }
        assert.equal(observations.length, 10);
        assert.equal(recorded.length, 10);
        for (const row of observations) {
            assert.equal(row.durationMs, 9000);
            assert.equal(row.timeMs, 100 + (row.sequence - 8) * 1000);
            assert.equal(row.provenance.liveInputs[0].window.samples.length, 9);
            assert.equal(row.provenance.liveInputs[0].window.startMs, row.timeMs);
        }
        assert.equal(pipeline.stats()[def.id].processed, 2);
    } finally {
        pipeline?.stop();
        if (previous === undefined) delete globalThis.OfflineAudioContext;
        else globalThis.OfflineAudioContext = previous;
    }
});

test('provider-authored keyboard bindings are validated and momentary, without mutating control baselines', () => {
    const space = {
        kind: 'single',
        space: {
            kind: 'box',
            low: [-1, -1],
            high: [1, 1],
            initial: [0, 0],
            keys: [
                ['ArrowLeft', 'ArrowRight'],
                ['ArrowUp', 'ArrowDown'],
            ],
        },
    };
    assert.ok(isActionSpace(space));
    assert.equal(actionUsesKey(space, 'ArrowUp'), true);
    assert.equal(actionUsesKey(space, 'Space'), false);
    const baseline = [0.2, 0];
    assert.deepEqual(keyboardAction(space, baseline, new Set(['ArrowLeft', 'ArrowUp'])), [-1, -1]);
    assert.deepEqual(keyboardAction(space, baseline, new Set(['ArrowLeft', 'ArrowRight'])), [0, 0]);
    assert.deepEqual(keyboardAction(space, baseline, new Set()), baseline);
    assert.deepEqual(baseline, [0.2, 0]);
    assert.equal(
        isActionSpace({
            ...space,
            space: {
                ...space.space,
                keys: [
                    ['ArrowLeft', 'ArrowRight'],
                    ['ArrowLeft', 'ArrowDown'],
                ],
            },
        }),
        false,
    );
    assert.equal(
        isActionSpace({
            ...space,
            space: { ...space.space, keys: [['Space', 'ArrowRight'], null] },
        }),
        false,
    );
});

test('warehouse example uses the browser Godot provider, a valid scripted Flow and revision-pinned Godot source', async () => {
    const files = await load('godot-browser-starter'),
        [project] = JSON.parse(await files.get('projects.json').text()),
        root = `projects/${project.id}/lyrelabs/`;
    const record = JSON.parse(
        (
            await files.get(`${root}datasets/godot-browser-starter-data/records/0.jsonl`).text()
        ).trim(),
    );
    const scenario = JSON.parse(
        await files
            .get(`${root}datasets/godot-browser-starter-data/assets/${record.assets[0].hash}`)
            .text(),
    );
    assert.equal(scenario.config.id, 'warehouse-navigation');
    assert.equal(browserPreviewProvider(scenario)?.id, 'godot');
    assert.equal(browserPreviewProvider(scenario).acceptsRemote(scenario), false);
    const lab = await readLaboratoryArchive(files, project.id),
        flow = parseFlow(JSON.stringify(lab.workflow.flows[0]), createNodeRegistry());
    const actions = JSON.parse(
        flow.nodes.find((n) => n.type === 'simulation.provider-episode').settings.actions,
    );
    assert.ok(actions.length <= scenario.maxSteps);
    const canonical = await load('godot-project-starter'),
        [meta] = JSON.parse(await canonical.get('projects.json').text());
    const [history] = await readProjectFileArchive(
        canonical,
        `projects/${meta.id}/lyrelabs/file-projects/`,
    );
    const snapshot = history.snapshots.find((s) => s.revision === history.head.revision);
    assert.ok(snapshot.manifest.files.some((f) => f.path === 'warehouse.gd'));
    assert.ok(snapshot.manifest.files.some((f) => f.path === 'warehouse.tscn'));
    let x = 80,
        y = 550,
        waypoint = 0;
    const targets = [
            [310, 550],
            [310, 100],
            [550, 100],
            [550, 510],
        ],
        walls = [
            [200, 40, 240, 460],
            [400, 180, 440, 600],
            [45, 190, 135, 235],
            [490, 310, 518, 405],
        ];
    for (const [dx, dy] of actions) {
        if (waypoint === targets.length) break;
        x += 10 * dx;
        y += 10 * dy;
        assert.ok(
            walls.every(
                ([l, t, r, b]) =>
                    Math.hypot(x - Math.max(l, Math.min(r, x)), y - Math.max(t, Math.min(b, y))) >
                    13,
            ),
        );
        if (Math.hypot(x - targets[waypoint][0], y - targets[waypoint][1]) <= 24) waypoint++;
    }
    assert.equal(waypoint, 4);
});

test('every example has a unique domain-task title and synchronized project metadata', async () => {
    const entries = JSON.parse(await readFile('examples/projects/index.json', 'utf8')).templates;
    assert.equal(new Set(entries.map((e) => e.name)).size, entries.length);
    assert.ok(
        entries.every(
            (e) => e.name.startsWith(`${e.category} · `) && e.name.split(' · ').length === 2,
        ),
    );
    for (const id of [
        'godot-browser-starter',
        'godot-project-starter',
        'live-speech-transcription',
        'rapier-browser-starter',
        'scientific-climate-starter',
    ]) {
        const entry = entries.find((e) => e.id === id),
            files = await load(id),
            [project] = JSON.parse(await files.get('projects.json').text());
        assert.equal(project.name, entry.name);
        assert.equal(project.description, entry.description);
        assert.deepEqual(project.tags, entry.tags);
        const lab = await readLaboratoryArchive(files, project.id);
        assert.equal(lab.workflow.name, entry.name);
    }
});
