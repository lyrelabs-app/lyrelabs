// tests/contracts/platform/user-documentation.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { interfaceLanguages } from '../../../app/src/i18n.js';
import { browserCandidates, resolveChromium } from '../../../scripts/browser/chromium.mjs';
import {
    captureAppearances,
    captureLanguages,
    captureThemes,
} from '../../../scripts/capture/appearance.mjs';
import {
    loadExamplePlans,
    resolveExampleClip,
    sameCapture,
} from '../../../scripts/capture/plans.mjs';
import { resolveTarget, validateSemanticTarget } from '../../../scripts/capture/targets.mjs';
import {
    buildMediaCatalogue,
    missingRequiredMedia,
    publishMediaCatalogue,
    siteDir,
} from '../../../scripts/docs/media-catalogue.mjs';
import { guideClips, guideDir } from '../../../scripts/docs/walkthrough-plan.mjs';
import { themes } from '../../../src/settings/themes.ts';

const plan = JSON.parse(readFileSync('scripts/docs/user-guide-captures.json', 'utf8'));
const shots = plan.scenarios.flatMap((scenario) =>
    scenario.actions.filter((action) => action.shot),
);
const names = new Set(shots.map((action) => action.shot));

test('the documentation site publishes the user and developer guides', () => {
    assert.ok(existsSync(join(siteDir, 'docusaurus.config.ts')));
    assert.ok(existsSync(join(siteDir, '.synced-docs/developer/index.md')));
    assert.ok(existsSync(join(guideDir, 'index.mdx')));
    const owners = JSON.parse(
        readFileSync(join(siteDir, 'src/generated/docs-owners.json'), 'utf8'),
    );
    const platform = resolve(siteDir, owners['developer/index.md']);
    assert.ok(existsSync(join(platform, 'docs.manifest.json')));
    assert.deepEqual(readdirSync(join(siteDir, '.synced-docs')).sort(), ['developer', 'user']);
});

test('guide screenshot references match capture plan', () => {
    assert.equal(names.size, shots.length);
    const references = readdirSync(guideDir)
        .filter((name) => name.endsWith('.mdx'))
        .flatMap((name) =>
            [
                ...readFileSync(join(guideDir, name), 'utf8').matchAll(
                    /<Screenshot id="([a-z0-9-]+)" \/>/g,
                ),
            ].map((match) => match[1]),
        );
    assert.deepEqual(new Set(references), names);
});

test('published catalogue represents only valid, configured media assets', async () => {
    const catalogue = await buildMediaCatalogue();
    const index = join(siteDir, 'src/generated/media.json');
    if (existsSync(index)) assert.deepEqual(catalogue, JSON.parse(readFileSync(index, 'utf8')));
    const screenshots = join(siteDir, 'static/media/screenshots');
    for (const filename of existsSync(screenshots) ? readdirSync(screenshots) : []) {
        if (!filename.endsWith('.png')) continue;
        assert.ok(catalogue.screenshots[filename.slice(0, -4)], filename);
    }
    for (const clip of await guideClips()) {
        assert.ok(
            clip.actions.some((action) => action.focus === true),
            clip.id,
        );
        assert.ok(
            clip.actions.some((action) => action.callout),
            clip.id,
        );
        assert.ok(
            clip.actions.some((action) => action.op),
            clip.id,
        );
        const ready = Boolean(catalogue.walkthroughs[clip.id]);
        const paths = [
            '',
            ...captureThemes.flatMap((theme) =>
                captureLanguages.map((locale) => join('variants', theme, locale)),
            ),
        ];
        const available = paths.filter((variant) => {
            const base = join(siteDir, 'static/media/walkthroughs', variant, clip.id);
            const video = existsSync(base + '.webm');
            assert.equal(video, existsSync(base + '.png'), base);
            return video;
        });
        assert.equal(ready, available.length > 0, clip.id);
        if (ready) {
            const { src, poster } = catalogue.walkthroughs[clip.id];
            assert.ok(existsSync(join(siteDir, 'static', src)), src);
            assert.ok(existsSync(join(siteDir, 'static', poster)), poster);
        }
    }
});

test('incomplete media is excluded without rewriting guide content', async () => {
    const [clip] = await guideClips();
    const path = await mkdtemp(join(tmpdir(), 'lyrelabs-docs-'));
    try {
        const dir = join(path, 'static/media/walkthroughs');
        await mkdir(dir, { recursive: true });
        // Header-only fixtures exercise catalogue validation, not playback.
        await writeFile(join(dir, `${clip.id}.webm`), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]));
        assert.deepEqual((await buildMediaCatalogue(path, [clip])).walkthroughs, {});
        await writeFile(
            join(dir, `${clip.id}.png`),
            Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]),
        );
        assert.ok((await buildMediaCatalogue(path, [clip])).walkthroughs[clip.id]);
        await writeFile(join(dir, `${clip.id}.png`), 'not an image');
        assert.deepEqual((await buildMediaCatalogue(path, [clip])).walkthroughs, {});
        await publishMediaCatalogue(path);
        const first = readFileSync(join(path, 'src/generated/media.json'), 'utf8');
        await publishMediaCatalogue(path);
        assert.equal(readFileSync(join(path, 'src/generated/media.json'), 'utf8'), first);
    } finally {
        await rm(path, { recursive: true, force: true });
    }
});

test('browser discovery recognizes installed Chrome and honors explicit override', () => {
    assert.equal(
        resolveChromium({ env: {}, probe: (candidate) => candidate === 'google-chrome' }),
        'google-chrome',
    );
    assert.deepEqual(browserCandidates({ CHROMIUM: '/custom/chromium' }), ['/custom/chromium']);
    assert.throws(
        () => resolveChromium({ env: { CHROMIUM: '/missing' }, probe: () => false }),
        /not a working Chromium/,
    );
    assert.throws(
        () => resolveChromium({ env: {}, probe: () => false }),
        /capture:browser:install/,
    );
});

test('capture appearance settings agree with the real application catalogue', () => {
    assert.deepEqual(
        captureThemes,
        themes.map((theme) => theme.id),
    );
    assert.deepEqual(
        captureLanguages,
        interfaceLanguages.map((language) => language.id),
    );
    assert.deepEqual(captureAppearances({ theme: 'light', language: 'en, de, en' }), [
        { theme: 'light', language: 'en' },
        { theme: 'light', language: 'de' },
    ]);
    assert.throws(() => captureAppearances({ language: 'ui-audit' }), /Unsupported/);
});

test('semantic selectors escape labels and constrain every selector alternative and nested scope', () => {
    const target = {
        role: 'command',
        label: 'A "quoted", label',
        within: { control: 'panel', contentContains: 'second' },
    };
    validateSemanticTarget(target);
    const resolved = resolveTarget(target);
    assert.match(resolved.selector, /^:is\(\[data-capture-control="panel"\]\) :is\(button, a,/);
    assert.equal(resolved.withinTarget.contentContains, 'second');
    assert.throws(
        () => validateSemanticTarget({ role: 'button', within: { selector: '.legacy' } }),
        /Unsupported/,
    );
});

test('capture labels accept text and number substitutions in nested targets', () => {
    const within = { role: 'dialog', label: 'Editor options: {{0}}', args: ['refs.bib'] };
    const field = { role: 'textbox', label: 'Prediction {{0}} JSON', args: [1], within };
    validateSemanticTarget(field);
    for (const args of ['refs.bib', [null], [{ name: 'file' }], [Infinity]]) {
        assert.throws(
            () => validateSemanticTarget({ ...field, within: { ...within, args } }),
            /strings or numbers/,
        );
    }
});

test('example capture resolution shares the exact documentation recipe, not a scenario-name match', async () => {
    const docs = await guideClips();
    const plans = await loadExamplePlans();
    let shared = 0;
    for (const plan of plans)
        for (const clip of plan.clips) {
            const example = resolveExampleClip(plan, clip);
            assert.ok(example.width && example.height && example.quality);
            assert.ok(example.fps === undefined || Number.isInteger(example.fps));
            if (!clip.scenario) continue;
            assert.ok(
                example.actions.every((action) => !action.framing),
                clip.path,
            );
            const matched = docs.filter((doc) => sameCapture(doc, example));
            // A screenshot scenario may have its own example video without a guide video.
            if (!docs.some((doc) => doc.scenario === clip.scenario)) {
                assert.equal(matched.length, 0, clip.scenario);
                continue;
            }
            assert.equal(matched.length, 1, clip.scenario);
            assert.equal(sameCapture({ ...matched[0], through: 'different' }, example), false);
            assert.equal(
                sameCapture(
                    { ...matched[0], actions: [...matched[0].actions, { waitMs: 20 }] },
                    example,
                ),
                false,
            );
            shared++;
        }
    assert.ok(shared > 0);
    const typst = docs.find((doc) => doc.id === 'texlyre-source');
    assert.equal(typst?.scenario, 'texlyre-touying');
    assert.equal(typst.project, 'touying-metropolis');
});

test('every published screenshot, video and poster is indexed; no stale media files remain', async () => {
    const catalogue = await buildMediaCatalogue();
    const referenced = new Set();
    for (const group of Object.values(catalogue))
        for (const item of Object.values(group))
            for (const asset of [item, ...item.variants]) {
                referenced.add(asset.src);
                if (asset.poster) referenced.add(asset.poster);
            }
    const media = join(siteDir, 'static/media');
    const actual = (
        existsSync(media)
            ? readdirSync(media, {
                  recursive: true,
                  withFileTypes: true,
              })
            : []
    )
        .filter((entry) => entry.isFile())
        .map((entry) =>
            resolve(entry.parentPath, entry.name)
                .slice(resolve(siteDir, 'static').length + 1)
                .replaceAll('\\', '/'),
        )
        .filter((path) => !path.startsWith('media/apps/'));
    assert.deepEqual(new Set(actual), referenced);
});

test('production completeness requires automatic media, not interactive or local recordings', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lyrelabs-empty-docs-'));
    try {
        const missing = await missingRequiredMedia(directory);
        assert.ok(missing.includes('screenshot:sign-in'));
        assert.ok(missing.includes('video:simulation-play'));
        assert.ok(!missing.includes('screenshot:ros-recording'));
        assert.ok(!missing.includes('screenshot:walkthrough-presentation'));
        assert.deepEqual(await buildMediaCatalogue(directory), {
            screenshots: {},
            walkthroughs: {},
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('callable flow capture uses locale-independent control targets', () => {
    const scenario = plan.scenarios.find((item) => item.id === 'callable-flow');
    assert(scenario);
    const targets = scenario.actions
        .filter((action) => action.op === 'click')
        .map((action) => action.target);
    assert.deepEqual(
        targets.map((target) => target.control),
        ['flow-header-overflow', 'flow.publish-callable'],
    );
    for (const target of targets) validateSemanticTarget(target);
});
