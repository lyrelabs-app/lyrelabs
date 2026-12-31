// tests/contracts/platform/i18n-themes.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { currentLocale, installTranslations, t } from '../../../app/src/i18n.js';
import { appConfig } from '../../../src/app-config.ts';
import {
    applyTheme,
    isLightTheme,
    isTheme,
    pairedTheme,
    themeDefinition,
    themes,
} from '../../../src/settings/themes.ts';

test('English fallback, surrounding spaces, placeholder ordering and literal interpolation', () => {
    try {
        installTranslations('test', {
            'Move {{0}} to {{1}}': 'To {{1}}, move {{0}}',
            Save: 'Preserve',
        });
        assert.equal(currentLocale(), 'test');
        assert.equal(t(' Save '), ' Preserve ');
        assert.equal(t('Move {{0}} to {{1}}', '<data>', '$&'), 'To $&, move <data>');
        assert.equal(t('Missing {{0}}', 3), 'Missing 3');
        assert.equal(t('constructor'), 'constructor');
        assert.equal(t('   '), '   ');
    } finally {
        installTranslations('en');
    }
    assert.equal(t('Save'), 'Save');
});
test('All scheme IDs are unique, valid, reversible pairs and preserve the light class', () => {
    assert.equal(new Set(themes.map((t) => t.id)).size, themes.length);
    const root = {
        dataset: {},
        classList: {
            toggle(key, value) {
                assert.equal(key, 'light');
                this.light = value;
            },
        },
    };
    for (const theme of themes) {
        assert(isTheme(theme.id));
        assert.equal(pairedTheme(pairedTheme(theme.id)), theme.id);
        assert.notEqual(isLightTheme(theme.id), isLightTheme(pairedTheme(theme.id)));
        applyTheme(theme.id, root);
        assert.equal(root.dataset.theme, theme.id);
        assert.equal(root.classList.light, theme.light);
    }
    assert(!isTheme('invalid'));
    assert.equal(themeDefinition('invalid').id, appConfig.defaultTheme.palette);
});

test('named interpolation and language-aware plural keys coexist with positional keys', () => {
    try {
        installTranslations('de', {
            'Open {{name}}': '{{name}} öffnen',
            files_one: '{{count}} Datei',
            files_other: '{{count}} Dateien',
        });
        assert.equal(t('Open {{name}}', { name: 'A&B' }), 'A&B öffnen');
        assert.equal(t('files', { count: 1 }), '1 Datei');
        assert.equal(t('files', { count: 2 }), '2 Dateien');
        assert.equal(t('Missing {{0}}', 'x'), 'Missing x');
    } finally {
        installTranslations('en');
    }
});

test('nested dialog messages preserve source text, placeholders, and action semantics', async () => {
    const { message, sourceMessage, installTranslations, t } = await import(
        '../../../app/src/i18n.js'
    );
    const { DialogQueue } = await import('../../../app/src/services/dialogs.js');
    try {
        installTranslations('de', {
            'Delete {{0}} from {{1}}?': '{{0}} aus {{1}} löschen?',
            'the dataset': 'dem Datensatz',
        });
        const value = message('Delete {{0}} from {{1}}?', 'A&B', message('the dataset'));
        assert.equal(sourceMessage(value), 'Delete A&B from the dataset?');
        assert.equal(t(value.key, ...value.values), 'A&B aus dem Datensatz löschen?');
        const dialogs = new DialogQueue();
        const pending = dialogs.request(value);
        assert.equal(dialogs.snapshot.message, 'Delete A&B from the dataset?');
        assert.equal(dialogs.snapshot.action, 'Delete');
        assert.equal(dialogs.snapshot.destructive, true);
        assert.equal(dialogs.snapshot.messageTemplate, value);
        dialogs.settle(dialogs.snapshot.id, true);
        assert.equal(await pending, true);
    } finally {
        installTranslations('en');
    }
});

test('German catalog covers all extracted English messages and preserves placeholder names', async () => {
    const { readFile } = await import('node:fs/promises');
    const read = async (name) =>
        JSON.parse(
            await readFile(new URL(`../../../translations/${name}.json`, import.meta.url), 'utf8'),
        );
    const [english, german] = await Promise.all([read('en'), read('de')]);
    const placeholders = (value) =>
        [...new Set([...value.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((match) => match[1]))].sort();
    assert.deepEqual(Object.keys(german).sort(), Object.keys(english).sort());
    for (const [key, value] of Object.entries(english)) {
        const expected = placeholders(value);
        assert.equal(typeof german[key], 'string', key);
        assert.ok(german[key].trim(), key);
        assert.deepEqual(placeholders(german[key]), expected, key);
    }
});

test('registered dynamic catalogue stays in sync and all presentation keys translate', async () => {
    const { execFileSync } = await import('node:child_process');
    const { readFile } = await import('node:fs/promises');
    execFileSync(process.execPath, ['scripts/i18n/dynamic-catalogue.mjs', '--check'], {
        cwd: new URL('../../../', import.meta.url),
    });
    const read = async (name) =>
        JSON.parse(
            await readFile(new URL(`../../../translations/${name}.json`, import.meta.url), 'utf8'),
        );
    const [inventory, english, german] = await Promise.all([
        read('dynamic-catalogue'),
        read('en'),
        read('de'),
    ]);
    for (const key of Object.keys(inventory)) {
        assert.ok(Object.hasOwn(english, key), key);
        assert.ok(german[key]?.trim(), key);
    }
    const { installTranslations, localizeDiagnostic, t } = await import('../../../app/src/i18n.js');
    try {
        installTranslations('de', german);
        assert.equal(t('Workspace button'), 'Arbeitsbereichsschaltfläche');
        assert.equal(t('Pressed'), 'Gedrückt');
        assert.equal(t('Workspace action'), 'Arbeitsbereichsaktion');
        assert.equal(
            localizeDiagnostic(new Error('No installed Flow importer for this file')),
            'Kein installierter Flow-Importer für diese Datei',
        );
        assert.equal(
            localizeDiagnostic('Node Workspace action (a-1): Missing output: result'),
            'Block Arbeitsbereichsaktion (a-1): Ausgang fehlt: result',
        );
        assert.equal(
            localizeDiagnostic('Error: Unknown callable endpoint: a.b'),
            'Fehler: Unbekannter aufrufbarer Endpunkt: a.b',
        );
        assert.equal(
            localizeDiagnostic('unrecognized provider trace foo = 7'),
            'unrecognized provider trace foo = 7',
        );
    } finally {
        installTranslations('en');
    }
});

test('locale selection respects writing systems and regional fallbacks', async () => {
    const { matchLocale } = await import('../../../app/src/i18n.js');
    const options = ['de', 'az', 'az-Arab-IR', 'zh-Hant', 'zh-Hans'].map((id) => ({
        id,
        label: id,
    }));
    assert.equal(matchLocale('de-CH', options), 'de');
    assert.equal(matchLocale('az-Arab', options), 'az-Arab-IR');
    assert.equal(matchLocale('az-Latn', options), 'az');
    assert.equal(matchLocale('zh-TW', options), 'zh-Hant');
    assert.equal(matchLocale('fr', options), undefined);
    assert.equal(matchLocale('nonsense?', options), undefined);
});

test('pack translations compose by ownership, with explicit app overrides and no script leakage', async (ctx) => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { collectLocales } = await import('../../../scripts/i18n/locales.mjs');
    const tmp = mkdtempSync(join(tmpdir(), 'lyrelabs-locales-'));
    ctx.after(() => rmSync(tmp, { recursive: true, force: true }));
    const [platform, pack, app] = ['platform', 'pack', 'app'].map((name) => {
        const folder = join(tmp, name);
        mkdirSync(folder);
        return folder;
    });
    const put = (folder, id, dict) =>
        writeFileSync(join(folder, id + '.json'), JSON.stringify(dict));
    put(platform, 'en', { Save: 'Save' });
    put(platform, 'de', { Save: 'Speichern' });
    put(platform, 'az', { Save: 'Yadda saxla' });
    put(pack, 'en', { 'Entry {{0}}': 'Entry {{0}}' });
    put(pack, 'de', { 'Entry {{0}}': 'Eintrag {{0}}' });
    put(app, 'de', { Save: 'Sichern' });
    put(app, 'de-CH', { 'Entry {{0}}': 'Element {{0}}' });
    put(app, 'az-Arab-IR', { 'Entry {{0}}': '{{0}}' });
    assert.ok(!Object.hasOwn(collectLocales([platform]).locales.get('en'), 'Entry {{0}}'));
    const { locales, languages } = collectLocales([platform, pack, app]);
    assert.equal(languages[0].id, 'en');
    assert.equal(locales.get('de').Save, 'Sichern');
    assert.equal(locales.get('de')['Entry {{0}}'], 'Eintrag {{0}}');
    assert.equal(locales.get('de-CH').Save, 'Sichern');
    assert.equal(locales.get('de-CH')['Entry {{0}}'], 'Element {{0}}');
    assert.equal(locales.get('az-Arab-IR').Save, 'Save');
    put(app, 'de', { 'Entry {{0}}': 'Eintrag {{1}}' });
    assert.throws(() => collectLocales([platform, pack, app]), /Placeholder mismatch/);
});

test('domain catalogues own their tools and maintain English and German parity', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
    const owners = new Map();
    const { en, de } = read('translation-report.json');
    const overrides = [...en.overrides, ...de.overrides];
    for (const { id, path } of read('translation-sources.json')) {
        const english = read(join(path, 'en.json'));
        const german = read(join(path, 'de.json'));
        for (const key of new Set([...Object.keys(english), ...Object.keys(german)])) {
            if (owners.has(key)) {
                assert.ok(
                    overrides.some((entry) => entry.to === id && entry.key === key),
                    `Duplicate source '${key}' in ${id} and ${owners.get(key)}`,
                );
                continue;
            }
            assert.ok(english[key]?.trim() && german[key]?.trim(), `${id}/${key}`);
            owners.set(key, id);
        }
    }
    for (const [id, keys] of Object.entries({
        core: ['Save', 'Open', 'Cancel'],
        texlyre: [
            'Bibliography cleaner',
            'Citation key',
            'DOI lookup',
            'BibTeX editor',
            'Markdown editor',
        ],
        codelyre: ['Cell {{0}} source'],
        explyre: ['Import PsychoPy protocol'],
        cadlyre: ['Add constraint'],
    })) {
        for (const key of keys) assert.equal(owners.get(key), id, key);
    }
});
