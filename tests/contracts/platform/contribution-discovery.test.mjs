// tests/contracts/platform/contribution-discovery.test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { generateContributions } from '../../../scripts/generate/generate-contributions.mjs';

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'contributions-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    return root;
}
async function add(root, category, id, manifest = {}) {
    const folder = join(root, category, id);
    await mkdir(folder, { recursive: true });
    await writeFile(
        join(folder, 'contribution.json'),
        JSON.stringify({ id, apiVersion: 1, name: id, ...manifest }),
    );
    await writeFile(join(folder, 'index.ts'), 'export default () => 1;\n');
    return folder;
}
test('adding and removing a provider directory updates the lazy deterministic catalogue', async (t) => {
    const root = await fixture(t);
    const z = await add(root, 'git', 'z-provider');
    await add(root, 'git', 'a-provider');
    await generateContributions(root);
    const index = join(root, 'git', 'generated.ts');
    const first = await readFile(index, 'utf8');
    assert(first.indexOf('a-provider') < first.indexOf('z-provider'));
    assert.match(first, /load: \(\) => import\('\.\/a-provider\/index\.js'\)/);
    await generateContributions(root);
    assert.equal(await readFile(index, 'utf8'), first);
    await rm(z, { recursive: true });
    await generateContributions(root);
    assert.doesNotMatch(await readFile(index, 'utf8'), /z-provider/);
});
test('invalid manifest, version and missing entry fail generation', async (t) => {
    const root = await fixture(t);
    const folder = await add(root, 'languages', 'python', { id: 'wrong' });
    await assert.rejects(generateContributions(root), /Invalid contribution/);
    await add(root, 'languages', 'python', { apiVersion: 2 });
    await assert.rejects(generateContributions(root), /Invalid contribution/);
    await add(root, 'languages', 'python', { extensions: ['py'] });
    await rm(join(folder, 'index.ts'));
    await assert.rejects(generateContributions(root));
});
test('absent plugin contribution root requires no fallback imports', async (t) => {
    const root = await fixture(t);
    await generateContributions(join(root, 'missing'));
});

test('language association collisions are rejected instead of silently selecting a grammar', async (t) => {
    const root = await fixture(t);
    await add(root, 'languages', 'one', { extensions: ['py'] });
    await add(root, 'languages', 'two', { extensions: ['py'] });
    await assert.rejects(generateContributions(root), /Duplicate language association/);
});

test('settings are namespaced and discovered for lazy providers and eager viewers without loading code', async (t) => {
    const root = await fixture(t);
    const git = await add(root, 'git', 'example');
    const viewer = await add(root, 'viewers', 'example', { eager: true });
    const definition = {
        category: 'IDE',
        subcategory: 'History',
        subsubcategory: 'Git Platforms',
        label: 'API endpoint',
        type: 'text',
        format: 'https-url',
        defaultValue: 'https://example.test/api',
    };
    await writeFile(join(git, 'settings.json'), JSON.stringify({ endpoint: definition }));
    await writeFile(
        join(viewer, 'settings.json'),
        JSON.stringify({
            endpoint: { ...definition, subcategory: 'Viewers', subsubcategory: 'Example' },
        }),
    );
    await writeFile(
        join(git, 'index.ts'),
        'throw Error("Must not load while discovering settings");',
    );
    const settings = await generateContributions(root);
    assert.deepEqual(
        settings.map((setting) => setting.id),
        ['git.example.endpoint', 'viewers.example.endpoint'],
    );
    assert.equal(settings[0].defaultValue, definition.defaultValue);
    assert.match(
        await readFile(join(root, 'viewers/generated.ts'), 'utf8'),
        /import implementation0 from '.\/example\/index.js'/,
    );
    await rm(git, { recursive: true });
    assert.deepEqual(
        (await generateContributions(root)).map((setting) => setting.id),
        ['viewers.example.endpoint'],
    );
    assert.doesNotMatch(
        await readFile(join(root, 'git/generated.ts'), 'utf8'),
        /git.example.endpoint/,
    );
});

test('invalid setting defaults and explicit IDs fail generation', async (t) => {
    const root = await fixture(t);
    const provider = await add(root, 'git', 'example');
    const path = join(provider, 'settings.json');
    const setting = {
        category: 'IDE',
        label: 'API endpoint',
        type: 'text',
        format: 'https-url',
        defaultValue: 'https://example.test',
    };
    for (const override of [
        { defaultValue: 'http://example.test' },
        { defaultValue: 'https://user:token@example.test' },
        { defaultValue: 'https://example.test/?token=secret' },
        { id: 'foreign.setting' },
        { type: 'number' },
        { subsubcategory: 'Missing parent' },
    ]) {
        await writeFile(path, JSON.stringify({ endpoint: { ...setting, ...override } }));
        await assert.rejects(generateContributions(root), /Invalid contribution settings/);
    }
});

test('grammar options follow local modules and the installed TextMate bundle', async (t) => {
    const root = await fixture(t);
    const id = 'document';
    const folder = await add(root, 'languages', id, { extensions: ['docx'], parser: 'Dedicated' });
    await mkdir(join(folder, 'grammars'));
    const parser = join(folder, 'grammars', 'compact.ts');
    await writeFile(parser, 'throw Error("Discovery imported the parser");');
    const assets = {
        entries: [
            { id: 'shared-document', scopeName: 'text.document', extensions: ['.docx', '.dox'] },
            { id: 'graph', scopeName: 'source.graph', extensions: ['.gph'] },
        ],
        shiki: new Set(['document.mjs']),
    };
    const settings = await generateContributions(root, assets);
    const grammar = settings.find((item) => item.id === 'languages.document.grammar');
    assert.equal(grammar.defaultValue, 'auto');
    assert.deepEqual(
        grammar.options.map((item) => item.value),
        ['auto', 'native', 'compact', 'textmate', 'shiki'],
    );
    assert(settings.some((item) => item.id === 'languages.graph.semantic'));
    assert(!settings.some((item) => item.id === 'languages.graph.grammar'));
    const index = join(root, 'languages', 'generated.ts');
    const content = await readFile(index, 'utf8');
    assert.match(content, /import\('\..+compact\.js'\)/);
    assert.match(content, /assetLanguage\("graph"\)/);
    assert.match(content, /"dox":"shared-document"/);
    await rm(parser);
    const plain = await generateContributions(root);
    assert(!plain.some((item) => item.id.endsWith('.grammar')));
    assert.doesNotMatch(await readFile(index, 'utf8'), /compact|shared-document|assetLanguage/);
});

test('a TextMate tool contribution follows its installed grammar without adding a native parser', async (t) => {
    const root = await fixture(t);
    await add(root, 'languages', 'report', { textmateOnly: true });
    const index = join(root, 'languages', 'generated.ts');
    const settings = await generateContributions(root, {
        entries: [{ id: 'report', scopeName: 'text.report', extensions: ['.report'] }],
        shiki: new Set(),
    });
    const installed = await readFile(index, 'utf8');
    assert.match(
        installed,
        /assetLanguage\("report", \(await import\('\.\/report\/index\.js'\)\)\.default\)/,
    );
    assert(!settings.some((setting) => setting.id === 'languages.report.grammar'));
    await generateContributions(root);
    assert.doesNotMatch(await readFile(index, 'utf8'), /assetLanguage|report/);
});
