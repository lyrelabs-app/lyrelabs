// tests/integration/workspace/laboratory-projects.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { sequenceRecipe } from '../../../app/src/recipes/catalogue.js';
import { draftKey, saveDraft } from '../../../app/src/recipes/draft.js';
import {
    saveWorkspaceRecipe,
    standaloneWorkspace,
    workspaceRecipe,
} from '../../../app/src/recipes/workspace.js';

const gazeWorkspaceRecipe = workspaceRecipe('gaze');

import { jsonEntry, packFiles, readArchive } from '../../../app/src/projects/archive.js';
import { encryptedStorage, newProjectKey } from '../../../app/src/projects/encrypted-storage.js';
import {
    laboratoryKey,
    parseLaboratoryDefinition,
    projectWorkspace,
    readLaboratoryDefinition,
    saveLaboratoryDefinition,
} from '../../../app/src/projects/laboratory.js';
import {
    laboratoryArchiveEntry,
    readLaboratoryArchive,
} from '../../../app/src/projects/laboratory-archive.js';
import {
    commitCatalogue,
    initializeCatalogue,
    linkDataset,
    readCatalogue,
} from '../../../app/src/projects/remote-project.js';
import { setProjectScope } from '../../../app/src/projects/scope.js';
import { instantiateTemplate, projectTemplates } from '../../../app/src/projects/templates.js';
import { createSession } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js';
import { RemoteLaboratory } from '../../../app/src/storage/remote-laboratory.js';
import { RemoteSessions } from '../../../app/src/storage/remote-session.js';
import {
    hasStoredWorkspacePage,
    writeConfig,
} from '../../../app/src/workspace/state/properties.js';

const id = '0f4c7ab0-1234-4234-8abc-123456789012';
const other = '0f4c7ab0-1234-4234-8abc-123456789013';
const scope = { userId: 'user', projectId: id };
const memory = () => {
    const entries = new Map();
    return {
        entries,
        getItem: (key) => entries.get(key) ?? null,
        setItem: (key, value) => entries.set(key, value),
    };
};
const registry = createNodeRegistry();
function backend() {
    const heads = new Map(),
        revisions = new Map(),
        objects = new Map();
    let beforeCommit;
    const connect = () => ({
        async connect() {},
        close() {},
        async head(id) {
            return heads.get(id) ?? null;
        },
        async request(op, f, bytes) {
            const key = `${f.projectId}:`;
            if (op === 'getRevision') return { bytes: revisions.get(key + f.revisionId) };
            if (op === 'getObject') return { bytes: objects.get(key + f.objectId) };
            if (op === 'putObject') {
                objects.set(key + f.objectId, bytes);
                return { reply: {} };
            }
            if (op === 'commitHead') {
                const next = beforeCommit;
                beforeCommit = undefined;
                if (next) await next();
                if (f.expectedHead !== (heads.get(f.projectId) ?? null)) throw Error('stale-head');
                heads.set(f.projectId, f.newRevision);
                revisions.set(key + f.newRevision, bytes);
                return { reply: { head: f.newRevision } };
            }
            throw Error(op);
        },
    });
    return {
        connect,
        heads,
        revisions,
        objects,
        beforeNextCommit: (callback) => {
            beforeCommit = callback;
        },
    };
}

test('project templates are distinct, validated, and independent of changes to instantiated workflows', async () => {
    assert.ok(
        ['gaze', 'general', 'vision', 'genomics', 'numeric'].every((id) =>
            projectTemplates().some((template) => template.id === id),
        ),
    );
    for (const item of projectTemplates()) {
        const definition = instantiateTemplate(item.id, item.version);
        assert.deepEqual(definition.template, { id: item.id, version: item.version });
        assert.deepEqual(parseLaboratoryDefinition(definition), definition);
    }
    const first = instantiateTemplate('genomics');
    first.workflow.flows[0].name = 'Changed';
    const second = instantiateTemplate('genomics');
    assert.notEqual(second.workflow.flows[0].name, 'Changed');
    const result = await executeFlow(second.workflow.flows[0], registry, undefined, {
        inputs: {
            sample: {
                type: 'asset',
                value: { name: 'sample.txt', mime: 'text/plain', blob: new Blob(['AACCGGNN']) },
            },
        },
    });
    assert.equal(result.outputs.get('length').length.value, 8);
    assert.equal(result.outputs.get('gc').fraction.value, 4 / 6);
    assert.throws(() => instantiateTemplate('genomics', 2), /Unknown project template/);
});

test('obsolete project drafts are ignored; current definitions remain project scoped', () => {
    const storage = memory();
    assert.equal(readLaboratoryDefinition(storage, scope), null);
    assert.equal(projectWorkspace(storage, scope), standaloneWorkspace);
    saveDraft(storage, draftKey(scope), sequenceRecipe, registry);
    saveWorkspaceRecipe(storage, scope, gazeWorkspaceRecipe);
    assert.equal(readLaboratoryDefinition(storage, scope), null);
    assert.equal(storage.getItem(laboratoryKey(scope)), null);
    const newer = instantiateTemplate('vision');
    saveLaboratoryDefinition(storage, scope, newer);
    assert.deepEqual(readLaboratoryDefinition(storage, scope), newer);
    assert.deepEqual(JSON.parse(storage.getItem(draftKey(scope))), sequenceRecipe);
    assert.equal(readLaboratoryDefinition(storage, { ...scope, projectId: other }), null);
    assert.equal(readLaboratoryDefinition(storage, { ...scope, userId: 'other' }), null);
});

test('task configuration is authoritative, and saved pages remain project scoped', () => {
    const store = memory();
    saveLaboratoryDefinition(store, scope, instantiateTemplate('genomics'));
    assert.equal(projectWorkspace(store, scope), standaloneWorkspace);
    saveWorkspaceRecipe(store, scope, gazeWorkspaceRecipe);
    assert.equal(projectWorkspace(store, scope), standaloneWorkspace);
    store.setItem('lyrelabs-current-user', scope.userId);
    setProjectScope(id);
    try {
        assert.equal(hasStoredWorkspacePage(store), false);
        writeConfig(store, 'properties', { page: 'explore' });
        assert.equal(hasStoredWorkspacePage(store), true);
        setProjectScope(other);
        assert.equal(hasStoredWorkspacePage(store), false);
    } finally {
        setProjectScope(null);
    }
});

test('portable project definitions validate before archive import and can be restored under a new project ID', async () => {
    const definition = instantiateTemplate('vision');
    assert.equal(await readLaboratoryArchive(new Map(), id), null);
    const files = await readArchive(await packFiles([laboratoryArchiveEntry(id, definition)]));
    const recovered = await readLaboratoryArchive(files, id);
    const published = instantiateTemplate('numeric');
    const both = await readArchive(
        await packFiles([
            laboratoryArchiveEntry(id, definition),
            laboratoryArchiveEntry(id, published, true),
        ]),
    );
    assert.deepEqual(await readLaboratoryArchive(both, id), definition);
    assert.deepEqual(
        await readLaboratoryArchive(
            await readArchive(await packFiles([laboratoryArchiveEntry(id, published, true)])),
            id,
        ),
        published,
    );
    assert.deepEqual(recovered, definition);
    const unrelated = await readArchive(
        await packFiles([jsonEntry(`projects/${id}/unrelated/laboratory.json`, definition)]),
    );
    assert.equal(await readLaboratoryArchive(unrelated, id), null);
    assert.deepEqual(
        await readLaboratoryArchive(new Map([...files, ...unrelated]), id),
        definition,
    );
    const store = memory();
    saveLaboratoryDefinition(store, { ...scope, projectId: other }, recovered);
    assert.deepEqual(readLaboratoryDefinition(store, { ...scope, projectId: other }), definition);
    assert.equal(readLaboratoryDefinition(store, scope), null);
    const bad = structuredClone(definition);
    bad.workflow.flows[0].nodes[0].type = 'unknown';
    const invalid = await readArchive(
        await packFiles([jsonEntry(`projects/${id}/lyrelabs/laboratory.json`, bad)]),
    );
    await assert.rejects(readLaboratoryArchive(invalid, id), /Unknown node/);
    assert.throws(
        () =>
            parseLaboratoryDefinition({ ...definition, workspace: { id: 'unknown', version: 1 } }),
        /Invalid or unsupported/,
    );
    assert.throws(() => parseLaboratoryDefinition({ ...definition, workflow: undefined }));
});

test('encrypted publication preserves datasets and sessions, and their subsequent edits preserve the laboratory reference', async () => {
    const b = backend(),
        key = newProjectKey(),
        connect = await encryptedStorage(b.connect, key);
    await initializeCatalogue(connect, id, 'Lab');
    const storage = new RemoteLaboratory(connect, id);
    assert.equal(await storage.read(), null);
    await linkDataset(connect, id, 'Lab', 'sample');
    const sessions = new RemoteSessions(connect, id);
    const row = createSession('Capture', 'capture');
    const before = await sessions.save(row, null);
    const definition = instantiateTemplate('genomics');
    const published = await storage.publish(definition, null);
    assert.deepEqual(
        await new RemoteLaboratory(await encryptedStorage(b.connect, key), id).read(),
        { link: published, definition },
    );
    let catalogue = (await readCatalogue(connect(), id)).catalogue;
    assert.deepEqual(catalogue.sessions, [before]);
    assert.equal(catalogue.datasets[0].id, 'sample');
    await linkDataset(connect, id, 'Lab', 'another');
    await sessions.remove(before);
    catalogue = (await readCatalogue(connect(), id)).catalogue;
    assert.deepEqual(catalogue.laboratory, published);
    assert.equal(catalogue.datasets.length, 2);
    assert.deepEqual(catalogue.sessions, []);
    for (const bytes of [...b.revisions.values(), ...b.objects.values()]) {
        assert.equal(bytes[0], 1);
        assert.doesNotMatch(
            new TextDecoder().decode(bytes),
            /DNA sequence file|sequence-file-composition/,
        );
    }
    await assert.rejects(
        new RemoteLaboratory(await encryptedStorage(b.connect, newProjectKey()), id).read(),
        /decryption failed/,
    );
    await assert.rejects(storage.publish(definition, null), /changed/);
    const updated = await storage.publish(instantiateTemplate('numeric'), published.revision);
    await assert.rejects(storage.publish(definition, published.revision), /changed/);
    assert.equal((await storage.read()).link.revision, updated.revision);
});

test('a concurrent catalogue update rejects publication without replacing any existing reference', async () => {
    const b = backend();
    await initializeCatalogue(b.connect, id, 'Lab');
    const storage = new RemoteLaboratory(b.connect, id);
    const first = await storage.publish(instantiateTemplate('general'), null);
    b.beforeNextCommit(() => linkDataset(b.connect, id, 'Lab', 'concurrent'));
    await assert.rejects(
        storage.publish(instantiateTemplate('numeric'), first.revision),
        /stale-head/,
    );
    const { catalogue } = await readCatalogue(b.connect(), id);
    assert.deepEqual(catalogue.laboratory, first);
    assert.equal(catalogue.datasets[0].id, 'concurrent');
    const bytes = b.objects.get(`${id}:${first.document.chunks[0]}`);
    bytes[0] ^= 1;
    await assert.rejects(storage.read(), /checksum mismatch/);
});

test('invalid optional remote laboratory references are rejected instead of silently discarded', async () => {
    const b = backend();
    await initializeCatalogue(b.connect, id, 'Lab');
    const { head, catalogue } = await readCatalogue(b.connect(), id);
    await commitCatalogue(b.connect(), id, head, {
        ...catalogue,
        laboratory: { revision: 'incorrect', document: {} },
    });
    await assert.rejects(readCatalogue(b.connect(), id), /Invalid project laboratory reference/);
});

test('two encrypted project clients preserve physical edits and reject stale network publication', async () => {
    const b = backend(),
        key = newProjectKey();
    const connect = await encryptedStorage(b.connect, key);
    await initializeCatalogue(connect, id, 'Physical');
    const a = new RemoteLaboratory(connect, id);
    const peer = new RemoteLaboratory(await encryptedStorage(b.connect, key), id);
    const { readFile } = await import('node:fs/promises');
    const recipe = JSON.parse(
        await readFile(
            new URL(
                '../../../src/recipes/packages/lyrelabs.numerical-model/recipe.json',
                import.meta.url,
            ),
        ),
    );
    const workflow = recipe.contributes.find((c) => c.id === 'physical-rc').definition;
    const initial = await a.publish({ ...instantiateTemplate('numeric'), workflow }, null);
    const remote = await peer.read();
    const circuit = remote.definition.workflow.flows[0];
    circuit.nodes.find((n) => n.id === 'load').settings.resistance = 2000;
    await peer.publish(remote.definition, initial.revision);
    await assert.rejects(
        a.publish({ ...instantiateTemplate('numeric'), workflow }, initial.revision),
        /changed/,
    );
    const saved = (await a.read()).definition.workflow.flows[0];
    assert.deepEqual(saved.edges, workflow.flows[0].edges);
    const result = await executeFlow(saved, createNodeRegistry());
    assert.ok(
        Math.abs(result.outputs.get('sense').series.value.channels[0].values[100] - 3.935) < 0.02,
    );
});
