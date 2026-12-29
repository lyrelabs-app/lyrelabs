// tests/contracts/platform/capture-pacing.test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { captureBrowserMode } from '../../../scripts/capture/browser.mjs';
import { clipPresentation } from '../../../scripts/capture/clip.mjs';
import { common, docsSite, examplesRoot } from '../../../scripts/capture/config.mjs';
import { screenshot } from '../../../scripts/capture/framing.mjs';
import { loadExamplePlans, plan, resolveExampleClip } from '../../../scripts/capture/plans.mjs';
import {
    captureProfile,
    captureProfilePath,
    matchesCaptureProfile,
    writeCaptureProfile,
} from '../../../scripts/capture/profile.mjs';
import { guideClips } from '../../../scripts/docs/walkthrough-plan.mjs';

test('every documentation clip inherits one validated pacing contract', async () => {
    for (const clip of await guideClips()) {
        const options = await clipPresentation(clip);
        assert.equal(options.pacing.preClick, true);
        assert.equal(options.frameRate, clip.presentation?.frameRate ?? clip.fps ?? 60, clip.id);
        const lead = clip.presentation?.pacing?.leadMs;
        if (lead === undefined) assert.ok(options.pacing.leadMs >= 1000, clip.id);
        else assert.equal(options.pacing.leadMs, lead, clip.id);
    }
});

test('capture override and file mutation cannot reuse an incompatible recording', async () => {
    const clip = (await guideClips())[0],
        appearance = { theme: 'dark', language: 'en' };
    const options = await clipPresentation(clip);
    const profile = captureProfile(clip, appearance, options);
    const changed = await clipPresentation(clip, { 'lead-ms': '2500', fps: '48' });
    assert.equal(changed.pacing.leadMs, 2500);
    assert.equal(changed.frameRate, 48);
    assert.notEqual(captureProfile(clip, appearance, changed), profile);
    await assert.rejects(clipPresentation(clip, { fps: '100' }), /Invalid/);
    const directory = await mkdtemp(join(tmpdir(), 'lyre-capture-profile-'));
    try {
        const path = join(directory, 'capture.webm');
        await writeFile(path, 'recording');
        assert.equal(await matchesCaptureProfile(path, profile), false);
        await writeCaptureProfile(path, profile);
        assert.equal(await matchesCaptureProfile(path, profile), true);
        assert.equal(
            await matchesCaptureProfile(path, captureProfile(clip, appearance, changed)),
            false,
        );
        await writeFile(path, 'modified recording');
        assert.equal(await matchesCaptureProfile(path, profile), false);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('visible Chromium and motion-source changes invalidate an existing capture profile', async () => {
    const clip = (await guideClips())[0];
    const appearance = { theme: 'dark', language: 'en' };
    const options = await clipPresentation(clip);
    const env = { LYRELABS_CAPTURE_GPU: 'hardware' };
    const profile = captureProfile(clip, appearance, options, env);
    assert.equal(captureBrowserMode(env), 'headed');
    assert.equal(captureBrowserMode(env, true), 'headed');
    const headless = { ...env, LYRELABS_CAPTURE_HEADED: '0' };
    assert.equal(captureBrowserMode(headless), 'headless');
    assert.equal(captureBrowserMode(headless, true), 'headed');
    assert.equal(
        captureBrowserMode({ LYRELABS_CAPTURE_GPU: 'software', DISPLAY: ':0' }),
        'headless',
    );
    assert.equal(captureBrowserMode({ LYRELABS_CAPTURE_GPU: 'auto', DISPLAY: ':0' }), 'headed');
    assert.notEqual(captureProfile(clip, appearance, options, headless), profile);
    assert.notEqual(
        captureProfile(clip, appearance, options, {
            ...env,
            LYRELABS_CAPTURE_MOTION_SOURCE: 'screenshot',
        }),
        profile,
    );
    assert.throws(() => captureBrowserMode({ LYRELABS_CAPTURE_HEADED: 'true' }), /must be 0/);
});

test('guide and example clips inherit the configured viewport unless a plan overrides it', async () => {
    const definitions = new Map(plan.clips.map((clip) => [clip.id, clip]));
    for (const clip of await guideClips()) {
        const source = definitions.get(clip.id);
        assert.equal(clip.width, source.width ?? plan.width ?? common.width, clip.id);
        assert.equal(clip.height, source.height ?? plan.height ?? common.height, clip.id);
        assert.ok(Number.isInteger(clip.width) && Number.isInteger(clip.height), clip.id);
        assert.ok(clip.width > 0 && clip.height > 0, clip.id);
    }
    for (const project of await loadExamplePlans()) {
        for (const clip of project.clips) {
            const { id, width, height } = resolveExampleClip(project, clip);
            assert.equal(width, clip.width ?? project.width ?? common.width, id);
            assert.equal(height, clip.height ?? project.height ?? common.height, id);
            assert.ok(Number.isInteger(width) && Number.isInteger(height), id);
            assert.ok(width > height && height > 0, id);
        }
    }
});

test('documentation capture profiles are not public static assets', () => {
    const video = join(docsSite, 'static/media/walkthroughs/variants/light/de/demo.webm');
    assert.equal(
        captureProfilePath(video),
        join(docsSite, '.capture-profiles/variants/light/de/demo.webm.capture.json'),
    );
    const example = join(examplesRoot, 'generated/walkthroughs/demo.webm');
    assert.equal(captureProfilePath(example), `${example}.capture.json`);
});

test('embedded HTML controls keep the same pixel density as the capture viewport', async () => {
    const { frameCaptureScale } = await import('../../../scripts/capture/workspace.mjs');
    assert.equal(frameCaptureScale([{ waitMs: 500 }, { op: 'select', frame: 'about:srcdoc' }]), 1);
    assert.equal(frameCaptureScale([{ op: 'select' }]), undefined);
});

test('a transient compositor failure retries the still without repeating project gestures', async () => {
    let attempts = 0;
    const page = {
        async screenshot() {
            if (++attempts === 1) throw Error('Unable to capture screenshot');
            return 'ready';
        },
    };
    assert.equal(await screenshot(page), 'ready');
    assert.equal(attempts, 2);
    await assert.rejects(
        screenshot({
            async screenshot() {
                throw Error('Page closed');
            },
        }),
        /Page closed/,
    );
});
