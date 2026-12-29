// tests/contracts/platform/translation-counts.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
    installTranslations,
    loadInterfaceLanguage,
    message,
    sourceMessage,
    t,
} from '../../../app/src/i18n.js';

const load = (id) => JSON.parse(readFileSync(`translations/${id}.json`, 'utf8'));

test('the IDE selects cardinal forms independently for search results and files', (ctx) => {
    ctx.after(() => installTranslations('en'));
    const counts = [0, 1, 2, 3, 10, 11, 99, 100, 102, 103, 111, 1.5];
    for (const id of ['en', 'de', 'ar', 'zh-CN', 'es', 'it']) {
        const catalogue = load(id);
        installTranslations(id, catalogue);
        const rules = new Intl.PluralRules(id);
        const families = Object.keys(catalogue).filter((key) => key.endsWith('_other'));
        assert.ok(families.includes('{{0}} files_other'));
        for (const key of families) {
            const stem = key.slice(0, -6);
            for (const count of counts) {
                const form = catalogue[`${stem}_${rules.select(count)}`];
                assert.ok(form, stem);
                assert.equal(t(stem, count), form.replaceAll('{{0}}', String(count)), stem);
            }
        }
        const files = (n) => t('{{0}} files', n);
        const prompt = t('Replace {{0}} in {{1}}?', t('{{0}} matches', 2), files(1));
        if (id === 'ar') {
            assert.deepEqual([0, 1, 2, 3, 11, 100].map(files), [
                'لا ملفات',
                'ملف واحد',
                'ملفان',
                '3 ملفات',
                '11 ملفًا',
                '100 ملف',
            ]);
            assert.match(prompt, /ملف واحد/);
            assert.equal(
                t('This session expires after {{0}} minutes.', 2),
                'تنتهي صلاحية هذه الجلسة بعد دقيقتين.',
            );
        } else if (id === 'zh-CN') {
            assert.equal(files(2), '2 个文件');
            assert.equal(prompt, '在1 个文件中替换2 个匹配项？');
        } else if (id === 'es' || id === 'it') {
            assert.ok(prompt.includes(files(1)));
            assert.ok(prompt.includes(t('{{0}} matches', 2)));
        } else {
            assert.equal(
                prompt,
                id === 'en' ? 'Replace 2 matches in 1 file?' : '2 Treffer in 1 Datei ersetzen?',
            );
        }
    }
});

test('dialog action source stays stable when the active language changes', (ctx) => {
    ctx.after(() => installTranslations('en'));
    const value = message('Delete {{0}} selected sessions?{{1}}{{2}}', 2, ' A', ' B');
    installTranslations('ar', load('ar'));
    assert.equal(sourceMessage(value), 'Delete 2 selected sessions? A B');
    assert.match(t(value.key, ...value.values), /جلستين محددتين.* A B$/);
    installTranslations('de', load('de'));
    assert.match(t(value.key, ...value.values), /2 ausgewählte Sitzungen/);
    assert.equal(t('Move {{0}} to {{1}}', 12, 'x'), 'Move 12 to x');
});

test('a language change requests just the selected build output', async (ctx) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const documentElement = {};
    Object.defineProperty(globalThis, 'document', {
        value: { documentElement },
        configurable: true,
    });
    ctx.after(() => {
        installTranslations('en');
        if (previous) Object.defineProperty(globalThis, 'document', previous);
        else delete globalThis.document;
    });
    const requests = [];
    ctx.mock.method(globalThis, 'fetch', async (url) => {
        const file = url.pathname.split('/').slice(-2).join('/');
        requests.push(file);
        return { ok: true, json: () => JSON.parse(readFileSync(file, 'utf8')) };
    });
    for (const [id, dir] of [
        ['ar', 'rtl'],
        ['de', 'ltr'],
        ['es', 'ltr'],
        ['it', 'ltr'],
        ['zh-CN', 'ltr'],
        ['en', 'ltr'],
    ]) {
        await loadInterfaceLanguage(id);
        assert.deepEqual(requests.splice(0), [`translations/${id}.json`]);
        assert.deepEqual(documentElement, { lang: id, dir });
        assert.equal(t('Files'), load(id).Files);
    }
    await assert.rejects(loadInterfaceLanguage('base-en'), /Unknown interface language/);
    assert.deepEqual(requests, []);
});
