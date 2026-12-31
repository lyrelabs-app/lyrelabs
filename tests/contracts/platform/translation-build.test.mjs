// tests/contracts/platform/translation-build.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { collectLocales, localeId, translationOrder } from '../../../scripts/i18n/locales.mjs';
import {
    baseEnglish,
    localeTemplate,
    matchesPlaceholders,
} from '../../../scripts/i18n/plurals.mjs';

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'lyrelabs-locales-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    function pack(id) {
        const path = join(dir, id);
        mkdirSync(path);
        return {
            id,
            path,
            put(locale, entries) {
                writeFileSync(join(path, `${locale}.json`), JSON.stringify(entries));
            },
        };
    }
    return ['core', 'a', 'b', 'app'].map(pack);
}

test('translationPriority sets pack precedence independently of plugin order', (t) => {
    const [core, a, b, host] = fixture(t);
    const packs = [core, host, a, b];
    core.put('en', { Save: 'Save', Open: 'Open' });
    core.put('de', { Save: 'Speichern', Open: 'Öffnen' });
    a.put('de', { Save: 'Übernehmen' });
    b.put('de', { Save: 'Sichern' });
    b.put('de-CH', { Open: 'Öffnen' });
    host.put('de', { Open: 'Aufmachen' });
    function build(priority) {
        const layers = translationOrder(packs, host, priority);
        return collectLocales(
            layers.map(({ path }) => path),
            layers.map(({ id }) => id),
        );
    }
    assert.equal(build().locales.get('de').Save, 'Sichern');
    const { locales, report } = build(['b', 'a']);
    assert.equal(locales.get('de-CH').Save, 'Übernehmen');
    assert.equal(locales.get('de-CH').Open, 'Aufmachen');
    assert.deepEqual(
        report.de.overrides.filter(({ key }) => key === 'Save'),
        [
            { key: 'Save', from: 'core', to: 'b' },
            { key: 'Save', from: 'b', to: 'a' },
        ],
    );
    assert.deepEqual(packs, [core, host, a, b]);
    for (const priority of [['unknown'], ['a', 'a'], ['app'], ['core'], 'a'])
        assert.throws(() => build(priority), /translationPriority/);
    host.put('de', { Save: 'Bestätigen' });
    assert.equal(build(['a']).locales.get('de').Save, 'Bestätigen');
});

test('language providers can cover other tools without enabling them or shipping unused keys', (t) => {
    const [core, a, b] = fixture(t);
    core.put('en', { Save: 'Save', files_one: '{{count}} file', files_other: '{{count}} files' });
    b.put('en', { Plot: 'Plot' });
    const arabic = {
        Plot: 'رسم بياني',
        Save: 'حفظ',
        files_zero: 'لا ملفات',
        files_one: 'ملف واحد',
        files_two: 'ملفان',
        files_few: '{{count}} ملفات',
        files_many: '{{count}} ملفًا',
        files_other: '{{count}} ملف',
    };
    a.put('ar', arabic);
    assert.equal(collectLocales([core.path, b.path]).locales.has('ar'), false);
    const standalone = collectLocales([core.path, a.path]);
    assert.equal(standalone.locales.get('ar').Plot, undefined);
    assert.equal(standalone.locales.get('en').files_many, undefined);
    assert.equal(standalone.base.files_many, '{{count}} files');
    assert.equal(standalone.base.files, '{{count}} files');
    assert.equal(localeId('base-en.json'), undefined);
    const full = collectLocales([core.path, a.path, b.path]);
    assert.equal(full.locales.get('ar').Plot, 'رسم بياني');
    assert.deepEqual(full.report.ar.missing, []);
    delete arabic.files_few;
    a.put('ar', arabic);
    const partial = collectLocales([core.path, a.path, b.path]);
    assert.deepEqual(partial.report.ar.missing, ['files_few']);
    assert.equal(partial.locales.get('ar').files_few, '{{count}} files');
    assert.throws(() => baseEnglish({ files_one: '{{count}} file' }), /Incomplete English plural/);
    assert.equal(matchesPlaceholders('files_two', '{{0}} in {{1}}', 'ملفان في {{1}}'), true);
    assert.equal(matchesPlaceholders('files_two', '{{0}} in {{1}}', 'ملفان'), false);
    assert.equal(matchesPlaceholders('files_few', '{{count}} files', 'ملفات'), false);
});

test('the workbench stages complete merged catalogues and the translator template', () => {
    const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
    const sources = read('translation-sources.json');
    const base = read('translations/base-en.json');
    assert.deepEqual(base, baseEnglish(read('translations/en.json')));
    assert.deepEqual(read('app/translations/base-en.json'), base);
    const report = read('translation-report.json');
    for (const locale of ['ar', 'zh-CN']) {
        for (const { path } of sources) {
            const scope = baseEnglish(read(join(path, 'en.json')));
            const messages = read(join(path, locale + '.json'));
            assert.deepEqual(
                Object.keys(messages).sort(),
                Object.keys(localeTemplate(scope, locale)).sort(),
                path,
            );
        }
        assert.deepEqual(report[locale].fallback, []);
    }
    assert.equal(read('translations/ar.json').Files, 'الملفات');
    for (const locale of ['es', 'it']) {
        const provider = sources.find(({ id }) => id === 'texlyre');
        const core = sources.find(({ id }) => id === 'core');
        const scope = baseEnglish({
            ...read(join(core.path, 'en.json')),
            ...read(join(provider.path, 'en.json')),
        });
        const messages = read(join(provider.path, locale + '.json'));
        assert.deepEqual(
            Object.keys(messages).sort(),
            Object.keys(localeTemplate(scope, locale)).sort(),
        );
        assert.ok(report[locale].fallback.includes('Add constraint'));
        const merged = read('translations/' + locale + '.json');
        for (const key of report[locale].fallback) {
            assert.ok(!Object.hasOwn(scope, key));
            assert.equal(merged[key], base[key]);
        }
    }
    for (const [id, { missing }] of Object.entries(report)) {
        assert.deepEqual(missing, [], id);
        const messages = read(`app/translations/${id}.json`);
        assert.deepEqual(messages, read(`translations/${id}.json`));
        const reference = localeTemplate(base, id);
        assert.deepEqual(Object.keys(messages), Object.keys(reference));
        for (const [key, value] of Object.entries(messages))
            assert.ok(matchesPlaceholders(key, reference[key], value), `${id}/${key}`);
    }
    assert.equal(Object.hasOwn(read('app-config.json'), 'translationPriority'), false);
});
